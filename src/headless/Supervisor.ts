/**
 * The Supervisor owns the Daemon's live Headless processes: at most one per Thread. It starts
 * them for deliveries, reports what they do as engine commands, stops them after the idle
 * timeout, and reports their exit, which is what releases the Lease. A Thread born `tui` with no
 * session yet is born first, in a hidden TUI (`../birth/Birth.ts`, #11), under the same lock.
 *
 * Follows t3code's `ProviderSessionManager` (`apps/server/src/orchestration-v2/ProviderSessionManager.ts`,
 * commit 73c1866): a 2-minute idle timer reset by activity (`:93-99,1754-1847`), and release on
 * observed exit (prior-art comment on #1, section 6). Deviations:
 * - t3code releases its own session entry on idle; regent's Lease is a read model, so release
 *   is an engine command dispatched when the exit is observed, never on idleness.
 * - Idle release is pinned while the process reports pending work (Claude background tasks and
 *   scheduled wakeups), for up to 4 hours since the last turn, as t3code pins it
 *   (`PSM:1785-1813`, `ClaudeAdapterV2.ts:15576-15609`; amendment 12).
 * - The idle timer re-checks the database for a delivery the worker has not run yet, because
 *   deliveries are outbox effects here, not calls into the manager.
 * - A Codex TUI can join a process as a second client (`serve`, #60, ADR-0012). t3code has no
 *   TUI. While one is on it, the process is never stopped for idleness or new settings;
 *   `tuiLeft` lifts that.
 * - A steer or interrupt into a Claude Thread asks the hook ledger whether a turn runs, as
 *   `routeSend` does, since a hook can open the turn before this process's events say so (#65).
 *   t3code has one ledger, its own, and parks a steer into a starting turn instead
 *   (`Orchestrator.ts:8149-8181`).
 */
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import type * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { BIRTH_FELL_BACK, makeBirth } from "../birth/Birth.ts";
import type { HiddenTui } from "../birth/HiddenTui.ts";
import * as Config from "../config/Config.ts";
import * as KeyedLock from "../engine/KeyedLock.ts";
import type { EngineHandle } from "../engine/Module.ts";
import { launchEnv } from "./launchEnv.ts";
import { roleLaunchSettings } from "../harness/roleLaunch.ts";
import type { Born, PermissionMode } from "../threads/vocabulary.ts";
import type { HarnessName } from "../harness/HarnessDefinition.ts";
import type { HarnessRegistry } from "../harness/HarnessRegistry.ts";
import {
  type ApprovalAnswer,
  DriverError,
  type DriverEvent,
  type HeadlessProcess,
  type LiveSettings,
  lostReport,
  type SessionLost,
  type TurnOutcome,
} from "./Driver.ts";
import { type InterruptResult, type Interrupter, makeInterrupter } from "./Interrupter.ts";
import { hashToken, newToken } from "./launchToken.ts";
import * as ReadModel from "./readModel.ts";

export const HEADLESS_STARTED = "headless.started";
export const HEADLESS_EXITED = "headless.exited";
export const HEADLESS_SESSION_CHANGED = "headless.session-changed";
/** The Harness compacted its context: regent's context goes back with the next prompt. */
export const HEADLESS_CONTEXT_COMPACTED = "headless.context-compacted";
export const HEADLESS_DIALOG_CANCELLED = "headless.dialog-cancelled";
/** The Daemon is stopping as planned: the Thread's running turn is about to be cut (#13). */
export const HEADLESS_STOPPING = "headless.stopping";
/** A tool call waits for Ben's answer (#12). */
export const APPROVAL_REQUEST = "approval.request";
/** The Harness withdrew a pending Approval's request. */
export const APPROVAL_WITHDRAWN = "approval.withdrawn";
export const TURN_STARTED = "turn.started";
export const TURN_ENDED = "turn.ended";
/** A Driver's own turn end, for a Thread whose ledger comes from hooks: the cross-check. */
export const TURN_RESULT = "turn.result";
/** The Harness read a steered delivery into the running turn. */
export const STEER_READ = "steer.read";
/** A steered delivery was still unread when its turn ended: it runs as the next prompt. */
export const STEER_LATE = "steer.late";
/** The Harness dropped a delivery's prompt or steer unread: its Messages go back to the Inbox. */
export const INPUT_DROPPED = "input.dropped";

/**
 * How the Harness took a delivery. `late`: it was meant as a steer, but no turn was running, so
 * it went as a prompt after the running turn instead.
 */
export interface HandOff {
  readonly disposition: "started" | "queued" | "handled";
  readonly late: boolean;
}

/** How long pending background work may keep an idle process warm (amendment 12 of #1). */
const PENDING_WORK_CAP = Duration.hours(4);

/** Live activity for Peek, not recorded. */
export type Activity =
  | Extract<DriverEvent, { readonly type: "activity" }>["activity"]
  /** An interrupt (an Attach's) waits for the running turn's next tool boundary. */
  | { readonly kind: "awaiting-tool-boundary" };

interface Live {
  readonly threadId: string;
  readonly generation: string;
  readonly process: HeadlessProcess;
  readonly scope: Scope.Closeable;
  /** The Turn ledger comes from hooks, not from this process's events. */
  readonly hookLedger: boolean;
  readonly exitReported: Deferred.Deferred<void>;
  turns: number;
  sessionChanges: number;
  compactions: number;
  dialogs: number;
  /**
   * The process's own view of its turn, which the Turn ledger cannot replace: the ledger learns
   * of a turn only once its report commits, and for Claude from hooks on another channel. This
   * view is what the process is doing now, so it keeps a process mid-turn from being stopped as
   * idle when a report is in flight or a hook was lost, names the turn a Driver event or SDK
   * result reports, and reads a turn the ledger has not seen yet as running (`turnRunning`).
   */
  openTurnId: string | undefined;
  /** The delivery whose prompt started the open turn. */
  turnDeliveryId: string | undefined;
  /** Prompt refs the Harness echoes, to the delivery each prompt carried. */
  readonly promptDeliveries: Map<string, string>;
  /** Steers the Harness holds for the running turn and has not read, to their delivery. */
  readonly pendingSteers: Map<string, string>;
  /**
   * Steer refs the Harness read or dropped before `steer` returned and registered them: the
   * event pump runs on its own fiber, so the echo can win the race.
   */
  readonly earlyReads: Set<string>;
  readonly earlyDrops: Set<string>;
  /** How the last turn ended, so an interrupt can tell it stopped the turn from it ending. */
  lastTurn: { readonly turnId: string; readonly outcome: TurnOutcome } | undefined;
  readonly interrupter: Interrupter;
  /** When the last turn ended or the last prompt went in, for the pending-work cap. */
  lastActiveAt: number;
  /**
   * A delivery being prompted, or accepted but whose turn has not started yet: a prompt written
   * that no report has told the ledger of, so only the process knows it is on its way.
   */
  pendingDeliveryId: string | undefined;
  /** Whether pi has accepted the pending delivery's prompt. */
  pendingAccepted: boolean;
  idleTimer: Fiber.Fiber<void> | undefined;
  stopping: boolean;
  /** The Daemon is stopping: the exit report says so, and the next start continues the turn. */
  shuttingDown: boolean;
  /**
   * `regent set` changed a setting this process could not take live: the next delivery that
   * finds it idle restarts it, so the new launch gets them.
   */
  staleSettings: boolean;
  /**
   * A TUI shares this process (Codex, #60): it is never stopped for idleness or new settings
   * while the TUI is on it.
   */
  tuiAttached: boolean;
}

interface ThreadRow {
  readonly harness: HarnessName;
  readonly model: string;
  readonly permission_mode: PermissionMode;
  readonly cwd: string;
  readonly session_ref: string | null;
  readonly born: Born;
  readonly archived_at: number | null;
  /** The Role's `[launch]` table, as JSON. */
  readonly launch: string | null;
  readonly parent: string | null;
  readonly project: string;
  readonly name: string;
}

export interface SupervisorOptions {
  readonly sql: SqlClient.SqlClient;
  readonly engine: EngineHandle;
  /** The Harnesses it runs, with their Drivers. */
  readonly harnesses: HarnessRegistry;
  /** Where Claude Threads born `tui` run their first turn. */
  readonly hiddenTui: HiddenTui;
  readonly configDir: string;
  /** Handed to each process, so its hooks and Adapter can reach the Daemon. */
  readonly socketPath: string;
}

const STOP_ALL_TIMEOUT = Duration.seconds(10);
/** On Daemon shutdown, how long a running turn's interrupt may take before the stop. */
const SHUTDOWN_INTERRUPT_GRACE = Duration.seconds(2);

export const make = Effect.fn("Supervisor.make")(function* (options: SupervisorOptions) {
  const { sql, engine, harnesses } = options;
  // Pumps, exit watchers, and idle timers live here. It closes after the stop-all finalizer
  // below (finalizers run in reverse), so stopping processes can still report their exits.
  const fibers = yield* Scope.make();
  yield* Effect.addFinalizer((exit) => Scope.close(fibers, exit));
  const readModel = ReadModel.make(sql);
  const lock = yield* KeyedLock.make<string>();
  const live = new Map<string, Live>();
  const threadRow = (threadId: string) =>
    sql<ThreadRow>`
      SELECT harness, model, permission_mode, cwd, session_ref, born, archived_at, launch, parent,
        project, name
      FROM threads WHERE thread_id = ${threadId}
    `.pipe(
      Effect.orDie,
      Effect.map((rows) => rows[0]),
    );
  const birth = makeBirth({
    engine,
    hiddenTui: options.hiddenTui,
    socketPath: options.socketPath,
  });
  const hubs = new Map<string, PubSub.PubSub<Activity>>();

  const hub = Effect.fn("Supervisor.hub")(function* (threadId: string) {
    const existing = hubs.get(threadId);
    if (existing !== undefined) return existing;
    const created = yield* PubSub.sliding<Activity>(256);
    hubs.set(threadId, created);
    return created;
  });

  const report = (commandId: string, type: string, threadId: string, payload: unknown) =>
    engine.dispatch({ commandId, type, threadId, payload }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("A Headless process report was not recorded", {
          threadId,
          type,
          cause: String(cause),
        }),
      ),
      Effect.asVoid,
    );

  const idleTimeout = Effect.sync(() => {
    const settings = Config.load(options.configDir).settings;
    return Duration.seconds("problem" in settings ? 120 : settings.headlessIdleTimeoutSeconds);
  });

  /** No turn, no prompt on its way, and no TUI on it: the process may be stopped. */
  const isQuiet = (entry: Live) =>
    !entry.tuiAttached && entry.openTurnId === undefined && entry.pendingDeliveryId === undefined;
  /**
   * Whether the Thread's turn is running, for a steer or interrupt: the process's view, which is
   * ahead of a ledger its Driver events feed, or else the ledger. A Thread whose ledger comes
   * from hooks asks that ledger, as `routeSend` does: Claude's hook can open the turn before the
   * event pump has handled the Driver's `turn-started` (#65).
   */
  const turnRunning = (entry: Live) =>
    entry.openTurnId !== undefined || !entry.hookLedger
      ? Effect.succeed(entry.openTurnId !== undefined)
      : readModel.openTurn(entry.threadId).pipe(
          Effect.orDie,
          Effect.map((turn) => turn !== undefined),
        );

  /** The id the process's next turn gets. */
  const nextTurnId = (entry: Live) => `${entry.generation}:${entry.turns + 1}`;

  const cancelIdle = (entry: Live) =>
    Effect.suspend(() => {
      const timer = entry.idleTimer;
      entry.idleTimer = undefined;
      return timer === undefined ? Effect.void : Fiber.interrupt(timer);
    });

  /** Waits for the process's exit to be reported, so the Lease is released before returning. */
  const stopEntry = Effect.fn("Supervisor.stopEntry")(function* (entry: Live) {
    entry.stopping = true;
    yield* entry.process.stop;
    yield* Deferred.await(entry.exitReported);
  });

  const armIdle: (entry: Live) => Effect.Effect<void> = Effect.fn("Supervisor.armIdle")(function* (
    entry: Live,
  ) {
    yield* cancelIdle(entry);
    const timeout = yield* idleTimeout;
    entry.idleTimer = yield* Effect.sleep(timeout).pipe(
      Effect.andThen(
        lock.withLock(
          entry.threadId,
          Effect.gen(function* () {
            if (live.get(entry.threadId) !== entry) return;
            if (entry.openTurnId !== undefined || entry.pendingDeliveryId !== undefined) return;
            // An attached TUI runs on this process; its Detach arms the timer again.
            if (entry.tuiAttached) return;
            // A delivery the worker has not run yet keeps the process warm for it.
            if ((yield* readModel.unfinishedDeliveries(entry.threadId)).length > 0) return;
            entry.idleTimer = undefined;
            // Background work would die with the process: wait for it, up to the cap.
            const pending =
              entry.process.pendingWork === undefined ? false : yield* entry.process.pendingWork;
            const idleFor = (yield* Clock.currentTimeMillis) - entry.lastActiveAt;
            if (pending && idleFor < Duration.toMillis(PENDING_WORK_CAP)) {
              return yield* armIdle(entry);
            }
            yield* stopEntry(entry);
          }),
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Idle teardown failed", {
          threadId: entry.threadId,
          cause: String(cause),
        }),
      ),
      // Started at once, so the timer counts from now even before this fiber yields.
      Effect.forkIn(fibers, { startImmediately: true }),
    );
  });

  /**
   * At a turn's end, settles the steers the Harness still held for it. One the turn consumed
   * (Claude lists it in the result) was read. Any other is late: the Harness runs it as its next
   * prompt, so it becomes a queued delivery (amendment 3 of #1; t3code `ClaudeAdapterV2.ts:10360-10375`).
   */
  const settleSteersAtTurnEnd = Effect.fn("Supervisor.settleSteersAtTurnEnd")(function* (
    entry: Live,
    turnId: string,
    promptRefs: ReadonlyArray<string>,
  ) {
    const consumed = new Set(promptRefs);
    // Deleting the entry being visited is safe in a Map iteration.
    for (const [ref, deliveryId] of entry.pendingSteers) {
      entry.pendingSteers.delete(ref);
      if (consumed.has(ref)) {
        yield* report(`${entry.generation}:steer-read:${ref}`, STEER_READ, entry.threadId, {
          deliveryId,
        });
        continue;
      }
      entry.promptDeliveries.set(ref, deliveryId);
      yield* report(`${turnId}:steer-late:${ref}`, STEER_LATE, entry.threadId, { deliveryId });
    }
  });

  /**
   * For a Driver whose ledger comes from hooks: its turn events keep the process state, and
   * each turn end goes to the engine as the cross-check of what the hooks recorded.
   */
  const onHookLedgerEvent = Effect.fn("Supervisor.onHookLedgerEvent")(function* (
    entry: Live,
    event: Extract<DriverEvent, { readonly type: "turn-started" | "turn-ended" }>,
  ) {
    const { threadId, generation } = entry;
    if (event.type === "turn-started") {
      if (entry.openTurnId !== undefined) return;
      yield* cancelIdle(entry);
      entry.openTurnId = nextTurnId(entry);
      entry.turns++;
      entry.turnDeliveryId = entry.pendingDeliveryId;
      entry.pendingDeliveryId = undefined;
      entry.pendingAccepted = false;
      return;
    }
    const turnId = entry.openTurnId;
    if (turnId === undefined) return;
    entry.openTurnId = undefined;
    entry.lastActiveAt = yield* Clock.currentTimeMillis;
    entry.lastTurn = { turnId, outcome: event.outcome };
    yield* entry.interrupter.turnEnded;
    yield* settleSteersAtTurnEnd(entry, turnId, event.promptRefs ?? []);
    const deliveryIds = new Set<string>();
    if (entry.turnDeliveryId !== undefined) deliveryIds.add(entry.turnDeliveryId);
    entry.turnDeliveryId = undefined;
    for (const ref of event.promptRefs ?? []) {
      const deliveryId = entry.promptDeliveries.get(ref);
      if (deliveryId === undefined) continue;
      deliveryIds.add(deliveryId);
      entry.promptDeliveries.delete(ref);
    }
    // A prompt queued during this turn starts its own turn next: stay warm for it. Armed before
    // the result is reported, so a Thread that reads idle always has its idle timer running; the
    // timer re-checks everything under the Thread's lock when it fires.
    if (entry.pendingDeliveryId === undefined) yield* armIdle(entry);
    yield* report(`${turnId}:result`, TURN_RESULT, threadId, {
      generation,
      outcome: event.outcome,
      deliveryIds: [...deliveryIds],
      ...(event.finalText === undefined ? {} : { finalText: event.finalText }),
      ...(event.detail === undefined ? {} : { detail: event.detail }),
    });
  });

  const onEvent = Effect.fn("Supervisor.onEvent")(function* (entry: Live, event: DriverEvent) {
    const { threadId, generation } = entry;
    if (entry.hookLedger && (event.type === "turn-started" || event.type === "turn-ended")) {
      return yield* onHookLedgerEvent(entry, event);
    }
    switch (event.type) {
      case "steer-read": {
        const deliveryId = entry.pendingSteers.get(event.ref);
        if (deliveryId === undefined) {
          entry.earlyReads.add(event.ref);
          return;
        }
        entry.pendingSteers.delete(event.ref);
        return yield* report(`${generation}:steer-read:${event.ref}`, STEER_READ, threadId, {
          deliveryId,
        });
      }
      case "input-dropped": {
        const deliveryId =
          entry.pendingSteers.get(event.ref) ?? entry.promptDeliveries.get(event.ref);
        if (deliveryId === undefined) {
          entry.earlyDrops.add(event.ref);
          return;
        }
        entry.pendingSteers.delete(event.ref);
        entry.promptDeliveries.delete(event.ref);
        if (entry.pendingDeliveryId === deliveryId) {
          entry.pendingDeliveryId = undefined;
          entry.pendingAccepted = false;
        }
        return yield* report(`${generation}:dropped:${event.ref}`, INPUT_DROPPED, threadId, {
          deliveryId,
        });
      }
      case "turn-started": {
        if (entry.openTurnId !== undefined) return;
        yield* cancelIdle(entry);
        const turnId = nextTurnId(entry);
        entry.turns++;
        const deliveryId = entry.pendingDeliveryId;
        entry.openTurnId = turnId;
        entry.pendingDeliveryId = undefined;
        entry.pendingAccepted = false;
        return yield* report(`${turnId}:started`, TURN_STARTED, threadId, {
          turnId,
          ...(deliveryId === undefined ? {} : { deliveryId }),
          ...(event.byBen === true && deliveryId === undefined ? { byBen: true } : {}),
        });
      }
      case "turn-ended": {
        const turnId = entry.openTurnId;
        if (turnId === undefined) return;
        entry.openTurnId = undefined;
        entry.lastTurn = { turnId, outcome: event.outcome };
        yield* entry.interrupter.turnEnded;
        yield* settleSteersAtTurnEnd(entry, turnId, event.promptRefs ?? []);
        // pi is idle, so a prompt it already accepted was read in this turn.
        if (entry.pendingAccepted) {
          entry.pendingDeliveryId = undefined;
          entry.pendingAccepted = false;
        }
        // Armed before the end is reported, as on the hooks path: a Thread that reads idle
        // always has its idle timer running.
        if (entry.pendingDeliveryId === undefined) yield* armIdle(entry);
        return yield* report(`${turnId}:ended`, TURN_ENDED, threadId, {
          turnId,
          outcome: event.outcome,
          ...(event.finalText === undefined ? {} : { finalText: event.finalText }),
          ...(event.byBen === true ? { byBen: true } : {}),
        });
      }
      case "session-changed":
        return yield* report(
          `${generation}:session:${++entry.sessionChanges}`,
          HEADLESS_SESSION_CHANGED,
          threadId,
          { generation, sessionRef: event.sessionRef },
        );
      case "context-compacted":
        return yield* report(
          `${generation}:compacted:${++entry.compactions}`,
          HEADLESS_CONTEXT_COMPACTED,
          threadId,
          {},
        );
      case "dialog-cancelled":
        return yield* report(
          `${generation}:dialog:${++entry.dialogs}`,
          HEADLESS_DIALOG_CANCELLED,
          threadId,
          {
            method: event.method,
            title: event.title,
            ...(event.detail === undefined ? {} : { detail: event.detail }),
          },
        );
      case "approval-requested": {
        const { requestId } = event.request;
        const recorded = yield* Effect.result(
          engine.dispatch({
            commandId: `${generation}:approval:${requestId}`,
            type: APPROVAL_REQUEST,
            threadId,
            payload: { generation, ...event.request },
          }),
        );
        if (recorded._tag === "Success") return;
        // Unrecorded, no one could ever answer it, and the Harness would wait for good.
        yield* Effect.logWarning("An Approval was not recorded; denying its tool call", {
          threadId,
          requestId,
          cause: recorded.failure.message,
        });
        if (entry.process.answerApproval === undefined) return;
        yield* entry.process.answerApproval(requestId, {
          decision: "deny",
          reason: `regent could not record the Approval: ${recorded.failure.message}`,
        });
        return;
      }
      case "approval-withdrawn":
        return yield* report(
          `${generation}:approval-withdrawn:${event.requestId}`,
          APPROVAL_WITHDRAWN,
          threadId,
          { generation, requestId: event.requestId },
        );
      case "activity":
        if (event.activity.kind === "tool-ended") yield* entry.interrupter.toolBoundary;
        return yield* PubSub.publish(yield* hub(threadId), event.activity);
    }
  });

  /**
   * Uninterruptible: once the Lease is recorded, the exit watcher must be running, or an
   * interrupt (an archive cancelling the delivery) would orphan the process and its Lease.
   */
  const start = Effect.fn("Supervisor.start")(function* (threadId: string) {
    const thread = yield* threadRow(threadId);
    if (thread === undefined || thread.archived_at !== null) {
      return yield* new DriverError({ operation: "start", detail: "the Thread is archived" });
    }
    const runnable = harnesses.runnable(thread.harness);
    if (runnable === undefined) {
      return yield* new DriverError({
        operation: "start",
        detail: `regent has no Headless Driver for ${thread.harness}`,
      });
    }
    const { definition: harness, driver } = runnable;
    const generation = SecureRandom.uuidV4Unsafe();
    // A session with turns must be resumed: one the Harness can no longer resume is lost (#14).
    const mustResume =
      thread.session_ref !== null &&
      (yield* sql`
        SELECT 1 FROM turns WHERE thread_id = ${threadId} AND session_ref = ${thread.session_ref}
        LIMIT 1
      `.pipe(Effect.orDie)).length > 0;
    // The launch's credential: its hooks and Adapter prove with it that they belong to this
    // Lease holder (amendment 4 of #1). Only its hash is recorded.
    const token = newToken();
    const role = roleLaunchSettings(thread.launch);
    const env = launchEnv({
      threadId,
      socketPath: options.socketPath,
      token,
      headless: true,
      roleEnv: role.env,
    });
    // Read before the process writes, for the divergence check (amendment 5 of #1).
    const tipAt =
      mustResume && thread.session_ref !== null && harness.transcript !== undefined
        ? yield* harness.transcript.tip({ cwd: thread.cwd, sessionRef: thread.session_ref, env })
        : undefined;
    const scope = yield* Scope.make();
    const spawned = yield* driver
      .start({
        threadId,
        label: `${thread.project}/${thread.name}`,
        cwd: thread.cwd,
        model: thread.model,
        permissionMode: thread.permission_mode,
        sessionRef: thread.session_ref ?? undefined,
        mustResume,
        env,
        launchArgs: role.args,
        hasParent: thread.parent !== null,
      })
      .pipe(
        Scope.provide(scope),
        Effect.onError(() => Scope.close(scope, Exit.void)),
      );
    // The Lease is recorded before any prompt. A refusal (archived meanwhile, or another
    // holder) stops the process again.
    const acquired = yield* Effect.result(
      engine.dispatch({
        commandId: `${generation}:started`,
        type: HEADLESS_STARTED,
        threadId,
        payload: {
          generation,
          pid: spawned.pid,
          processStart: spawned.processStart,
          sessionRef: spawned.sessionRef,
          tokenHash: hashToken(token),
          ...(tipAt === undefined ? {} : { tipAt }),
        },
      }),
    );
    if (acquired._tag === "Failure") {
      yield* spawned.stop;
      yield* Scope.close(scope, Exit.void);
      return yield* new DriverError({
        operation: "start",
        detail: `the Lease was refused: ${acquired.failure.message}`,
      });
    }
    const entry: Live = {
      threadId,
      generation,
      process: spawned,
      scope,
      hookLedger: harness.turnLedger === "hooks",
      exitReported: yield* Deferred.make<void>(),
      turns: 0,
      sessionChanges: 0,
      compactions: 0,
      dialogs: 0,
      openTurnId: undefined,
      turnDeliveryId: undefined,
      promptDeliveries: new Map(),
      pendingSteers: new Map(),
      earlyReads: new Set(),
      earlyDrops: new Set(),
      lastTurn: undefined,
      interrupter: makeInterrupter({
        interrupt: spawned.interrupt,
        onArmed: Effect.suspend(() =>
          hub(threadId).pipe(
            Effect.flatMap((activity) =>
              PubSub.publish(activity, { kind: "awaiting-tool-boundary" }),
            ),
            Effect.asVoid,
          ),
        ),
        // Waits until the exit is recorded: the exit cuts the turn and requeues unread prompts.
        kill: Effect.suspend(() => stopEntry(entry)),
      }),
      lastActiveAt: yield* Clock.currentTimeMillis,
      pendingDeliveryId: undefined,
      pendingAccepted: false,
      idleTimer: undefined,
      stopping: false,
      shuttingDown: false,
      staleSettings: false,
      tuiAttached: false,
    };
    live.set(threadId, entry);

    // One event at a time, each handled (its reports committed) before the next is pulled.
    // Tests rely on this: the fake Driver's `handled` resolves when the pump pulls past an event.
    const pump = yield* spawned.events.pipe(
      Stream.runForEach((event) => onEvent(entry, event)),
      Effect.forkIn(fibers),
    );
    yield* spawned.exited.pipe(
      Effect.flatMap((exit) =>
        Effect.gen(function* () {
          // Everything the process reported comes before its exit, so a turn it started is
          // recorded before the exit cuts it.
          yield* Fiber.await(pump);
          if (live.get(threadId) === entry) live.delete(threadId);
          yield* cancelIdle(entry);
          yield* report(`${generation}:exited`, HEADLESS_EXITED, threadId, {
            generation,
            ...(exit.code === undefined ? {} : { code: exit.code }),
            detail: entry.shuttingDown
              ? `stopped because the Daemon is stopping (${exit.detail})`
              : entry.stopping
                ? `stopped by regent (${exit.detail})`
                : exit.detail,
            // A process that exits by itself while the Daemon stops is still part of the stop.
            ...(entry.shuttingDown
              ? { stoppedBy: "daemon" }
              : entry.stopping
                ? { stoppedBy: "regent" }
                : {}),
            ...(exit.resumeFailed === undefined
              ? {}
              : { resumeFailed: lostReport(exit.resumeFailed) }),
          });
        }),
      ),
      Effect.ensuring(
        Deferred.succeed(entry.exitReported, undefined).pipe(
          Effect.andThen(Scope.close(scope, Exit.void)),
        ),
      ),
      Effect.forkIn(fibers),
    );
    return entry;
  }, Effect.uninterruptible);

  /**
   * On Daemon shutdown (`regent daemon stop`, or a signal), each process's running turn is
   * interrupted and recorded as cut off, for the next start to continue (#1, story 5;
   * amendment 13), and the process is stopped, so its Lease is released before the database
   * closes. An interrupt the Harness never acknowledges kills the process.
   */
  const shutDown = Effect.fn("Supervisor.shutDown")(function* (entry: Live) {
    entry.shuttingDown = true;
    yield* cancelIdle(entry);
    yield* report(`${entry.generation}:stopping`, HEADLESS_STOPPING, entry.threadId, {});
    // Within the Daemon's stop grace: a Harness slow to acknowledge is stopped anyway, and its
    // exit cuts the turn.
    if (entry.openTurnId !== undefined) {
      yield* entry.process.interrupt.pipe(
        Effect.timeoutOption(SHUTDOWN_INTERRUPT_GRACE),
        Effect.ignore,
      );
    }
    yield* stopEntry(entry);
  });
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      // A Thread with a delivery the stopped worker never ran has no process to stop, but the
      // next start resumes it as planned too.
      const delivering = yield* sql<{ readonly thread_id: string }>`
        SELECT DISTINCT thread_id FROM deliveries WHERE status IN ('scheduled', 'sent')
      `.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not mark undelivered Threads for the next start", {
            cause: String(cause),
          }).pipe(Effect.as([])),
        ),
      );
      const stopId = SecureRandom.uuidV4Unsafe();
      for (const { thread_id } of delivering) {
        if (live.has(thread_id)) continue;
        yield* report(`stopping:${stopId}:${thread_id}`, HEADLESS_STOPPING, thread_id, {});
      }
      yield* Effect.forEach([...live.values()], shutDown, {
        concurrency: "unbounded",
        discard: true,
      });
    }).pipe(Effect.timeoutOption(STOP_ALL_TIMEOUT), Effect.asVoid),
  );

  /**
   * A Thread born `tui` with no session yet runs this prompt as its first turn in a hidden TUI
   * (#11). Returns whether it did. When the trust dialog blocked the TUI, or no terminal could
   * be opened, the Thread is born Headless instead, and the caller starts it.
   */
  const birthIfUnborn = Effect.fn("Supervisor.birthIfUnborn")(function* (
    threadId: string,
    prompt: string,
  ) {
    const thread = yield* threadRow(threadId);
    if (
      thread === undefined ||
      thread.archived_at !== null ||
      thread.born !== "tui" ||
      thread.session_ref !== null
    ) {
      return false;
    }
    const runnable = harnesses.runnable(thread.harness);
    if (runnable === undefined) return false;
    const outcome = yield* birth.birth(
      runnable.definition.birthCommand,
      {
        threadId,
        cwd: thread.cwd,
        model: thread.model,
        permissionMode: thread.permission_mode,
        launch: roleLaunchSettings(thread.launch),
      },
      prompt,
    );
    if (outcome.born) return true;
    yield* engine
      .dispatch({
        commandId: `birth-fell-back:${threadId}`,
        type: BIRTH_FELL_BACK,
        threadId,
        payload: {
          cwd: thread.cwd,
          cause: outcome.cause,
          ...(outcome.detail === undefined ? {} : { detail: outcome.detail }),
        },
      })
      .pipe(
        Effect.mapError(
          (error) =>
            new DriverError({
              operation: "record the fallback to born Headless",
              detail: error.message,
            }),
        ),
      );
    return false;
  });

  /** Starts or reuses the Thread's process and hands it the prompt. Under the Thread's lock. */
  const deliverLocked = Effect.fn("Supervisor.deliverLocked")(function* (
    threadId: string,
    deliveryId: string,
    prompt: string,
  ): Effect.fn.Return<
    { readonly disposition: "started" | "queued" | "handled"; readonly ref?: string },
    DriverError | SessionLost
  > {
    // The birth's turn carries the prompt; the hooks record it, and later deliveries resume
    // the session Headless.
    if (!live.has(threadId) && (yield* birthIfUnborn(threadId, prompt))) {
      return { disposition: "started" };
    }
    // An idle process launched with settings `regent set` has since changed starts again.
    const current = live.get(threadId);
    if (current?.staleSettings === true && isQuiet(current)) {
      yield* stopEntry(current);
    }
    const entry = live.get(threadId) ?? (yield* start(threadId));
    yield* cancelIdle(entry);
    entry.pendingDeliveryId = deliveryId;
    entry.pendingAccepted = false;
    const accepted = yield* entry.process.prompt(prompt).pipe(
      Effect.tapError(() =>
        Effect.sync(() => {
          if (entry.pendingDeliveryId === deliveryId) entry.pendingDeliveryId = undefined;
        }),
      ),
    );
    if (entry.pendingDeliveryId === deliveryId) entry.pendingAccepted = true;
    if (accepted.ref !== undefined) entry.promptDeliveries.set(accepted.ref, deliveryId);
    entry.lastActiveAt = yield* Clock.currentTimeMillis;
    if (accepted.disposition === "handled") {
      entry.pendingDeliveryId = undefined;
      if (entry.openTurnId === undefined) yield* armIdle(entry);
    }
    return accepted;
  });

  const interruptTurn = Effect.fn("Supervisor.interruptTurn")(function* (
    threadId: string,
    options: { readonly atToolBoundary?: boolean },
  ): Effect.fn.Return<InterruptResult | "idle"> {
    const entry = live.get(threadId);
    if (entry === undefined || !(yield* turnRunning(entry))) return "idle";
    // A turn the hook opened first has no id here yet: it is the next one to start.
    const turnId = entry.openTurnId ?? nextTurnId(entry);
    return yield* entry.interrupter.interrupt(options).pipe(
      // The turn ended by itself before the Harness took the interrupt.
      Effect.map((result) =>
        result === "interrupted" &&
        entry.lastTurn?.turnId === turnId &&
        entry.lastTurn.outcome !== "interrupted"
          ? ("idle" as const)
          : result,
      ),
    );
  });

  return {
    deliver: (
      threadId: string,
      deliveryId: string,
      prompt: string,
    ): Effect.Effect<HandOff, DriverError | SessionLost> =>
      lock.withLock(
        threadId,
        deliverLocked(threadId, deliveryId, prompt).pipe(
          Effect.map(({ disposition }) => ({ disposition, late: false })),
        ),
      ),
    /**
     * Steers the prompt into the Thread's running turn, or the one its process is starting. With
     * no turn under way (it ended, or the process exited, before this ran) the steer is late, and
     * goes as a queued prompt instead.
     */
    steer: (
      threadId: string,
      deliveryId: string,
      prompt: string,
    ): Effect.Effect<HandOff, DriverError | SessionLost> =>
      lock.withLock(
        threadId,
        Effect.gen(function* () {
          const entry = live.get(threadId);
          if (entry === undefined || !(yield* turnRunning(entry))) {
            const prompted = yield* deliverLocked(threadId, deliveryId, prompt);
            return { disposition: prompted.disposition, late: true };
          }
          const accepted = yield* entry.process.steer(prompt);
          entry.lastActiveAt = yield* Clock.currentTimeMillis;
          switch (accepted.disposition) {
            case "queued": {
              const { ref } = accepted;
              if (entry.earlyReads.delete(ref)) {
                yield* report(`${entry.generation}:steer-read:${ref}`, STEER_READ, threadId, {
                  deliveryId,
                });
              } else if (entry.earlyDrops.delete(ref)) {
                yield* report(`${entry.generation}:dropped:${ref}`, INPUT_DROPPED, threadId, {
                  deliveryId,
                });
              } else {
                entry.pendingSteers.set(ref, deliveryId);
              }
              return { disposition: "queued" as const, late: false };
            }
            case "started":
              // The turn ended in the Harness before the steer arrived: it started its own.
              yield* cancelIdle(entry);
              entry.pendingDeliveryId = deliveryId;
              entry.pendingAccepted = true;
              entry.promptDeliveries.set(accepted.ref, deliveryId);
              return { disposition: "started" as const, late: true };
            case "handled":
              return { disposition: "handled" as const, late: false };
          }
        }),
      ),
    /**
     * Interrupts the Thread's running turn, at once or at the next tool boundary. `idle`: no
     * turn was running, or it ended by itself first. Not under the Thread's lock: a boundary
     * can be a long wait.
     */
    interrupt: (
      threadId: string,
      options: { readonly atToolBoundary?: boolean } = {},
    ): Effect.Effect<InterruptResult | "idle"> => interruptTurn(threadId, options),
    /**
     * Hands Ben's answer to the process that asked. `false`: that process is gone, or no longer
     * waits for the request.
     */
    answerApproval: (
      threadId: string,
      generation: string,
      requestId: string,
      answer: ApprovalAnswer,
    ): Effect.Effect<boolean> =>
      Effect.suspend(() => {
        const entry = live.get(threadId);
        if (
          entry === undefined ||
          entry.generation !== generation ||
          entry.process.answerApproval === undefined
        ) {
          return Effect.succeed(false);
        }
        return entry.process.answerApproval(requestId, answer);
      }),
    /**
     * Applies `regent set`'s new settings to the Thread's process, if one runs. One that cannot
     * take them live is restarted: now if it is idle, else by the next delivery that finds it so.
     * Either way the next launch reads them from the Thread.
     */
    applySettings: (threadId: string, settings: LiveSettings): Effect.Effect<void> =>
      lock.withLock(
        threadId,
        Effect.gen(function* () {
          const entry = live.get(threadId);
          if (entry === undefined) return;
          if (entry.process.applySettings !== undefined) {
            const applied = yield* Effect.result(entry.process.applySettings(settings));
            if (applied._tag === "Success") return;
            yield* Effect.logWarning("Could not apply new settings live; restarting when idle", {
              threadId,
              cause: applied.failure.message,
            });
          }
          entry.staleSettings = true;
          if (isQuiet(entry)) {
            yield* stopEntry(entry);
          }
        }),
      ),
    /**
     * For a TUI that joins the process (Codex, #60): starts the Thread's process if none runs,
     * marks a TUI attached to it, and returns the endpoint the TUI joins.
     */
    serve: (threadId: string): Effect.Effect<string, DriverError | SessionLost> =>
      lock.withLock(
        threadId,
        Effect.gen(function* () {
          const existing = live.get(threadId);
          const entry = existing ?? (yield* start(threadId));
          const endpoint = entry.process.attachEndpoint;
          if (endpoint === undefined || entry.process.setTuiAttached === undefined) {
            if (existing === undefined) yield* stopEntry(entry);
            return yield* new DriverError({
              operation: "serve a TUI",
              detail: "its Harness's process takes no second client",
            });
          }
          yield* cancelIdle(entry);
          entry.tuiAttached = true;
          yield* entry.process.setTuiAttached(true);
          return endpoint;
        }),
      ),
    /**
     * The TUI left the Thread's process (Codex, #60): what it never answered goes to Ben through
     * regent, and an idle process may time out again.
     */
    tuiLeft: (threadId: string): Effect.Effect<void> =>
      lock.withLock(
        threadId,
        Effect.gen(function* () {
          const entry = live.get(threadId);
          if (entry === undefined || !entry.tuiAttached) return;
          entry.tuiAttached = false;
          if (entry.process.setTuiAttached !== undefined) {
            yield* entry.process.setTuiAttached(false);
          }
          if (!isQuiet(entry)) return;
          // `regent set` changed what this process was launched with while the TUI was on it.
          if (entry.staleSettings) return yield* stopEntry(entry);
          yield* armIdle(entry);
        }),
      ),
    /** Stops the Thread's process, if any, and waits until its exit is recorded. */
    stop: (threadId: string) =>
      lock.withLock(
        threadId,
        Effect.suspend(() => {
          const entry = live.get(threadId);
          return entry === undefined ? Effect.void : stopEntry(entry);
        }),
      ),
    /** Live tool and text activity for Peek, from the moment of subscribing. */
    activity: (threadId: string) =>
      hub(threadId).pipe(Effect.flatMap(PubSub.subscribe), Effect.map(Stream.fromSubscription)),
    pid: (threadId: string) => live.get(threadId)?.process.pid,
    /** How many live processes report background work pending, which a stop would kill. */
    withPendingWork: Effect.gen(function* () {
      let count = 0;
      for (const entry of live.values()) {
        if (entry.process.pendingWork !== undefined && (yield* entry.process.pendingWork)) count++;
      }
      return count;
    }),
  };
});

export type Supervisor = Effect.Success<ReturnType<typeof make>>;
