/**
 * Attach and Detach (tickets #9 for pi, #10 for Claude): handing a Thread from its Headless
 * process to the Harness's native TUI in Rex, and back when the TUI exits.
 *
 * Attach (#1, "Attach / Detach and the attached-run wrapper"):
 * 1. `thread.attach` refuses an archived Thread, focuses the block of one already Attached, and
 *    otherwise records the Attach, cancels the Thread's unsettled effects (amendment 2), and
 *    asks the Headless module to yield: interrupt a running turn at its next tool boundary, then
 *    stop the process and wait for its exit.
 * 2. `attach.handed-off` takes the `attached` Lease and opens the Layout. Until the TUI runs,
 *    the Lease holds no process; it keeps Headless from starting another.
 * 3. The attached-run wrapper in the Rex block reports `attach.wrapper-ready` (getting the TUI's
 *    command line back), starts the TUI as its child, and reports its pid (`attach.started`)
 *    and its exit (`attach.exited`). The Lease holds the TUI's pid.
 * 4. The Adapter inside the TUI subscribes to `adapter.deliveries` and so becomes the Thread's
 *    live Adapter. Then a turn the Attach cut off gets a Continuation, and waiting Messages go
 *    out through the Adapter.
 *
 * Detach, on the wrapper's exit report (or an Attach that never got its TUI running), decides by
 * the Turn ledger: a turn still open died mid-turn, so it is cut and resumed Headless with a
 * Continuation; otherwise the Thread is idle, and its waiting Messages are delivered Headless,
 * unless Ben stopped its last turn (amendment 11 of #1). pi reports Ben's stop itself. Claude
 * fires no hook for it, so its `SessionEnd` hook reads the transcript: a turn ending in Claude's
 * user-interrupt marker is closed there as Ben's stop, and one without it stays open for Detach
 * (`HeadlessModule` `decideHook`).
 *
 * A Claude Thread with no session yet (`regent new --attach`) is born in the TUI: Attach picks
 * its session id, and the TUI creates the session with `--session-id`.
 *
 * t3code has no TUI handoff (ADR-0003), so this module follows #1 and the shapes of t3code's
 * engine: each step is a command whose decider calls the Headless module's helpers and commits
 * their events in its own transaction, and each side effect is an outbox effect. The Continuation
 * text and its guards follow t3code's `RestartContinuation.ts:39-139` (prior-art comment on #1,
 * section 18).
 */
// @effect-diagnostics nodeBuiltinImport:off -- Writes the wrapper's private launch file with synchronous node:fs calls, as Daemon.ts writes its runtime record.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import type { AdapterHub } from "../adapters/AdapterHub.ts";
import { AgentCredentials, authenticateAgent } from "../adapters/agentIdentity.ts";
import { supersedeApprovals } from "../approvals/approvals.ts";
import * as Config from "../config/Config.ts";
import {
  command,
  CommandRejected,
  DaemonEngine,
  DaemonSocketPath,
  type Decision,
  effect,
  type ModuleFactory,
  type NewEvent,
  stream,
} from "../engine/Module.ts";
import type { HarnessRegistry } from "../harness/HarnessRegistry.ts";
import * as Decisions from "../headless/decisions.ts";
import { HEADLESS_YIELD_EFFECT } from "../headless/HeadlessModule.ts";
import { hashToken, newToken } from "../headless/launchToken.ts";
import { isSameProcess } from "../headless/processIdentity.ts";
import { REGENT_ROOT } from "../paths.ts";
import type { PermissionMode } from "../threads/vocabulary.ts";
import type { LayoutExecutor, LayoutRequest } from "./Layout.ts";

export const THREAD_ATTACH = "thread.attach";
export const ATTACH_WRAPPER_READY = "attach.wrapper-ready";
export const ATTACH_STARTED = "attach.started";
export const ATTACH_EXITED = "attach.exited";
export const ADAPTER_DELIVERIES = "adapter.deliveries";
/** The Headless process has exited for the Attach: the Headless module's yield reports it. */
const ATTACH_HANDED_OFF = Decisions.ATTACH_HANDED_OFF;
const ATTACH_ABORT = "attach.abort";
const ADAPTER_LIVE = "adapter.live";
const ADAPTER_GONE = "adapter.gone";

const ATTACH_OPEN_EFFECT = "attach.open";
const ATTACH_FOCUS_EFFECT = "attach.focus";

// Events, each with what the projector writes.
const ATTACH_REQUESTED = "attach.requested";
const ATTACH_OPENING = "attach.opening";
const ATTACH_READY = "attach.ready";
const ATTACH_RUNNING = "attach.running";
const ATTACH_ADAPTER = "attach.adapter";
const ATTACH_CONTINUED = "attach.continued";
const ATTACH_ENDED = "attach.ended";

/** How often the Daemon checks that each running Attach's TUI is still alive. */
const PID_WATCH_INTERVAL = Duration.seconds(2);

/** How long the Layout has to get the wrapper's TUI running before the Attach is given up. */
const OPEN_TIMEOUT = Duration.seconds(60);

/** The attached-run wrapper's entry point. */
const WRAPPER_PATH = NodePath.join(REGENT_ROOT, "src", "attach", "wrapperMain.ts");

/** What the wrapper reads from its launch file. Written 0600 and deleted on read. */
export const LaunchFile = Schema.Struct({
  socketPath: Schema.String,
  threadId: Schema.String,
  attachId: Schema.String,
  token: Schema.String,
});
export type LaunchFile = typeof LaunchFile.Type;
const encodeLaunchFile = Schema.encodeEffect(Schema.fromJsonString(LaunchFile));

export interface AttachResult {
  /**
   * `attaching`: the TUI opens once the Headless process has exited. `focused`: the Thread was
   * already Attached, and its block was focused. `attached`: it was already Attached in a block
   * regent does not know (its Layout's wrapper ran outside Rex), so nothing was focused.
   * `pending`: an earlier Attach is still opening.
   */
  readonly outcome: "attaching" | "focused" | "attached" | "pending";
  readonly thread: string;
  /** The Headless turn was running, so it stops at its next tool boundary first. */
  readonly midTurn: boolean;
  readonly rexSession: string;
}

/** What the wrapper runs, from `attach.wrapper-ready`. */
export interface WrapperLaunch {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
}

/** How a Detach went, for the wrapper's last words and the tests. */
export type DetachOutcome = "continued" | "idle" | "held";

const WrapperReport = {
  attachId: Schema.String,
  token: Schema.String,
};
const ReadyPayload = Schema.Struct({
  ...WrapperReport,
  pid: Schema.Number,
  processStart: Schema.String,
  /** The Rex block the wrapper runs in (`REX_BLOCK`), when it knows. */
  block: Schema.optionalKey(Schema.String),
});
const StartedPayload = Schema.Struct({
  ...WrapperReport,
  pid: Schema.Number,
  processStart: Schema.String,
});
const ExitedPayload = Schema.Struct({
  ...WrapperReport,
  code: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  signal: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
const AttachIdPayload = Schema.Struct({ attachId: Schema.String });
const HandedOffPayload = Schema.Struct({
  attachId: Schema.String,
  /** How the yield's interrupt went, when the Headless turn was running. */
  interrupted: Schema.optionalKey(Schema.String),
});
const AbortPayload = Schema.Struct({ attachId: Schema.String, reason: Schema.String });
const AdapterPayload = Schema.Struct({ attachId: Schema.String, connection: Schema.String });

/**
 * The `attached` Lease. Until the wrapper reports, it holds no process (pid 0): it only keeps
 * Headless from starting another.
 */
const attachedLease = (
  attachId: string,
  holder: {
    readonly pid: number;
    readonly processStart: string;
    readonly tokenHash: string | null;
  },
): NewEvent => ({
  type: Decisions.LEASE_ACQUIRED,
  payload: { holderKind: "attached", generation: attachId, ...holder },
});

const reject = (reason: string) => Effect.fail(new CommandRejected({ reason }));

export interface AttachModuleOptions {
  readonly configDir: string;
  /** The Harnesses it Attaches, with their Drivers. */
  readonly harnesses: HarnessRegistry;
  readonly layout: LayoutExecutor;
  readonly adapters: AdapterHub;
}

export const makeAttachModule: (options: AttachModuleOptions) => ModuleFactory = Effect.fn(
  "AttachModule.makeAttachModule",
)(function* (options) {
  const sql = yield* SqlClient.SqlClient;
  const engine = yield* DaemonEngine;
  const socketPath = yield* DaemonSocketPath;
  const decisions = Decisions.make(sql, options.configDir);
  const { readModel, threadById, attachment } = decisions;
  const launchDir = NodePath.join(NodePath.dirname(socketPath), "attach");

  /** The Project a Thread belongs to, from the config as it is now. */
  const projectOf = (thread: Decisions.ThreadRow) =>
    Config.load(options.configDir).projects.find((candidate) => candidate.name === thread.project);

  const describe = (row: Decisions.ThreadRow) => `${row.project}/${row.name}`;

  /** What the TUI launch needs from the Thread record. */
  const launchSettings = (threadId: string) =>
    sql<{
      readonly cwd: string;
      readonly model: string;
      readonly permission_mode: PermissionMode;
    }>`SELECT cwd, model, permission_mode FROM threads WHERE thread_id = ${threadId}`.pipe(
      Effect.map((rows) => rows[0]!),
    );

  const attachmentById = (threadId: string, attachId: string) =>
    attachment(threadId).pipe(Effect.map((row) => (row?.attach_id === attachId ? row : undefined)));

  /**
   * A wrapper report's Attach. Once a wrapper has taken the Attach (`attach.wrapper-ready`),
   * every later report must carry the token its launch file gave it.
   */
  const wrapperAttachment = Effect.fn("AttachModule.wrapperAttachment")(function* (
    threadId: string | undefined,
    report: { readonly attachId: string; readonly token: string },
    taken = true,
  ) {
    if (threadId === undefined) return yield* reject("A wrapper report needs a Thread.");
    const row = yield* attachmentById(threadId, report.attachId);
    if (row === undefined) {
      return yield* reject("This Attach is over: the Thread was Detached or Attached again.");
    }
    const lease = yield* readModel.lease(threadId);
    if (lease?.generation !== report.attachId) {
      return yield* reject("This Attach does not hold the Thread's Lease.");
    }
    if (taken && lease.token_hash !== hashToken(report.token)) {
      return yield* reject("The wrapper's token does not belong to this Attach.");
    }
    return { row, lease };
  });

  /**
   * Work that waits for the live Adapter of a running Attach: a Continuation for the turn the
   * Attach cut off, or else the Messages waiting in the Inbox.
   */
  const onceLive = Effect.fn("AttachModule.onceLive")(function* (
    commandId: string,
    row: Decisions.AttachmentRow,
  ) {
    if (row.cut_turn_id !== null && row.continued === 0) {
      const continued = yield* decisions.continuation(
        commandId,
        row.thread_id,
        row.cut_turn_id,
        "Ben attached to this session, so regent stopped your Headless turn at a tool boundary to hand it to his TUI.",
      );
      const marked: NewEvent = { type: ATTACH_CONTINUED, payload: {} };
      if (continued !== undefined) {
        return { events: [...continued.events, marked], effects: continued.effects };
      }
      const next = yield* decisions.deliverWaiting(commandId, row.thread_id, new Set(), {
        assume: "live",
      });
      return { events: [marked, ...next.events], effects: next.effects };
    }
    return yield* decisions.deliverWaiting(commandId, row.thread_id, new Set(), { assume: "live" });
  });

  /**
   * Detach: the TUI is gone (or never started). Releases the Lease and decides by the Turn
   * ledger (#1, "Attach / Detach"): a turn still open died mid-turn and resumes Headless with a
   * Continuation; otherwise the Thread is idle and its waiting Messages go out Headless, unless
   * Ben stopped its last turn.
   */
  const detach = Effect.fn("AttachModule.detach")(function* (
    commandId: string,
    row: Decisions.AttachmentRow,
    detail: string,
  ) {
    const threadId = row.thread_id;
    const events: Array<NewEvent> = [{ type: ATTACH_ENDED, payload: { detail } }];
    const lease = yield* readModel.lease(threadId);
    if (lease?.generation === row.attach_id) {
      events.push({
        type: Decisions.LEASE_RELEASED,
        payload: { generation: row.attach_id, detail },
      });
    }
    const requeued = yield* decisions.requeueAccepted(threadId);
    events.push(...requeued.events);
    const open = yield* readModel.openTurn(threadId);
    const continued =
      open !== undefined
        ? yield* decisions.continuation(
            commandId,
            threadId,
            open.turn_id,
            "The TUI Ben had open on this session closed while you were working, so regent resumed you Headless.",
          )
        : row.cut_turn_id !== null && row.continued === 0
          ? yield* decisions.continuation(
              commandId,
              threadId,
              row.cut_turn_id,
              row.status === "running"
                ? "regent stopped your turn to hand this session to Ben's TUI, which closed before your turn could continue in it, so regent resumed you Headless."
                : "regent stopped your turn to open this session in Ben's TUI, but the TUI never started, so regent resumed you Headless.",
            )
          : undefined;
    events.push(...(yield* decisions.cutOpenTurn(threadId, detail)));
    if (continued !== undefined) {
      return {
        events: [...events, ...continued.events],
        effects: continued.effects,
        result: { outcome: "continued" satisfies DetachOutcome },
      } satisfies Decision;
    }
    const held = yield* decisions.inboxHeld(threadId);
    const next = yield* decisions.deliverWaiting(commandId, threadId, requeued.requeued, {
      assume: "headless",
    });
    return {
      events: [...events, ...next.events],
      effects: next.effects,
      result: { outcome: (held ? "held" : "idle") satisfies DetachOutcome },
    } satisfies Decision;
  });

  /** Waits until the wrapper reports the TUI running, or the timeout passes. */
  const awaitRunning = Effect.fn("AttachModule.awaitRunning")(function* (
    threadId: string,
    attachId: string,
  ) {
    const committed = yield* engine.subscribe;
    const current = yield* attachmentById(threadId, attachId);
    if (current === undefined || current.status === "running") return true;
    return yield* committed.pipe(
      Stream.filter(
        (event) =>
          event.threadId === threadId &&
          (event.type === ATTACH_RUNNING || event.type === ATTACH_ENDED),
      ),
      Stream.runHead,
      Effect.timeoutOption(OPEN_TIMEOUT),
      Effect.map((seen) => seen._tag === "Some" && seen.value._tag === "Some"),
    );
  }, Effect.scoped);

  /**
   * Watches the pids of running Attaches. Closing a Rex block hangs up its processes and then
   * kills them, wrapper included, so the wrapper's exit report can be lost; a TUI seen gone on
   * two polls in a row Detaches its Thread (#1: "the wrapper's exit report, or a dead pid").
   * Two polls leave the wrapper's own report, which carries the exit code, time to arrive first.
   */
  const watchPids = Effect.gen(function* () {
    const missing = new Set<string>();
    while (true) {
      yield* Effect.sleep(PID_WATCH_INTERVAL);
      const rows = yield* sql<{
        readonly thread_id: string;
        readonly attach_id: string;
        readonly pid: number;
        readonly process_start: string;
      }>`
        SELECT a.thread_id, a.attach_id, l.pid, l.process_start FROM attachments a
        JOIN leases l ON l.thread_id = a.thread_id AND l.generation = a.attach_id
        WHERE a.status = 'running'
      `.pipe(Effect.orElseSucceed(() => []));
      for (const row of rows) {
        if (isSameProcess(row.pid, row.process_start)) {
          missing.delete(row.attach_id);
          continue;
        }
        if (!missing.has(row.attach_id)) {
          missing.add(row.attach_id);
          continue;
        }
        missing.delete(row.attach_id);
        yield* engine
          .dispatch({
            commandId: `watch:${row.attach_id}`,
            type: ATTACH_ABORT,
            threadId: row.thread_id,
            payload: {
              attachId: row.attach_id,
              reason: `the TUI (pid ${row.pid}) is gone, and its wrapper reported no exit`,
            },
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("A gone TUI's Detach was not recorded", {
                threadId: row.thread_id,
                cause: String(cause),
              }),
            ),
          );
      }
    }
  });
  yield* Effect.forkScoped(watchPids);

  return {
    name: "attach",
    commands: {
      [THREAD_ATTACH]: command(Schema.Struct({}), ({ commandId, threadId }, { now }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return yield* reject("Attach needs a Thread.");
          const thread = yield* threadById(threadId);
          if (thread === undefined) return yield* reject(`No Thread has id ${threadId}.`);
          if (thread.archived_at !== null) {
            return yield* reject(`Thread ${describe(thread)} is archived and cannot be Attached.`);
          }
          const project = projectOf(thread);
          const rexSession = project?.rexSession ?? thread.project;
          const current = yield* attachment(threadId);
          if (current !== undefined) {
            const focusable = current.status === "running" && current.block !== null;
            return {
              effects: focusable
                ? [
                    {
                      id: `effect:focus:${commandId}`,
                      type: ATTACH_FOCUS_EFFECT,
                      payload: { block: current.block },
                    },
                  ]
                : [],
              result: {
                outcome: focusable
                  ? "focused"
                  : current.status === "running"
                    ? "attached"
                    : "pending",
                thread: describe(thread),
                midTurn: false,
                rexSession,
              } satisfies AttachResult,
            } satisfies Decision;
          }
          if (options.harnesses.driver(thread.harness)?.attachCommand === undefined) {
            return yield* reject(`regent cannot Attach ${thread.harness} Threads yet.`);
          }
          if (project === undefined) {
            return yield* reject(
              `Project "${thread.project}" is not declared, or its file is invalid, so regent does not know its Rex session. Check ${options.configDir}/projects/${thread.project}.toml.`,
            );
          }
          // A Thread with no session yet is born in the TUI, under an id regent picks, when the
          // Harness can (#10, `regent new --attach`).
          let born: NewEvent | undefined;
          if (thread.session_ref === null) {
            if (options.harnesses.driver(thread.harness)?.attachCreatesSession !== true) {
              return yield* reject(
                `${describe(thread)} has no Harness session yet. Send it a first Message, then Attach.`,
              );
            }
            born = {
              type: Decisions.SESSION_CHANGED,
              payload: { sessionRef: SecureRandom.uuidV4Unsafe(), previous: null },
            };
          }
          const lease = yield* readModel.lease(threadId);
          if (lease !== undefined && lease.holder_kind !== "headless") {
            return yield* reject(
              `${describe(thread)}'s Lease is held by a ${lease.holder_kind} process (pid ${lease.pid}), so it cannot be Attached now.`,
            );
          }
          const open = yield* readModel.openTurn(threadId);
          const midTurn = open !== undefined && lease !== undefined;
          const attachId = SecureRandom.uuidV4Unsafe();
          // Deliveries whose effects this cancels go back to the Inbox, for the TUI's Adapter.
          const scheduled = (yield* readModel.unfinishedDeliveries(threadId)).filter(
            (delivery) => delivery.status === "scheduled",
          );
          const requeue = (yield* decisions.requeue(
            scheduled.map((delivery) => delivery.delivery_id),
          )).events;
          // The TUI asks Ben natively, so pending Approvals are superseded (#12). A call blocked
          // on one never reaches a tool boundary, so the yield interrupts at once instead.
          const superseded = yield* supersedeApprovals(sql, threadId);
          return {
            events: [
              ...(born === undefined ? [] : [born]),
              ...superseded,
              {
                type: ATTACH_REQUESTED,
                payload: { attachId, cutTurnId: null, at: now },
              },
              ...requeue,
            ],
            effects: [
              {
                id: `effect:yield:${commandId}`,
                type: HEADLESS_YIELD_EFFECT,
                payload: { attachId, atToolBoundary: superseded.length === 0 },
              },
            ],
            cancelUnsettledEffects: { reason: "The Thread is being Attached." },
            result: {
              outcome: "attaching",
              thread: describe(thread),
              midTurn,
              rexSession,
            } satisfies AttachResult,
          } satisfies Decision;
        }),
      ),
      [ATTACH_HANDED_OFF]: command(HandedOffPayload, ({ commandId, threadId, payload }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          const row = yield* attachmentById(threadId, payload.attachId);
          if (row?.status !== "handoff") return {};
          const lease = yield* readModel.lease(threadId);
          if (lease !== undefined) {
            // The Headless process did not exit, so the TUI must not open on its session.
            return yield* detach(
              commandId,
              row,
              `the Headless process (pid ${lease.pid}) did not exit, so the TUI was not opened`,
            );
          }
          // A turn was cut off only if the yield stopped one, and it ended interrupted. The yield
          // checks for a running turn itself, so one a delivery started after the Attach was
          // decided is stopped at a tool boundary too.
          const stopped = payload.interrupted !== undefined && payload.interrupted !== "idle";
          const latest = (yield* readModel.recentTurns(threadId, 1))[0];
          const cut = stopped && latest?.status === "interrupted" ? latest : undefined;
          return {
            events: [
              attachedLease(payload.attachId, { pid: 0, processStart: "", tokenHash: null }),
              { type: ATTACH_OPENING, payload: { cutTurnId: cut?.turn_id ?? null } },
            ],
            effects: [
              {
                id: `effect:open:${payload.attachId}`,
                type: ATTACH_OPEN_EFFECT,
                payload: { attachId: payload.attachId },
              },
            ],
          } satisfies Decision;
        }),
      ),
      [ATTACH_WRAPPER_READY]: command(ReadyPayload, ({ threadId, payload }) =>
        Effect.gen(function* () {
          const { row, lease } = yield* wrapperAttachment(threadId, payload, false);
          if (row.status !== "opening" || lease.token_hash !== null) {
            return yield* reject("Another wrapper already took this Attach.");
          }
          const thread = (yield* threadById(row.thread_id))!;
          const settings = yield* launchSettings(row.thread_id);
          const driver = options.harnesses.driver(thread.harness);
          // A session that never ran a turn (a Thread born by this Attach, or one `/clear` left
          // unused) holds no conversation to resume, so the TUI creates it.
          const newSession =
            driver?.attachCreatesSession === true &&
            (yield* sql`
              SELECT 1 FROM turns
              WHERE thread_id = ${row.thread_id} AND session_ref = ${thread.session_ref}
              LIMIT 1
            `).length === 0;
          const launch = driver?.attachCommand?.({
            cwd: settings.cwd,
            model: settings.model,
            permissionMode: settings.permission_mode,
            sessionRef: thread.session_ref!,
            ...(newSession ? { newSession } : {}),
          });
          if (launch === undefined) return yield* reject(`regent cannot Attach ${thread.harness}.`);
          return {
            events: [
              attachedLease(row.attach_id, {
                pid: payload.pid,
                processStart: payload.processStart,
                tokenHash: hashToken(payload.token),
              }),
              { type: ATTACH_READY, payload: { block: payload.block ?? null } },
            ],
            result: {
              command: launch.command,
              args: launch.args,
              cwd: settings.cwd,
            } satisfies WrapperLaunch,
          } satisfies Decision;
        }),
      ),
      [ATTACH_STARTED]: command(StartedPayload, ({ commandId, threadId, payload }) =>
        Effect.gen(function* () {
          const { row, lease } = yield* wrapperAttachment(threadId, payload);
          if (row.status === "running") return {};
          const events: Array<NewEvent> = [
            attachedLease(row.attach_id, {
              pid: payload.pid,
              processStart: payload.processStart,
              tokenHash: lease.token_hash,
            }),
            { type: ATTACH_RUNNING, payload: { pid: payload.pid } },
          ];
          // The Adapter can register before the start is recorded.
          if (row.adapter === null) return { events };
          const live = yield* onceLive(commandId, row);
          return { events: [...events, ...live.events], effects: live.effects };
        }),
      ),
      [ATTACH_EXITED]: command(ExitedPayload, ({ commandId, threadId, payload }) =>
        Effect.gen(function* () {
          const { row } = yield* wrapperAttachment(threadId, payload);
          const how =
            payload.signal != null
              ? `was killed by ${payload.signal}`
              : `exited with code ${payload.code ?? "unknown"}`;
          return yield* detach(commandId, row, `the TUI ${how}`);
        }),
      ),
      [ATTACH_ABORT]: command(AbortPayload, ({ commandId, threadId, payload }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          const row = yield* attachmentById(threadId, payload.attachId);
          if (row === undefined) return {};
          return yield* detach(commandId, row, payload.reason);
        }),
      ),
      [ADAPTER_LIVE]: command(AdapterPayload, ({ commandId, threadId, payload }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          const row = yield* attachmentById(threadId, payload.attachId);
          if (row === undefined) return {};
          const events: Array<NewEvent> = [
            { type: ATTACH_ADAPTER, payload: { connection: payload.connection } },
          ];
          if (row.status !== "running" || row.adapter !== null) return { events };
          const live = yield* onceLive(commandId, row);
          return { events: [...events, ...live.events], effects: live.effects };
        }),
      ),
      [ADAPTER_GONE]: command(AdapterPayload, ({ threadId, payload }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          const row = yield* attachmentById(threadId, payload.attachId);
          if (row?.adapter !== payload.connection) return {};
          return { events: [{ type: ATTACH_ADAPTER, payload: { connection: null } }] };
        }),
      ),
    },
    projectors: {
      [ATTACH_REQUESTED]: (event) => {
        const p = event.payload as { attachId: string; cutTurnId: string | null };
        return sql`
          INSERT INTO attachments (thread_id, attach_id, status, cut_turn_id, created_at)
          VALUES (${event.threadId!}, ${p.attachId}, 'handoff', ${p.cutTurnId}, ${event.occurredAt})
        `.pipe(Effect.asVoid);
      },
      [ATTACH_OPENING]: (event) => {
        const p = event.payload as { cutTurnId: string | null };
        return sql`
          UPDATE attachments SET status = 'opening', cut_turn_id = ${p.cutTurnId}
          WHERE thread_id = ${event.threadId!}
        `.pipe(Effect.asVoid);
      },
      [ATTACH_READY]: (event) => {
        const p = event.payload as { block: string | null };
        return sql`
          UPDATE attachments SET block = ${p.block} WHERE thread_id = ${event.threadId!}
        `.pipe(Effect.asVoid);
      },
      [ATTACH_RUNNING]: (event) =>
        sql`UPDATE attachments SET status = 'running' WHERE thread_id = ${event.threadId!}`.pipe(
          Effect.asVoid,
        ),
      [ATTACH_ADAPTER]: (event) => {
        const p = event.payload as { connection: string | null };
        return sql`
          UPDATE attachments SET adapter = ${p.connection} WHERE thread_id = ${event.threadId!}
        `.pipe(Effect.asVoid);
      },
      [ATTACH_CONTINUED]: (event) =>
        sql`UPDATE attachments SET continued = 1 WHERE thread_id = ${event.threadId!}`.pipe(
          Effect.asVoid,
        ),
      [ATTACH_ENDED]: (event) =>
        sql`DELETE FROM attachments WHERE thread_id = ${event.threadId!}`.pipe(Effect.asVoid),
    },
    effects: {
      // Replay-safe: it opens the Layout only while no wrapper has taken the Attach.
      [ATTACH_OPEN_EFFECT]: effect(AttachIdPayload, {
        processBound: false,
        execute: Effect.fn("AttachModule.executeOpen")(function* ({ threadId, payload }) {
          if (threadId === undefined) return;
          const row = yield* attachmentById(threadId, payload.attachId);
          if (row?.status !== "opening") return;
          if ((yield* readModel.lease(threadId))?.token_hash != null) return;
          const thread = (yield* threadById(threadId))!;
          const project = projectOf(thread);
          if (project === undefined) {
            return {
              type: ATTACH_ABORT,
              threadId,
              payload: {
                attachId: payload.attachId,
                reason: `Project "${thread.project}" is no longer declared, so no Layout could open the TUI`,
              },
            };
          }
          const launchFile = NodePath.join(launchDir, `${payload.attachId}.json`);
          const launch = yield* encodeLaunchFile({
            socketPath,
            threadId,
            attachId: payload.attachId,
            token: newToken(),
          }).pipe(Effect.orDie);
          yield* Effect.sync(() => {
            NodeFS.mkdirSync(launchDir, { recursive: true, mode: 0o700 });
            NodeFS.writeFileSync(launchFile, launch, { mode: 0o600 });
          });
          const request: LayoutRequest = {
            version: 1,
            thread: { id: threadId, name: thread.name },
            project: { name: project.name, root: project.root, rexSession: project.rexSession },
            harness: thread.harness,
            argv: [process.execPath, WRAPPER_PATH, launchFile],
            cwd: (yield* launchSettings(threadId)).cwd,
          };
          yield* options.layout.open(request, project.layout);
          if (yield* awaitRunning(threadId, payload.attachId)) return;
          return {
            type: ATTACH_ABORT,
            threadId,
            payload: {
              attachId: payload.attachId,
              reason: `the Layout did not start the TUI within ${Duration.format(OPEN_TIMEOUT)}`,
            },
          };
        }),
      }),
      [ATTACH_FOCUS_EFFECT]: effect(Schema.Struct({ block: Schema.String }), {
        processBound: false,
        execute: ({ payload }) => options.layout.focus(payload.block),
      }),
    },
    streams: {
      // The Adapter of an Attached Thread's TUI registers here, and gets its deliveries.
      [ADAPTER_DELIVERIES]: stream(Schema.Struct({ from: AgentCredentials }), ({ from }) =>
        Effect.gen(function* () {
          const thread = yield* authenticateAgent(sql, from);
          const row = yield* attachment(thread.thread_id);
          if (row === undefined) {
            return yield* reject(
              `${thread.project}/${thread.name} is not Attached, so its Adapter gets no deliveries.`,
            );
          }
          const frames = yield* options.adapters.register(thread.thread_id);
          const connection = SecureRandom.uuidV4Unsafe();
          const report = (type: string) =>
            engine
              .dispatch({
                commandId: `${type}:${connection}`,
                type,
                threadId: thread.thread_id,
                payload: { attachId: row.attach_id, connection },
              })
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("An Adapter registration was not recorded", {
                    threadId: thread.thread_id,
                    cause: String(cause),
                  }),
                ),
              );
          yield* Effect.addFinalizer(() => report(ADAPTER_GONE));
          yield* report(ADAPTER_LIVE);
          return frames;
        }),
      ),
    },
    // An Attach a Daemon crash interrupted: a TUI still running stays Attached, and its wrapper
    // reconnects to report its exit. Anything else Detaches. Restart handling at large is #13's.
    recover: Effect.gen(function* () {
      const rows = yield* sql<
        Decisions.AttachmentRow & { readonly pid: number | null; readonly process_start: string }
      >`
        SELECT a.*, l.pid, l.process_start FROM attachments a
        LEFT JOIN leases l ON l.thread_id = a.thread_id AND l.generation = a.attach_id
      `;
      const bootId = SecureRandom.uuidV4Unsafe();
      for (const row of rows) {
        const alive =
          row.status === "running" && row.pid !== null && isSameProcess(row.pid, row.process_start);
        if (alive) {
          if (row.adapter !== null) {
            yield* engine.dispatch({
              commandId: `recover-adapter:${bootId}:${row.thread_id}`,
              type: ADAPTER_GONE,
              threadId: row.thread_id,
              payload: { attachId: row.attach_id, connection: row.adapter },
            });
          }
          continue;
        }
        yield* engine.dispatch({
          commandId: `recover-attach:${bootId}:${row.thread_id}`,
          type: ATTACH_ABORT,
          threadId: row.thread_id,
          payload: {
            attachId: row.attach_id,
            reason:
              row.status === "running"
                ? "the TUI exited while the Daemon was down"
                : "the Daemon stopped before the TUI started",
          },
        });
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("Attach recovery failed", { cause: String(cause) }),
      ),
    ),
  };
});
