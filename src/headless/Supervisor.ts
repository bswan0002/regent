/**
 * The Supervisor owns the daemon's live headless processes: at most one per Thread. It starts
 * them for deliveries, reports what they do as engine commands, stops them after the idle
 * timeout, and reports their exit, which is what releases the lease.
 *
 * Follows t3code's `ProviderSessionManager` (`apps/server/src/orchestration-v2/ProviderSessionManager.ts`,
 * commit 73c1866): a 2-minute idle timer reset by activity (`:93-99,1754-1847`), and release on
 * observed exit (prior-art comment on #1, section 6). Deviations:
 * - The idle timer is an outbox timer, not a fiber's sleep (#343): arming it reports
 *   `headless.idle-armed`, whose effect is due at the timeout and calls `idleCheck`. A reset
 *   leaves the old timer to find itself stale; only the latest arm may stop the process.
 * - t3code releases its own session entry on idle; regent's lease is a read model, so release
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
 *   the inbox's routing does (`inbox.ts`), since a hook can open the turn before this process's events say so (#65).
 *   t3code has one ledger, its own, and parks a steer into a starting turn instead
 *   (`Orchestrator.ts:8149-8181`).
 * - A turn the user did not start gets a silence clock here, beside the activity hub, and an outbox
 *   watch that opens its `turn-silent` item (#385). t3code has no counterpart: it never flags a
 *   running turn gone quiet.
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
import * as Semaphore from "effect/Semaphore";
import type * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { turnActivity } from "../chat/activity.ts";
import * as Config from "../config/Config.ts";
import type { CommandOperation, PayloadOf } from "../engine/Operation.ts";
import * as KeyedLock from "../engine/KeyedLock.ts";
import { again, type Again, type EngineHandle } from "../engine/Module.ts";
import { launchEnv, threadEnv } from "./launchEnv.ts";
import { isLive, readThread } from "../threads/row.ts";
import { qualifiedName } from "../threads/vocabulary.ts";
import type { HarnessRegistry } from "../harness/HarnessRegistry.ts";
import { seedOpening } from "../requests/reminder.ts";
import { threadLaunchSettings, threadRoleBlock } from "../roles/Roles.ts";
import { sessionHoldsRole } from "../harness/HarnessDefinition.ts";
import {
  type ApprovalAnswer,
  DriverError,
  type DriverEvent,
  type HeadlessProcess,
  type InputRefused,
  type LiveSettings,
  lostReport,
  type PromptInput,
  type SessionLost,
} from "./Driver.ts";
import { SHUTDOWN_INTERRUPT_GRACE, SHUTDOWN_TIMEOUT } from "../daemon/stopGrace.ts";
import {
  type AttachSignal,
  type InterruptResult,
  type Interrupter,
  makeInterrupter,
} from "./Interrupter.ts";
import { hashToken, newToken } from "./launchToken.ts";
import * as Tracker from "./processTracker.ts";
import * as ReadModel from "./readModel.ts";
import {
  ApprovalRequest,
  ApprovalWithdrawn,
  DeliveryEvidence,
  DeliverySend,
  HeadlessContextCompacted,
  HeadlessDialogCancelled,
  HeadlessExited,
  HeadlessIdleArmed,
  HeadlessModelReported,
  type IdleArmedPayload,
  HeadlessSessionChanged,
  HeadlessStarted,
  HeadlessStopping,
  type Report,
  report as reportOf,
  TurnSilenceOver,
  TurnSilent,
  TurnWatchArmed,
  type TurnWatchPayload,
} from "./reports.ts";

/**
 * How the harness took a delivery. `late`: it was meant as a steer, but no turn was running, so
 * it went as a prompt after the running turn instead.
 */
export interface HandOff {
  readonly disposition: "started" | "queued" | "handled";
  readonly late: boolean;
}

/**
 * Records a delivery's send for the process that holds the lease as `generation` (ADR-0017): the
 * `handOver` a driver runs just before its write. Its command id is per process and delivery, so
 * running it twice for one process replays the first answer.
 */
export const recordSend = (
  engine: EngineHandle,
  input: {
    readonly threadId: string;
    readonly deliveryId: string;
    readonly text: string;
    readonly generation: string;
    /** Where the harness's record stood just before the send (#909). */
    readonly checkpoint?: string;
  },
): Effect.Effect<void, DriverError> => {
  const { threadId, deliveryId, text, generation, checkpoint } = input;
  return engine
    .dispatch({
      commandId: `${generation}:send:${deliveryId}`,
      type: DeliverySend.name,
      threadId,
      payload: {
        deliveryId,
        text,
        generation,
        ...(checkpoint === undefined ? {} : { checkpoint }),
      } satisfies PayloadOf<typeof DeliverySend>,
    })
    .pipe(
      Effect.asVoid,
      Effect.mapError(
        (error) => new DriverError({ operation: "record the send", detail: error.message }),
      ),
    );
};

/** How long pending background work may keep an idle process warm (amendment 12 of #1). */
const PENDING_WORK_CAP = Duration.hours(4);

/** Live activity for peek, not recorded. */
export type Activity =
  | Extract<DriverEvent, { readonly type: "activity" }>["activity"]
  /** An interrupt (an attach's) waits for the running turn's next tool boundary. */
  | { readonly kind: "awaiting-tool-boundary" };

/** A watched turn's silence clock (#385). */
interface Silence {
  readonly turnId: string;
  /** The latest watch armed for it: an older one finds itself stale. */
  watch: number;
  /** When that watch next runs. */
  watchDueAt: number;
  lastEventAt: number;
  /** Tools started and not yet ended, oldest first. Drivers give no call ids, so by name. */
  readonly tools: Array<string>;
  /** The latest watch reported the silence; the turn's next event or end resolves its item. */
  reported: boolean;
}

/** What a delivery says, before its driver chooses how to say it to the harness. */
export type Prompt = Pick<PromptInput, "text" | "skill" | "skills">;

interface Live {
  readonly chat: ReturnType<typeof turnActivity>;
  readonly threadId: string;
  readonly generation: string;
  readonly process: HeadlessProcess;
  readonly scope: Scope.Closeable;
  readonly exitReported: Deferred.Deferred<void>;
  sessionChanges: number;
  compactions: number;
  dialogs: number;
  /** Turn, delivery, and steer bookkeeping: changed only by `track`. */
  tracker: Tracker.State;
  readonly interrupter: Interrupter;
  /** How many idle timers this process has armed. */
  idleArmCount: number;
  /** The arm of the idle timer that may stop it, if one runs. */
  idleArmed: number | undefined;
  stopping: boolean;
  /**
   * Why regent stopped the process after a write with no trustworthy answer (ADR-0017). Its exit
   * is still a fault, not a stop regent planned, so a turn it cut is continued as after a crash.
   */
  unansweredCause: string | undefined;
  /** The daemon is stopping: the exit report says so, and the next start continues the turn. */
  shuttingDown: boolean;
  /**
   * `regent set` changed a setting this process could not take live: the next delivery that
   * finds it idle restarts it, so the new launch gets them.
   */
  staleSettings: boolean;
  /**
   * The role's `<regent-role>` block the session's instructions hold, for a harness whose registry
   * entry says `roleInstructions: "session"` or `"live"` (#844); undefined otherwise, or when the role had no
   * instructions. A delivery puts an edited role in its place where the driver can (#848).
   */
  roleInstructions: string | undefined;
  /**
   * A TUI shares this process (Codex, #60): it is never stopped for idleness or new settings
   * while the TUI is on it.
   */
  tuiAttached: boolean;
  /** The running turn's silence clock, when regent watches the turn. */
  silence: Silence | undefined;
  /** How many silence watches this process has armed. */
  silenceWatches: number;
  /** Orders a watch's item against the event that resolves it. */
  readonly silenceLock: Semaphore.Semaphore;
  /** The tool calls under way, oldest first, for an attach's waiting pane (#501). */
  readonly tools: Array<RunningTool>;
}

/** A tool call under way in a headless turn, as its driver reported it. */
export interface RunningTool {
  readonly tool: string;
  readonly summary: string;
  /** When it started, in epoch ms. */
  readonly startedAt: number;
}

export interface SupervisorOptions {
  readonly sql: SqlClient.SqlClient;
  readonly engine: EngineHandle;
  /** The harnesses it runs, with their drivers. */
  readonly harnesses: HarnessRegistry;
  readonly configDir: string;
  /** Handed to each process, so its hooks and adapter can reach the daemon. */
  readonly socketPath: string;
}

/** How long a quiet process runs before it is stopped: the setting, or its default. */
export const idleTimeout = (configDir: string): Duration.Duration => {
  const settings = Config.loadSettings(configDir);
  return Duration.seconds(
    "problem" in settings
      ? Config.DEFAULT_SETTINGS.headlessIdleTimeoutSeconds
      : settings.headlessIdleTimeoutSeconds,
  );
};

/** How long a watched turn may go without a driver event, with no tool running and with one. */
const turnSilentAfter = (configDir: string) => {
  const loaded = Config.loadSettings(configDir);
  const settings = "problem" in loaded ? Config.DEFAULT_SETTINGS : loaded;
  return {
    quietMs: settings.turnSilentAfterSeconds * 1000,
    toolMs: settings.turnSilentToolAfterSeconds * 1000,
  };
};

export const make = Effect.fn("Supervisor.make")(function* (options: SupervisorOptions) {
  const { sql, engine, harnesses } = options;
  // Pumps and exit watchers live here. It closes after the stop-all finalizer
  // below (finalizers run in reverse), so stopping processes can still report their exits.
  const fibers = yield* Scope.make();
  yield* Effect.addFinalizer((exit) => Scope.close(fibers, exit));
  const readModel = ReadModel.make(sql);
  const lock = yield* KeyedLock.make<string>();
  const live = new Map<string, Live>();
  const chatListeners = new Map<string, Set<() => void>>();
  const hubs = new Map<string, PubSub.PubSub<Activity>>();

  const hub = Effect.fn("Supervisor.hub")(function* (threadId: string) {
    const existing = hubs.get(threadId);
    if (existing !== undefined) return existing;
    const created = yield* PubSub.sliding<Activity>(256);
    hubs.set(threadId, created);
    return created;
  });

  const send = (threadId: string, { operation, commandId, payload }: Report) =>
    engine.dispatch({ commandId, type: operation.name, threadId, payload });
  const reportOrWarn = (threadId: string, report: Report) =>
    send(threadId, report).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("A headless process report was not recorded", {
          threadId,
          type: report.operation.name,
          cause: String(cause),
        }),
      ),
      Effect.asVoid,
    );
  const report = <Op extends CommandOperation>(
    operation: Op,
    commandId: string,
    threadId: string,
    payload: PayloadOf<Op>,
  ) => reportOrWarn(threadId, reportOf(operation, commandId, payload));

  /** No turn, no prompt on its way, and no TUI on it: the process may be stopped. */
  const isQuiet = (entry: Live) => !entry.tuiAttached && Tracker.isQuiet(entry.tracker);
  /**
   * Whether the Thread's turn is running, for a steer or interrupt: the process's view, which is
   * ahead of a ledger its driver events feed, or else the ledger. A Thread whose ledger comes
   * from hooks asks that ledger, as the inbox's routing does: Claude's hook can open the turn before the
   * event pump has handled the driver's `turn-started` (#65).
   */
  const turnRunning = (entry: Live) =>
    entry.tracker.openTurnId !== undefined || !entry.tracker.source.ledgerFromHooks
      ? Effect.succeed(entry.tracker.openTurnId !== undefined)
      : readModel.openTurn(entry.threadId).pipe(
          Effect.orDie,
          Effect.map((turn) => turn !== undefined),
        );

  const cancelIdle = (entry: Live) =>
    Effect.sync(() => {
      entry.idleArmed = undefined;
    });

  /** Waits for the process's exit to be reported, so the lease is released before returning. */
  const stopEntry = Effect.fn("Supervisor.stopEntry")(function* (entry: Live) {
    entry.stopping = true;
    yield* entry.process.stop;
    yield* Deferred.await(entry.exitReported);
  });

  /** Starts the idle timer anew: its outbox effect is due at the timeout. */
  const armIdle = Effect.fn("Supervisor.armIdle")(function* (entry: Live) {
    const arm = ++entry.idleArmCount;
    entry.idleArmed = arm;
    yield* report(HeadlessIdleArmed, `${entry.generation}:idle:${arm}`, entry.threadId, {
      generation: entry.generation,
      arm,
    });
  });

  /** The idle timer is due: stops the process if this timer is still its latest, and it is quiet. */
  const idleCheck = Effect.fn("Supervisor.idleCheck")(function* (
    threadId: string,
    timer: IdleArmedPayload,
  ) {
    const entry = live.get(threadId);
    if (entry?.generation !== timer.generation || entry.idleArmed !== timer.arm) return;
    if (!Tracker.isQuiet(entry.tracker)) return;
    // An attached TUI runs on this process; its detach arms the timer again.
    if (entry.tuiAttached) return;
    // A delivery the worker has not run yet keeps the process warm for it.
    if ((yield* readModel.unfinishedDeliveries(threadId).pipe(Effect.orDie)).length > 0) return;
    entry.idleArmed = undefined;
    // Background work would die with the process: wait for it, up to the cap.
    const pending =
      entry.process.pendingWork === undefined ? false : yield* entry.process.pendingWork;
    const idleFor = (yield* Clock.currentTimeMillis) - entry.tracker.lastActiveAt;
    if (pending && idleFor < Duration.toMillis(PENDING_WORK_CAP)) return yield* armIdle(entry);
    yield* stopEntry(entry);
  });

  /**
   * Applies one step of the process's bookkeeping, then performs its outputs in order. A step is
   * synchronous, so an input from the event pump and one from a steer never interleave.
   */
  const track = Effect.fn("Supervisor.track")(function* (entry: Live, input: Tracker.Input) {
    const { state, outputs } = Tracker.step(entry.tracker, input);
    entry.tracker = state;
    for (const output of outputs) {
      switch (output.type) {
        case "report":
          yield* reportOrWarn(entry.threadId, output);
          break;
        case "arm-idle":
          yield* armIdle(entry);
          break;
        case "cancel-idle":
          yield* cancelIdle(entry);
          break;
        case "turn-ended":
          entry.tools.length = 0;
          yield* entry.interrupter.turnEnded;
          break;
      }
    }
  });

  /** When the silence reaches its threshold: the longer one while a tool runs. */
  const silenceDueAt = (silence: Silence) => {
    const thresholds = turnSilentAfter(options.configDir);
    return (
      silence.lastEventAt + (silence.tools.length > 0 ? thresholds.toolMs : thresholds.quietMs)
    );
  };

  /** Arms a new watch, due when the silence reaches its threshold. Older watches find it stale. */
  const armSilenceWatch = Effect.fn("Supervisor.armSilenceWatch")(function* (
    entry: Live,
    silence: Silence,
  ) {
    silence.watch = ++entry.silenceWatches;
    silence.reported = false;
    silence.watchDueAt = silenceDueAt(silence);
    yield* report(TurnWatchArmed, `${entry.generation}:silence:${silence.watch}`, entry.threadId, {
      generation: entry.generation,
      turnId: silence.turnId,
      watch: silence.watch,
      dueAt: silence.watchDueAt,
    });
  });

  /**
   * The silence starts again. A new watch replaces the latest one when that one opened an item,
   * which the new one's arming resolves, or when it would run too late: a tool ended.
   */
  const silenceBroken = Effect.fn("Supervisor.silenceBroken")(function* (
    entry: Live,
    silence: Silence,
    now: number,
  ) {
    silence.lastEventAt = now;
    if (silence.reported || silenceDueAt(silence) < silence.watchDueAt) {
      yield* armSilenceWatch(entry, silence);
    }
  });

  /** The user answered an approval the turn waited on: its silence starts again. */
  const answeredSilence = Effect.fn("Supervisor.answeredSilence")(function* (entry: Live) {
    const now = yield* Clock.currentTimeMillis;
    yield* entry.silenceLock.withPermits(1)(
      Effect.suspend(() =>
        entry.silence === undefined ? Effect.void : silenceBroken(entry, entry.silence, now),
      ),
    );
  });

  /** Keeps the tool calls under way, as `silence.tools` does, with when each started. */
  const trackTool = (entry: Live, activity: Activity) =>
    activity.kind === "tool-started"
      ? Clock.currentTimeMillis.pipe(
          Effect.map((startedAt) => {
            entry.tools.push({ tool: activity.tool, summary: activity.summary, startedAt });
          }),
        )
      : Effect.sync(() => {
          if (activity.kind !== "tool-ended") return;
          const at = entry.tools.findLastIndex((running) => running.tool === activity.tool);
          if (at >= 0) entry.tools.splice(at, 1);
        });

  /**
   * After each driver event: starts or ends a watched turn's silence clock, or starts its silence
   * again. A turn the user started, typing in a TUI that shares the process, is theirs to watch.
   */
  const trackSilence = Effect.fn("Supervisor.trackSilence")(function* (
    entry: Live,
    event: DriverEvent,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const turnId = entry.tracker.openTurnId;
    yield* entry.silenceLock.withPermits(1)(
      Effect.gen(function* () {
        const silence = entry.silence;
        if (silence !== undefined && silence.turnId !== turnId) {
          entry.silence = undefined;
          if (silence.reported) {
            yield* report(
              TurnSilenceOver,
              `${entry.generation}:silence-over:${silence.watch}`,
              entry.threadId,
              { resolution: "Its turn ended." },
            );
          }
        }
        if (entry.silence !== undefined) {
          const current = entry.silence;
          // Tokens can only postpone the existing watch. The due check corrects its
          // deadline. Avoid reading configuration for every token, even with Chat closed.
          if (event.type === "text-delta" && !current.reported) {
            current.lastEventAt = now;
            return;
          }
          if (event.type === "activity" && event.activity.kind === "tool-started") {
            current.tools.push(event.activity.tool);
          } else if (event.type === "activity" && event.activity.kind === "tool-ended") {
            const at = current.tools.lastIndexOf(event.activity.tool);
            if (at >= 0) current.tools.splice(at, 1);
          }
          return yield* silenceBroken(entry, current, now);
        }
        if (
          turnId === undefined ||
          event.type !== "turn-started" ||
          (event.byHuman === true && entry.tracker.turnDeliveryId === undefined)
        ) {
          return;
        }
        const started: Silence = {
          turnId,
          watch: 0,
          watchDueAt: 0,
          lastEventAt: now,
          tools: [],
          reported: false,
        };
        entry.silence = started;
        yield* armSilenceWatch(entry, started);
      }),
    );
  });

  /**
   * A silence watch is due: opens the turn's item once the silence has reached its threshold, or
   * runs again when it would. The watch ends with the turn, its process, or its report.
   */
  const silenceCheck = Effect.fn("Supervisor.silenceCheck")(function* (
    threadId: string,
    watch: TurnWatchPayload,
  ): Effect.fn.Return<Again<TurnWatchPayload> | undefined> {
    const entry = live.get(threadId);
    if (entry === undefined || entry.generation !== watch.generation) return undefined;
    return yield* entry.silenceLock.withPermits(1)(
      Effect.gen(function* () {
        const silence = entry.silence;
        if (
          silence === undefined ||
          silence.turnId !== watch.turnId ||
          silence.watch !== watch.watch ||
          silence.reported
        ) {
          return undefined;
        }
        const now = yield* Clock.currentTimeMillis;
        const dueAt = silenceDueAt(silence);
        if (now < dueAt) {
          silence.watchDueAt = dueAt;
          // A new payload, so a drain moves the clock to it (#343).
          return again(dueAt - now, { ...watch, dueAt });
        }
        // Set even if the decider opens nothing (an approval pending): the next event, or the user's
        // answer, arms the next watch.
        silence.reported = true;
        const tool = silence.tools.at(-1);
        yield* report(TurnSilent, `${entry.generation}:silent:${silence.watch}`, threadId, {
          silentForMs: now - silence.lastEventAt,
          ...(tool === undefined ? {} : { tool }),
        });
        return undefined;
      }),
    );
  });

  const onEvent = Effect.fn("Supervisor.onEvent")(function* (entry: Live, event: DriverEvent) {
    yield* applyEvent(entry, event);
    if (entry.chat.update(event, yield* Clock.currentTimeMillis)) {
      for (const notify of chatListeners.get(entry.threadId) ?? []) notify();
    }
    yield* trackSilence(entry, event);
  });

  const applyEvent = Effect.fn("Supervisor.applyEvent")(function* (
    entry: Live,
    event: DriverEvent,
  ) {
    const { threadId, generation } = entry;
    switch (event.type) {
      case "turn-started":
      case "steer-read":
      case "input-dropped":
        return yield* track(entry, event);
      case "turn-ended":
        return yield* track(entry, { ...event, now: yield* Clock.currentTimeMillis });
      case "model-reported":
        return yield* report(
          HeadlessModelReported,
          `${generation}:model:${event.model}`,
          threadId,
          { model: event.model },
        );
      case "session-changed":
        return yield* report(
          HeadlessSessionChanged,
          `${generation}:session:${++entry.sessionChanges}`,
          threadId,
          { generation, sessionRef: event.sessionRef },
        );
      case "input-evidence": {
        const { deliveryId, inputId, skillLoaded } = event;
        return yield* report(
          DeliveryEvidence,
          `${generation}:evidence:${deliveryId}:${inputId ?? ""}:${skillLoaded ?? ""}`,
          threadId,
          {
            deliveryId,
            ...(inputId === undefined ? {} : { inputId }),
            ...(skillLoaded === undefined ? {} : { skillLoaded }),
          },
        );
      }
      case "context-compacted":
        return yield* report(
          HeadlessContextCompacted,
          `${generation}:compacted:${++entry.compactions}`,
          threadId,
          {},
        );
      case "dialog-cancelled":
        return yield* report(
          HeadlessDialogCancelled,
          `${generation}:dialog:${++entry.dialogs}`,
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
          send(
            threadId,
            reportOf(ApprovalRequest, `${generation}:approval:${requestId}`, {
              generation,
              ...event.request,
            }),
          ),
        );
        if (recorded._tag === "Success") return;
        // Unrecorded, no one could ever answer it, and the harness would wait for good.
        yield* Effect.logWarning("An approval was not recorded; denying its tool call", {
          threadId,
          requestId,
          cause: recorded.failure.message,
        });
        if (entry.process.answerApproval === undefined) return;
        yield* entry.process.answerApproval(requestId, {
          decision: "deny",
          reason: `Regent could not record the approval: ${recorded.failure.message}`,
        });
        return;
      }
      case "approval-withdrawn":
        return yield* report(
          ApprovalWithdrawn,
          `${generation}:approval-withdrawn:${event.requestId}`,
          threadId,
          { generation, requestId: event.requestId },
        );
      case "text-delta":
        return;
      case "activity": {
        const part = event.activity;
        if (part.kind === "text" && part.hidden) return;
        yield* trackTool(entry, part);
        if (part.kind === "tool-ended") yield* entry.interrupter.toolBoundary;
        // Peek receives complete blocks only. Transcript and stream ids belong to Chat.
        const activity: Activity =
          part.kind === "text"
            ? { kind: part.kind, text: part.text }
            : part.kind === "tool-started"
              ? { kind: part.kind, tool: part.tool, summary: part.summary }
              : { kind: part.kind, tool: part.tool, isError: part.isError };
        return yield* PubSub.publish(yield* hub(threadId), activity);
      }
    }
  });

  /**
   * Uninterruptible: once the lease is recorded, the exit watcher must be running, or an
   * interrupt (an archive cancelling the delivery) would orphan the process and its lease.
   */
  const start = Effect.fn("Supervisor.start")(function* (
    threadId: string,
    /** Whether a TUI joins it at once, where the user may type the first prompt. */
    forTui = false,
  ) {
    const thread = yield* readThread(sql, threadId).pipe(Effect.orDie);
    if (!isLive(thread)) {
      return yield* new DriverError({ operation: "start", detail: "the Thread is archived" });
    }
    const runnable = harnesses.runnable(thread.harness);
    if (runnable === undefined) {
      return yield* new DriverError({
        operation: "start",
        detail: `Regent has no headless driver for ${thread.harness}`,
      });
    }
    const { definition: harness, driver } = runnable;
    const generation = SecureRandom.uuidV4Unsafe();
    // A session with turns must be resumed: one the harness can no longer resume is lost (#14).
    const mustResume =
      thread.session_ref !== null &&
      (yield* sql`
        SELECT 1 FROM turns WHERE thread_id = ${threadId} AND session_ref = ${thread.session_ref}
        LIMIT 1
      `.pipe(Effect.orDie)).length > 0;
    // The launch's credential: its hooks and adapter prove with it that they belong to this
    // lease holder (amendment 4 of #1). Only its hash is recorded.
    const token = newToken();
    const role = threadLaunchSettings(options, thread);
    const roleInstructions = sessionHoldsRole(harness.roleInstructions)
      ? threadRoleBlock(options, thread)
      : undefined;
    const seed =
      forTui && sessionHoldsRole(harness.roleInstructions)
        ? yield* seedOpening(sql, options, threadId).pipe(Effect.orDie)
        : undefined;
    const env = launchEnv({
      threadId,
      socketPath: options.socketPath,
      token,
      headless: true,
      thread: threadEnv(role.env),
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
        label: qualifiedName(thread),
        cwd: thread.cwd,
        model: thread.model ?? undefined,
        ...(thread.effort === null ? {} : { effort: thread.effort }),
        permissionMode: thread.permission_mode,
        sessionRef: thread.session_ref ?? undefined,
        mustResume,
        env,
        launchArgs: role.args,
        hasParent: thread.parent !== null,
        ...(roleInstructions === undefined ? {} : { roleInstructions }),
        ...(seed === undefined ? {} : { seed: seed.text }),
      })
      .pipe(
        Scope.provide(scope),
        Effect.onError(() => Scope.close(scope, Exit.void)),
      );
    // The lease is recorded before any prompt. A refusal (archived meanwhile, or another
    // holder) stops the process again.
    const acquired = yield* Effect.result(
      send(
        threadId,
        reportOf(HeadlessStarted, `${generation}:started`, {
          generation,
          pid: spawned.pid,
          processStart: spawned.processStart,
          sessionRef: spawned.sessionRef,
          tokenHash: hashToken(token),
          ...(tipAt === undefined ? {} : { tipAt }),
          ...(roleInstructions === undefined ? {} : { sessionRole: roleInstructions }),
        }),
      ),
    );
    if (acquired._tag === "Failure") {
      yield* spawned.stop;
      yield* Scope.close(scope, Exit.void);
      return yield* new DriverError({
        operation: "start",
        detail: `the lease was refused: ${acquired.failure.message}`,
      });
    }
    const entry: Live = {
      chat: turnActivity(
        thread.harness,
        spawned.sessionRef,
        generation,
        harness.attach?.style === "shared",
      ),
      threadId,
      generation,
      process: spawned,
      scope,
      exitReported: yield* Deferred.make<void>(),
      sessionChanges: 0,
      compactions: 0,
      dialogs: 0,
      tracker: Tracker.initial({
        generation,
        source: harness.turnLedger === "hooks" ? Tracker.HOOK_TURNS : Tracker.DRIVER_TURNS,
        now: yield* Clock.currentTimeMillis,
      }),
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
      idleArmCount: 0,
      idleArmed: undefined,
      stopping: false,
      unansweredCause: undefined,
      shuttingDown: false,
      staleSettings: false,
      roleInstructions,
      tuiAttached: false,
      silence: undefined,
      silenceWatches: 0,
      tools: [],
      silenceLock: yield* Semaphore.make(1),
    };
    live.set(threadId, entry);

    // One event at a time, each handled (its reports committed) before the next is pulled.
    // Tests rely on this: the fake driver's `handled` resolves when the pump pulls past an event.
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
          yield* report(HeadlessExited, `${generation}:exited`, threadId, {
            generation,
            ...(exit.code === undefined ? {} : { code: exit.code }),
            detail: entry.shuttingDown
              ? `stopped because the daemon is stopping (${exit.detail})`
              : entry.stopping
                ? `stopped by Regent (${exit.detail})`
                : entry.unansweredCause !== undefined
                  ? `stopped by Regent after a prompt got no answer (${entry.unansweredCause})`
                  : exit.detail,
            // A process that exits by itself while the daemon stops is still part of the stop.
            ...(entry.shuttingDown
              ? { stoppedBy: "daemon" }
              : entry.stopping
                ? { stoppedBy: "regent" }
                : {}),
            ...(exit.resumeFailed === undefined
              ? {}
              : { resumeFailed: lostReport(exit.resumeFailed) }),
          });
          // No boundary is coming: an interrupt waiting for one finds the turn gone (#122).
          yield* entry.interrupter.turnEnded;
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
   * On daemon shutdown (`regent daemon stop`, or a signal), each process's running turn is
   * interrupted and recorded as cut off, for the next start to continue (#1, story 5;
   * amendment 13), and the process is stopped, so its lease is released before the database
   * closes. An interrupt the harness never acknowledges kills the process.
   */
  const shutDown = Effect.fn("Supervisor.shutDown")(function* (entry: Live) {
    entry.shuttingDown = true;
    yield* cancelIdle(entry);
    yield* report(HeadlessStopping, `${entry.generation}:stopping`, entry.threadId, {});
    // Within the daemon's stop grace: a harness slow to acknowledge is stopped anyway, and its
    // exit cuts the turn.
    if (entry.tracker.openTurnId !== undefined) {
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
        yield* report(HeadlessStopping, `stopping:${stopId}:${thread_id}`, thread_id, {});
      }
      yield* Effect.forEach([...live.values()], shutDown, {
        concurrency: "unbounded",
        discard: true,
      });
    }).pipe(Effect.timeoutOption(SHUTDOWN_TIMEOUT), Effect.asVoid),
  );

  /**
   * Hands the entry's process a prompt or steer, whose send records this process's generation.
   * After the send, a failure other than the harness's refusal leaves the prompt's fate unknown
   * (ADR-0017): the process is stopped, and its exit settles the delivery on the harness's
   * record. Under the Thread's lock.
   */
  const writeTo = Effect.fn("Supervisor.writeTo")(function* <A>(
    entry: Live,
    deliveryId: string,
    prompt: Prompt,
    write: (input: PromptInput) => Effect.Effect<A, DriverError | InputRefused>,
  ) {
    let sent = false;
    const handOver = (text: string) =>
      recordSend(engine, {
        threadId: entry.threadId,
        deliveryId,
        text,
        generation: entry.generation,
      }).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            sent = true;
          }),
        ),
      );
    return yield* write({ deliveryId, ...prompt, handOver }).pipe(
      Effect.tapError((error) =>
        !sent || error._tag === "InputRefused"
          ? Effect.void
          : Effect.gen(function* () {
              yield* Effect.logWarning(
                "A write after its send got no answer; stopping the process",
                {
                  threadId: entry.threadId,
                  deliveryId,
                  cause: error.message,
                },
              );
              entry.unansweredCause ??= error.message;
              yield* entry.process.stop;
              yield* Deferred.await(entry.exitReported);
            }),
      ),
    );
  });

  /**
   * Puts the role as it is now in the session's instructions, when it changed since the process
   * started and the driver takes it live (OpenCode, #848). Codex takes instructions only when a
   * thread starts or resumes, so an edit reaches it at its next launch, as documented. A failure
   * leaves the old role and the delivery goes ahead: the role is a standing instruction, not the
   * Message, and the next delivery tries again.
   */
  const refreshRole = Effect.fn("Supervisor.refreshRole")(function* (entry: Live) {
    const set = entry.process.setRoleInstructions;
    if (set === undefined) return;
    const thread = yield* readThread(sql, entry.threadId).pipe(Effect.orDie);
    if (thread === undefined) return;
    const block = threadRoleBlock(options, thread);
    if (block === entry.roleInstructions) return;
    const applied = yield* Effect.result(set(block));
    if (applied._tag === "Failure") {
      return yield* Effect.logWarning("Could not put the edited role in the session", {
        threadId: entry.threadId,
        cause: applied.failure.message,
      });
    }
    entry.roleInstructions = block;
  });

  /** Starts or reuses the Thread's process and hands it the prompt. Under the Thread's lock. */
  const deliverLocked = Effect.fn("Supervisor.deliverLocked")(function* (
    threadId: string,
    deliveryId: string,
    prompt: Prompt,
  ): Effect.fn.Return<
    { readonly disposition: "started" | "queued" | "handled"; readonly ref?: string },
    DriverError | InputRefused | SessionLost
  > {
    // An idle process launched with settings `regent set` has since changed starts again.
    const current = live.get(threadId);
    if (current?.staleSettings === true && isQuiet(current)) {
      yield* stopEntry(current);
    }
    const entry = live.get(threadId) ?? (yield* start(threadId));
    yield* refreshRole(entry);
    yield* track(entry, { type: "prompt-writing", deliveryId });
    const accepted = yield* writeTo(entry, deliveryId, prompt, entry.process.prompt).pipe(
      Effect.tapError(() => track(entry, { type: "prompt-failed", deliveryId })),
    );
    yield* track(entry, {
      type: "prompt-written",
      deliveryId,
      disposition: accepted.disposition,
      ref: accepted.ref,
      now: yield* Clock.currentTimeMillis,
    });
    return accepted;
  });

  /** Interrupts the running turn with `run`. `idle`: none was running, or it ended first. */
  const interruptTurn = Effect.fn("Supervisor.interruptTurn")(function* <
    R extends InterruptResult | "idle" | "stood-down",
  >(
    threadId: string,
    run: (interrupter: Interrupter) => Effect.Effect<R>,
  ): Effect.fn.Return<R | "idle"> {
    const entry = live.get(threadId);
    if (entry === undefined || !(yield* turnRunning(entry))) return "idle" as const;
    // A turn the hook opened first has no id here yet: it is the next one to start.
    const turnId = entry.tracker.openTurnId ?? Tracker.nextTurnId(entry.tracker);
    return yield* run(entry.interrupter).pipe(
      // The turn ended by itself before the harness took the interrupt.
      Effect.map((result) =>
        result === "interrupted" && Tracker.endedBeforeInterrupt(entry.tracker, turnId)
          ? ("idle" as const)
          : result,
      ),
    );
  });

  return {
    deliver: (
      threadId: string,
      deliveryId: string,
      prompt: Prompt,
    ): Effect.Effect<HandOff, DriverError | InputRefused | SessionLost> =>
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
      prompt: Prompt,
    ): Effect.Effect<HandOff, DriverError | InputRefused | SessionLost> =>
      lock.withLock(
        threadId,
        Effect.gen(function* () {
          const entry = live.get(threadId);
          if (entry === undefined || !(yield* turnRunning(entry))) {
            const prompted = yield* deliverLocked(threadId, deliveryId, prompt);
            return { disposition: prompted.disposition, late: true };
          }
          yield* refreshRole(entry);
          const accepted = yield* writeTo(entry, deliveryId, prompt, entry.process.steer);
          yield* track(entry, {
            type: "steer-returned",
            deliveryId,
            disposition: accepted.disposition,
            ref: accepted.ref,
            now: yield* Clock.currentTimeMillis,
          });
          return { disposition: accepted.disposition, late: accepted.disposition === "started" };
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
    ): Effect.Effect<InterruptResult | "idle"> =>
      interruptTurn(threadId, (interrupter) => interrupter.interrupt(options)),
    /** `Interrupter.interruptForAttach` on the Thread's running turn (#501). */
    interruptForAttach: (
      threadId: string,
      signal: Effect.Effect<AttachSignal>,
    ): Effect.Effect<InterruptResult | "idle" | "stood-down"> =>
      interruptTurn(threadId, (interrupter) => interrupter.interruptForAttach(signal)),
    /**
     * Arms the running turn's silence watch again: an attach called off before it stopped the turn
     * cancelled the one armed (#501).
     */
    rearmSilence: (threadId: string): Effect.Effect<void> =>
      Effect.suspend(() => {
        const entry = live.get(threadId);
        if (entry === undefined) return Effect.void;
        return entry.silenceLock.withPermits(1)(
          Effect.suspend(() =>
            entry.silence === undefined ? Effect.void : armSilenceWatch(entry, entry.silence),
          ),
        );
      }),
    /** The tool calls under way in the Thread's headless turn, oldest first. */
    runningTools: (threadId: string): ReadonlyArray<RunningTool> => [
      ...(live.get(threadId)?.tools ?? []),
    ],
    /**
     * Hands the user's answer to the process that asked. `false`: that process is gone, or no longer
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
        return entry.process.answerApproval(requestId, answer).pipe(
          // The turn waited for the user, not its harness: its silence starts now.
          Effect.tap((answered) => (answered ? answeredSilence(entry) : Effect.void)),
        );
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
          const entry = existing ?? (yield* start(threadId, true));
          const endpoint = entry.process.attachEndpoint;
          if (endpoint === undefined || entry.process.setTuiAttached === undefined) {
            if (existing === undefined) yield* stopEntry(entry);
            return yield* new DriverError({
              operation: "serve a TUI",
              detail: "its harness's process takes no second client",
            });
          }
          yield* cancelIdle(entry);
          entry.tuiAttached = true;
          yield* entry.process.setTuiAttached(true);
          return endpoint;
        }),
      ),
    /**
     * The TUI left the Thread's process (Codex, #60): what it never answered goes to the user through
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
    /** An idle timer is due (`armIdle`). Under the Thread's lock, as a delivery is. */
    idleCheck: (threadId: string, timer: IdleArmedPayload): Effect.Effect<void> =>
      lock.withLock(threadId, idleCheck(threadId, timer)),
    /** A silence watch is due (`armSilenceWatch`). Its result is the watch's next run, if any. */
    silenceCheck,
    /** Stops the Thread's process, if any, and waits until its exit is recorded. */
    stop: (threadId: string) =>
      lock.withLock(
        threadId,
        Effect.suspend(() => {
          const entry = live.get(threadId);
          return entry === undefined ? Effect.void : stopEntry(entry);
        }),
      ),
    /** Watch a Thread across process changes. Joining Chat never starts a process. */
    onChatActivity: (threadId: string, notify: () => void) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const group = chatListeners.get(threadId) ?? new Set<() => void>();
          group.add(notify);
          chatListeners.set(threadId, group);
          return group;
        }),
        (group) =>
          Effect.sync(() => {
            group.delete(notify);
            if (group.size === 0) chatListeners.delete(threadId);
          }),
      ),
    chatActivity: (threadId: string) => live.get(threadId)?.chat.snapshot(),
    /** Live tool and text activity for peek, from the moment of subscribing. */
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
