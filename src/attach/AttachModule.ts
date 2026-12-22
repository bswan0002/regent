/**
 * Attach and detach (tickets #9 for pi, #10 for Claude, #60 for Codex): handing a Thread from its headless
 * process to the harness's native TUI in Rex, and back when the TUI exits.
 *
 * Attach (#1, "attach / detach and the attached-run wrapper"):
 * 1. `thread.attach` refuses an agent's attach of a Thread that is not its descendant, or while the
 *    agent is not attached itself (#160), and any attach of an archived Thread. It focuses the block
 *    of one already attached, and
 *    otherwise records the attach, cancels the Thread's pending effects (amendment 2), and
 *    asks the headless module to yield: interrupt a running turn at its next tool boundary, then
 *    stop the process and wait for its exit. A Thread whose TUI cannot make its session, and
 *    whose headless start is pending, is attached once that start has made one
 *    (`attach.start-settled`, #363). An attach of a Thread whose workspace is still being made
 *    waits, with no pane, until the workspace is made, and ends if it cannot be (#581).
 * 2. The layout runs at once, beside the yield (#501), and starts `regent attach --here` in a Rex
 *    block (ADR-0013). The wrapper there claims the attach and shows what the handoff waits for:
 *    Ctrl-C hurries the yield (`attach.hurry`), and closing the pane calls the attach off
 *    (`attach.cancel`), which stands the yield down if it has not stopped the turn yet. An attach
 *    `--here` asked for opens no layout: its caller waits on `attach.claimable` and runs the TUI
 *    itself.
 * 3. `attach.handed-off` takes the `attached` lease. Until the TUI runs, the lease holds no
 *    process; it keeps headless from starting another.
 * 4. The attached-run wrapper (`regent attach --here`, `wrapper.ts`) claims the attach, reports
 *    `attach.wrapper-ready` (getting the TUI's command line back), starts the TUI as its child,
 *    and reports its pid (`attach.started`) and its exit (`attach.exited`). The lease holds the
 *    TUI's pid.
 * 5. The adapter inside the TUI subscribes to `adapter.deliveries` and so becomes the Thread's
 *    live adapter. Then a turn the attach cut off gets a continuation, and waiting Messages go
 *    out through the adapter.
 *
 * Detach (`detach.ts`), on the wrapper's exit report (or an attach that never got its TUI
 * running), decides by the Turn ledger: a turn still open died mid-turn, so it is cut and
 * resumed headless with a continuation; otherwise the Thread is idle, and its waiting Messages
 * are delivered headless, unless the user stopped its last turn (amendment 11 of #1). pi reports the user's stop itself. Claude
 * fires no hook for it, so its `SessionEnd` hook reads the transcript: a turn ending in Claude's
 * user-interrupt marker is closed there as the user's stop, and one without it stays open for detach
 * (`../claude/turns.ts`). After a daemon crash, the headless module's recovery command
 * keeps an attach whose TUI still runs and detaches the rest (#13).
 *
 * A Claude or pi Thread with no session yet (`regent create --attach`, or a `pre-start` hook's
 * attach) is born in the TUI: Attach names its session (`HarnessAttach.newSessionRef`), and the
 * TUI creates it: Claude with `--session-id`, pi with `--session` on a file not yet written.
 *
 * A Codex attach is shared (#60, ADR-0012): the TUI is a second client of the Thread's running
 * app-server, so nothing above about the handoff applies. `thread.attach` records the attach
 * and asks the headless module to serve it (`headless.serve`: start the process if none runs,
 * which makes the session if there is none yet), and `attach.served` opens the layout on the
 * process's endpoint. The headless process keeps the lease, its turns, and the Thread's
 * deliveries throughout, so the attach's row holds the wrapper's token and the TUI's pid. While
 * attached, the driver leaves approvals and dialogs to the user in the TUI. Detach is the TUI exiting: the process runs on, and what the
 * TUI never answered goes back to regent (`headless.tui-left`).
 *
 * t3code has no TUI handoff (ADR-0003), so this module follows #1 and the shapes of t3code's
 * engine: each step is a command whose decider calls the headless module's helpers and commits
 * their events in its own transaction, and each side effect is an outbox effect. The continuation
 * text and its guards follow t3code's `RestartContinuation.ts:39-139` (prior-art comment on #1,
 * section 18).
 */
// @effect-diagnostics nodeBuiltinImport:off -- Names this checkout's CLI script for the layout's command.
import * as NodePath from "node:path";
import * as Clock from "effect/Clock";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import type { AdapterHub } from "../adapters/AdapterHub.ts";
import { authenticateAgent } from "../adapters/agentIdentity.ts";
import { supersedeApprovals } from "../approvals/approvals.ts";
import { openAttention, resolveAttention } from "../attention/attention.ts";
import { readMessagesFrom } from "../attention/AttentionModule.ts";
import * as Config from "../config/Config.ts";
import {
  command,
  CommandRejected,
  DaemonEngine,
  DaemonRoot,
  DaemonSocketPath,
  type Decision,
  effect,
  HookPrincipal,
  hookSenderOf,
  again,
  type ModuleFactory,
  type NewEffect,
  type NewEvent,
  projector,
  query,
  reaction,
  stream,
  stage,
} from "../engine/Module.ts";
import { eventDefinition, isEvent, newEvent } from "../engine/Event.ts";
import type { HarnessAttach } from "../harness/HarnessDefinition.ts";
import type { HarnessRegistry } from "../harness/HarnessRegistry.ts";
import * as Continuations from "../headless/continuations.ts";
import * as Decisions from "../headless/decisions.ts";
import * as Transitions from "../headless/deliveryTransitions.ts";
import * as Inbox from "../headless/inbox.ts";
import { commandOperation, NoResult } from "../engine/Operation.ts";
import {
  AttachClosing,
  AttachEnded,
  attachEnded,
  AttachWatchFailed,
  encodePrincipal,
} from "./events.ts";
import {
  ADAPTER_DELIVERIES,
  AdapterDeliveries,
  ATTACH_CANCEL,
  AttachCancel,
  ATTACH_CLAIMABLE,
  AttachClaimable,
  ATTACH_OPENED,
  AttachOpened,
  ATTACH_DRY_RUN,
  ATTACH_LAUNCH_ENV,
  AttachLaunchEnv,
  AttachDryRun,
  ATTACH_EXITED,
  ATTACH_HURRY,
  AttachHurry,
  ATTACH_INSTRUCTIONS,
  AttachInstructions,
  ATTACH_STARTED,
  ATTACH_WRAPPER_READY,
  AttachExited,
  AttachStarted,
  AttachWrapperReady,
  DetachResult,
  THREAD_ATTACH,
  THREAD_DETACH,
  ThreadAttach,
  ThreadDetach,
  type AttachAsk,
  type AttachResult,
  type ChosenLayout,
  type DetachRequestResult,
  RequestedBy,
  type WrapperLaunch,
} from "./operations.ts";
import { HEADLESS_YIELD_EFFECT, HEADLESS_YIELD_SIGNAL_EFFECT } from "../headless/HeadlessModule.ts";
import type { AttachSignal } from "../headless/Interrupter.ts";
import { hashToken } from "../headless/launchToken.ts";
import { WorkspaceFailed, WorkspaceReady } from "../workspaces/workspaces.ts";
import { releaseRequests } from "../requests/requests.ts";
import { resolveLaunchCommand } from "../harness/executable.ts";
import { threadEnv } from "../headless/launchEnv.ts";
import { threadLaunchSettings } from "../roles/Roles.ts";
import { withAttachEffort } from "../harness/effort.ts";
import { pidExists, verifyProcess } from "../headless/processIdentity.ts";
import { entryFile } from "../regentFiles.ts";
import { PINNED_BUILD } from "../protocol.ts";
import { agentBlock } from "./agentAttach.ts";
import { makeBlockWatch, type Observed } from "./blockWatch.ts";
import * as Phase from "./phase.ts";
import { isArchived, type ThreadRow } from "../threads/row.ts";
import { qualifiedName } from "../threads/vocabulary.ts";
import { AttachAdapter, detach } from "./detach.ts";
import {
  decodeLayout,
  type LayoutExecutor,
  type LayoutFailed,
  type LayoutRequest,
  namedLayout,
  type NamedLayouts,
  NO_PROJECT_REX_SESSION,
  type OpenLayout,
  projectFor,
  requestProject,
  unknownLayout,
} from "./Layout.ts";

/** The headless process has exited for the attach: the headless module's yield reports it. */
const ATTACH_HANDED_OFF = Decisions.ATTACH_HANDED_OFF;
const ATTACH_ABORT = Decisions.ATTACH_ABORT;
const ADAPTER_LIVE = "adapter.live";
const ADAPTER_GONE = "adapter.gone";

const ATTACH_OPEN_EFFECT = "attach.open";
/**
 * Queued behind the pending headless start's delivery: the Outbox runs a Thread's in order. Also
 * queued once a workspace an attach waits for settles (#581).
 */
const ATTACH_AFTER_START_EFFECT = "attach.after-start";
const ATTACH_START_SETTLED = "attach.start-settled";
const ATTACH_FOCUS_EFFECT = "attach.focus";
const ATTACH_SHOW_EFFECT = "attach.show";
/** Gives up an attach that no wrapper has claimed `OPEN_TIMEOUT` after it began to open. */
const ATTACH_OPEN_TIMEOUT_EFFECT = "attach.open-timeout";
/** Watches a claimed attach's pid, every `PID_WATCH_INTERVAL`, until the attach ends. */
const ATTACH_WATCH_EFFECT = "attach.watch";
/** At daemon start, watches every claimed attach, including one an older build left unwatched. */
const ATTACH_WATCH_ALL = "attach.watch-all";
/**
 * Why an effect that carries an attach to its end outlives an archive: a failed workspace's archive
 * cannot wait for a TUI to close, so it asks a descendant's to close as it archives (#651).
 */
const ENDS_CLOSED_ATTACH =
  "A failed workspace's archive asks a descendant's TUI to close, and this carries the attach to its end (#651).";
/** The watch found a running attach's Rex block closed while its TUI runs on (#493). */
const ATTACH_BLOCK_CLOSED = "attach.block-closed";
const ATTACH_WATCH_REX_FAILED = "attach.watch-rex-failed";
/** The open effect's report that the layout succeeded, which records `AttachLayoutOpened`. */
const ATTACH_LAYOUT_RAN = "attach.layout-ran";

const AttachRequested = eventDefinition("attach.requested", {
  payload: Schema.Struct({
    attachId: Schema.String,
    cutTurnId: Schema.Null,
    at: Schema.Number,
    /** A shared attach has no headless process to stop: it opens once the process serves. */
    shared: Schema.optionalKey(Schema.Literal(true)),
    /** The Thread's headless start is pending: the attach hands off once it has a session. */
    awaitingSession: Schema.optionalKey(Schema.Literal(true)),
    requestedBy: RequestedBy,
    origin: Schema.NullOr(Schema.String),
    focus: Schema.Boolean,
    here: Schema.Boolean,
    hook: Schema.optionalKey(HookPrincipal),
    /** The named layout the attach asked for (`--layout`, #782), over the Thread's own. */
    layout: Schema.optionalKey(Schema.String),
    /**
     * A layout command opens the pane of this focused attach, so regent switches the Rex apps to
     * the TUI once it starts (#783): a command's `--focus` moves only the Rex server's focus.
     */
    showInApps: Schema.optionalKey(Schema.Literal(true)),
  }),
});
/** The headless start an attach waited for made the session: the handoff begins. */
const AttachHandingOff = eventDefinition("attach.handing-off", { payload: Schema.Struct({}) });
const AttachOpening = eventDefinition("attach.opening", {
  payload: Schema.Struct({ cutTurnId: Schema.NullOr(Schema.String) }),
});
const AttachReady = eventDefinition("attach.ready", {
  payload: Schema.Struct({
    block: Schema.NullOr(Schema.String),
    /** The root the daemon launches the TUI from (#590). Events from before it lack one. */
    root: Schema.optionalKey(Schema.String),
    pid: Schema.optionalKey(Schema.Number),
    processStart: Schema.optionalKey(Schema.String),
    tokenHash: Schema.optionalKey(Schema.String),
  }),
});
/** The wrapper started the TUI: the attach's mode change that hooks follow. */
export const AttachRunning = eventDefinition("attach.running", {
  payload: Schema.Struct({ pid: Schema.Number, processStart: Schema.String }),
});
const AttachContinued = eventDefinition("attach.continued", { payload: Schema.Struct({}) });
/** `regent attach --here` claimed an attach a layout was to open, so no layout opens it. */
const AttachHere = eventDefinition("attach.here", { payload: Schema.Struct({}) });
/** A shared attach's headless process serves the TUI at an endpoint. */
const AttachServing = eventDefinition("attach.serving", {
  payload: Schema.Struct({ endpoint: Schema.String }),
});
/** The layout failed while the headless process was still being stopped (#501). */
const AttachLayoutFailed = eventDefinition("attach.layout-failed", {
  payload: Schema.Struct({ reason: Schema.String }),
});
/** The layout ran to its end: its pane is open, for `attach.opened` (#534). */
const AttachLayoutOpened = eventDefinition("attach.layout-opened", { payload: Schema.Struct({}) });
/** How often the daemon checks that each running attach's TUI is still alive. */
const PID_WATCH_INTERVAL = Duration.seconds(2);

/** How long the layout has to get a wrapper to claim the attach before it is given up. */
const OPEN_TIMEOUT = Duration.seconds(60);

/** This regent's CLI, which a layout's command runs. */
const REGENT_BIN = entryFile("cli");

const AttachIdPayload = Schema.Struct({ attachId: Schema.String });
/** `missed`: the last run found the TUI gone. */
const WatchPayload = Schema.Struct({
  attachId: Schema.String,
  missed: Schema.Boolean,
  /** Rex already failed to say whether the block is open, and that was recorded (#755). */
  rexFailed: Schema.optionalKey(Schema.Boolean),
});
/** The command that closes an attach whose block Rex closed, from either watch. */
const blockClosed = (threadId: string, attachId: string) => ({
  type: ATTACH_BLOCK_CLOSED,
  threadId,
  payload: { attachId },
});
const AttachWatchAll = commandOperation(ATTACH_WATCH_ALL, {
  payload: Schema.Struct({}),
  result: NoResult,
});
const AttachBlockClosed = commandOperation(ATTACH_BLOCK_CLOSED, {
  payload: AttachIdPayload,
  result: NoResult,
});
const AttachWatchRexFailed = commandOperation(ATTACH_WATCH_REX_FAILED, {
  payload: Schema.Struct({ attachId: Schema.String, detail: Schema.String }),
  result: NoResult,
});
const AttachLayoutRan = commandOperation(ATTACH_LAYOUT_RAN, {
  payload: AttachIdPayload,
  result: NoResult,
});

/**
 * The layout's open. Enqueued before the yield, which holds the Thread's queue while it waits for
 * a tool boundary, so the pane opens first (#501).
 */
/** Starts or joins the headless process a shared (Codex) TUI attaches to. */
const serveEffect = (attachId: string): NewEffect => ({
  id: `effect:serve:${attachId}`,
  type: Decisions.HEADLESS_SERVE_EFFECT,
  payload: { attachId },
});

const openEffect = (attachId: string): NewEffect => ({
  id: `effect:open:${attachId}`,
  type: ATTACH_OPEN_EFFECT,
  payload: { attachId },
});

/** The timer that gives the attach up if no wrapper claims it in time (#521). */
const openTimeout = (attachId: string): NewEffect => ({
  id: `effect:open-timeout:${attachId}`,
  type: ATTACH_OPEN_TIMEOUT_EFFECT,
  payload: { attachId },
  delayMs: Duration.toMillis(OPEN_TIMEOUT),
});

/** The user's word to the attach's yield (#501), outside the Thread's queue, which it holds. */
const yieldSignal = (commandId: string, attachId: string, signal: AttachSignal): NewEffect => ({
  id: `effect:yield-signal:${commandId}`,
  type: HEADLESS_YIELD_SIGNAL_EFFECT,
  payload: { attachId, signal },
  threadId: null,
});

/**
 * Calls off a handoff's yield, if it has not stopped the turn yet. Not before the layout's wrapper
 * has joined (`here`): ending the attach then would let its late `--here` start one of its own.
 */
const standDown = (commandId: string, s: Phase.AttachSnapshot): ReadonlyArray<NewEffect> =>
  Phase.standsDown(s) ? [yieldSignal(commandId, s.attachRow.attach_id, "stand-down")] : [];

/**
 * Switches the Rex apps to the block the TUI started in, when its attach asks (#783). In no
 * Thread's queue: a shared attach's layout may still hold its Thread's.
 */
const showEffect = (row: Phase.AttachmentRow): ReadonlyArray<NewEffect> =>
  row.show_in_apps === 0 || row.block === null
    ? []
    : [
        {
          id: `effect:show:${row.attach_id}`,
          type: ATTACH_SHOW_EFFECT,
          payload: { block: row.block },
          threadId: null,
        },
      ];

/** `again`: the watch after the first ended, which needs an id of its own. */
const watchEffect = (
  attachId: string,
  threadId?: string,
  again?: string,
  rexFailed?: true,
): NewEffect => ({
  id: `effect:watch:${attachId}${again === undefined ? "" : `:${again}`}`,
  type: ATTACH_WATCH_EFFECT,
  payload: { attachId, missed: false, ...(rexFailed ? { rexFailed } : {}) },
  delayMs: Duration.toMillis(PID_WATCH_INTERVAL),
  ...(threadId === undefined ? {} : { threadId }),
});
const HandedOffPayload = Schema.Struct({
  attachId: Schema.String,
  /** How the yield's interrupt went, when the headless turn was running. */
  interrupted: Schema.optionalKey(Schema.String),
});
const AbortPayload = Schema.Struct({
  attachId: Schema.String,
  reason: Schema.String,
  /** The layout failed or never started the TUI: the user's to fix, so an attention item says why. */
  layoutFailed: Schema.optionalKey(Schema.Boolean),
  /**
   * Ends the attach only while no wrapper has claimed it: one that claimed it may have its TUI
   * running or starting, and is watched instead. A layout that started `command` before a later
   * step failed, and an open timeout that fires as the TUI starts (#521).
   */
  ifUnclaimed: Schema.optionalKey(Schema.Boolean),
});
const AttachHandedOff = commandOperation(ATTACH_HANDED_OFF, {
  payload: HandedOffPayload,
  result: Schema.NullOr(DetachResult),
});
const AttachAbort = commandOperation(ATTACH_ABORT, {
  payload: AbortPayload,
  result: Schema.NullOr(DetachResult),
});
const ServedPayload = Schema.Struct({ attachId: Schema.String, endpoint: Schema.String });
/** A shared attach's headless process serves the TUI at an endpoint. */
const AttachServed = commandOperation(Decisions.ATTACH_SERVED, {
  payload: ServedPayload,
  result: NoResult,
});
const AdapterPayload = Schema.Struct({ attachId: Schema.String, connection: Schema.String });
const AttachStartSettled = commandOperation(ATTACH_START_SETTLED, {
  payload: AttachIdPayload,
  result: Schema.NullOr(DetachResult),
});
const AdapterLivePayload = Schema.Struct({
  ...AdapterPayload.fields,
  /**
   * The adapter reconnected without a daemon restart, and these deliveries its dropped connection
   * was given never reached its harness (`AdapterHub`, #650).
   */
  lost: Schema.optionalKey(Schema.Array(Schema.String)),
});
/** The adapter of an attached Thread registered, or went away. */
const AdapterLive = commandOperation(ADAPTER_LIVE, {
  payload: AdapterLivePayload,
  result: NoResult,
});
const AdapterGone = commandOperation(ADAPTER_GONE, { payload: AdapterPayload, result: NoResult });

/**
 * The `attached` lease. Until the wrapper reports, it holds no process (pid 0): it only keeps
 * headless from starting another.
 */
const attachedLease = (
  attachId: string,
  holder: {
    readonly pid: number;
    readonly processStart: string;
    readonly tokenHash: string | null;
  },
): NewEvent =>
  newEvent(Decisions.LeaseAcquired, { holderKind: "attached", generation: attachId, ...holder });

const reject = (reason: string) => Effect.fail(new CommandRejected({ reason }));

interface Asked {
  readonly requestedBy: RequestedBy;
  readonly origin: string | null;
  readonly focus: boolean;
}

/** What an attach does to a Thread already attached, or being attached, when it claims nothing. */
const againOutcome = (current: Phase.AttachmentRow, focus: boolean) => {
  const block = current.status === "running" ? current.block : null;
  const outcome =
    block !== null && focus
      ? ("focused" as const)
      : current.status === "running"
        ? ("attached" as const)
        : ("pending" as const);
  return { outcome, block };
};

export interface AttachModuleOptions {
  readonly configDir: string;
  /** The harnesses it attaches, with their drivers. */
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
  const root = yield* DaemonRoot;
  const decisions = Decisions.make(sql);
  const inbox = Inbox.make(sql, options.configDir, options.harnesses);
  const continuations = Continuations.make(sql, inbox);
  const { readModel, threadById } = decisions;
  // Every attach, shared or waiting too: this module runs them all.
  const phases = Phase.make(sql);
  const moves = Transitions.make(sql);
  const kit = { decisions, inbox, moves, continuations, phases };
  const { snapshotById } = phases;
  const blockWatch = yield* makeBlockWatch({
    layout: options.layout,
    // Replay-safe: the command reads the attach, and one id per attach makes a second report a
    // replay.
    closed: (attach) =>
      engine.dispatch({
        commandId: `attach-block-closed:${attach.attachId}`,
        ...blockClosed(attach.threadId, attach.attachId),
      }),
  });
  /**
   * `regent attach <id> --here` as a layout runs it. A layout starts it from a Rex block, whose
   * env is not the daemon's, so the state and config directories are passed on, and a test's
   * pinned build.
   */
  const hereCommand = (threadId: string) => [
    "/usr/bin/env",
    `REGENT_STATE_DIR=${NodePath.dirname(socketPath)}`,
    `REGENT_CONFIG_DIR=${options.configDir}`,
    // Rex launches this from its own environment. A late wrapper can start another
    // daemon after fixture cleanup has stopped the first one.
    ...(process.env["REGENT_TEST_RUNNER_PID"]
      ? [`REGENT_TEST_RUNNER_PID=${process.env["REGENT_TEST_RUNNER_PID"]}`]
      : []),
    ...(PINNED_BUILD === undefined ? [] : [`REGENT_BUILD=${PINNED_BUILD}`]),
    process.execPath,
    REGENT_BIN,
    "attach",
    threadId,
    "--here",
  ];

  /**
   * The project a Thread belongs to, from the config as it is now: null outside any project
   * (ADR-0016), undefined when its project is no longer declared.
   */
  const projectOf = (thread: Pick<ThreadRow, "project">) =>
    projectFor(Config.load(options.configDir), thread.project);

  /** How a harness attaches, when regent can attach it: it knows how, and runs the harness. */
  const attachOf = (harness: string) => options.harnesses.runnable(harness)?.definition.attach;

  const attachmentById = (threadId: string, attachId: string) =>
    snapshotById(threadId, attachId).pipe(Effect.map((s) => s?.attachRow));

  /**
   * Whether Rex has closed the block a running attach's TUI runs in, which only Rex knows: a
   * close in the Rex app hangs up nothing for about a minute (#493). The Daemon's one block watch
   * asks Rex about every attach's block at once, when Rex's events say something changed
   * (`./blockWatch.ts`), and reports a close itself; this reads what Rex last said. Open unless its
   * close would close the TUI, and for a block regent does not know. When Rex cannot say, why: not
   * a close (#755).
   */
  const blockState = (s: Phase.AttachSnapshot): Effect.Effect<Observed> => {
    const block = s.attachRow.block;
    if (block === null || !Phase.closesWithBlock(s)) {
      return Effect.as(blockWatch.forget(s.attachRow.attach_id), "open" as const);
    }
    return blockWatch.observe({
      attachId: s.attachRow.attach_id,
      threadId: s.attachRow.thread_id,
      block,
    });
  };

  /**
   * A wrapper report's attach. Once a wrapper has taken the attach (`attach.wrapper-ready`),
   * every later report must carry the token that first report recorded.
   */
  const wrapperAttachment = Effect.fn("AttachModule.wrapperAttachment")(function* (
    threadId: string | undefined,
    report: { readonly attachId: string; readonly token: string },
    taken = true,
  ) {
    if (threadId === undefined) return yield* reject("A wrapper report needs a Thread.");
    const snapshot = yield* snapshotById(threadId, report.attachId);
    if (snapshot === undefined) {
      return yield* reject("This attach is over: the Thread was detached or attached again.");
    }
    const row = snapshot.attachRow;
    // A shared attach holds no lease: its row keeps the wrapper's token.
    if (row.shared === 1) {
      if (taken && row.token_hash !== hashToken(report.token)) {
        return yield* reject("The wrapper's token does not belong to this attach.");
      }
      return { row, snapshot, tokenHash: row.token_hash };
    }
    const lease = snapshot.lease;
    if (lease?.generation !== report.attachId) {
      return yield* reject("This attach does not hold the Thread's lease.");
    }
    if (taken && lease.token_hash !== hashToken(report.token)) {
      return yield* reject("The wrapper's token does not belong to this attach.");
    }
    return { row, snapshot, tokenHash: lease.token_hash };
  });

  /**
   * Work that waits for the live adapter of a running attach: a continuation for the turn the
   * attach cut off, or else the Messages waiting in the inbox. The caller has staged the running
   * attach and its adapter.
   */
  const onceLive = Effect.fn("AttachModule.onceLive")(function* (
    commandId: string,
    row: Phase.AttachmentRow,
    cause: "attach-started-live" | "adapter-live" | "adapter-reconnected",
  ) {
    const continuing = row.cut_turn_id !== null && row.continued === 0;
    if (continuing) {
      const continued = yield* continuations.continuation(
        commandId,
        row.thread_id,
        row.cut_turn_id,
        "The human attached to this session, so Regent stopped your headless turn at a tool boundary to hand it to their TUI.",
      );
      if (continued !== undefined) {
        yield* stage([...continued.events, newEvent(AttachContinued, {})]);
        return continued.effects;
      }
    }
    // An adapter reconnecting after a daemon restart lands here mid-turn: recovery's check
    // delivers once the turn and what is under way settle (`../headless/attachedRecovery.ts`).
    const next = yield* inbox.deliver(commandId, row.thread_id, { cause });
    yield* stage([...(continuing ? [newEvent(AttachContinued, {})] : []), ...next.events]);
    return next.effects;
  });

  /**
   * Who asks for an attach, and so whether it takes focus by default. An agent proves itself
   * with its credentials.
   */
  const askedBy = Effect.fn("AttachModule.askedBy")(function* (
    payload: AttachAsk,
    hook: HookPrincipal | undefined,
  ) {
    const agent =
      payload.from === undefined ? undefined : yield* authenticateAgent(sql, payload.from);
    const requestedBy: RequestedBy =
      agent !== undefined ? "agent" : hook !== undefined ? hookSenderOf(hook.name) : "human";
    return { agent, requestedBy, focus: payload.focus ?? requestedBy === "human" };
  });

  /**
   * Who asks for an attach, from which origin, and whether it takes focus. Anyone may attach any
   * Thread (ADR-0020). An attached agent's own block is the origin, whatever its shell named, so
   * the pane opens beside the agent; otherwise the origin is the one asked for, as the user's is.
   */
  const askFor = Effect.fn("AttachModule.askFor")(function* (
    asker: Effect.Success<ReturnType<typeof askedBy>>,
    payload: AttachAsk,
  ) {
    const own = asker.agent === undefined ? null : yield* agentBlock(sql, asker.agent);
    const origin = own ?? payload.origin ?? null;
    return { requestedBy: asker.requestedBy, origin, focus: asker.focus } satisfies Asked;
  });

  const attachTarget = Effect.fn("AttachModule.attachTarget")(function* (threadId: string) {
    const thread = yield* threadById(threadId);
    if (thread === undefined) return yield* reject(`No Thread has id ${threadId}.`);
    if (isArchived(thread)) {
      return yield* reject(`Thread ${qualifiedName(thread)} is archived and cannot be attached.`);
    }
    if (thread.pending_swap !== null) {
      return yield* reject(
        `${qualifiedName(thread)} is changing harness. Attach it once it has: \`regent show ${qualifiedName(thread)}\` says.`,
      );
    }
    return thread;
  });

  const undeclared = (thread: Pick<ThreadRow, "project">) =>
    `Project "${thread.project}" is not declared, or its file is invalid, so Regent does not know its Rex session. Check ${options.configDir}/projects/${thread.project}.toml.`;

  /**
   * Whether a Thread not yet attached can be. A Thread with no session can when its TUI creates
   * one regent names (it is born in the TUI), or when its headless start is pending: the attach
   * then waits for the session that start makes (#363). A shared attach (Codex) joins any session
   * the process makes.
   */
  const attachable = Effect.fn("AttachModule.attachable")(function* (
    thread: ThreadRow,
    project: Config.Project | null | undefined,
  ) {
    const attach = attachOf(thread.harness);
    if (attach === undefined) {
      return yield* reject(`Regent cannot attach ${thread.harness} Threads yet.`);
    }
    if (project === undefined) return yield* reject(undeclared(thread));
    const awaitingSession =
      attach.style !== "shared" && thread.session_ref === null && !attach.newSessionRef;
    if (awaitingSession && (yield* readModel.unfinishedDeliveries(thread.thread_id)).length === 0) {
      return yield* reject(
        `${qualifiedName(thread)} has no harness session yet. Send it a first Message, then attach.`,
      );
    }
    const lease = yield* readModel.lease(thread.thread_id);
    if (lease !== undefined && lease.holder_kind !== "headless") {
      return yield* reject(
        `${qualifiedName(thread)}'s lease is held by a ${lease.holder_kind} process (pid ${lease.pid}), so it cannot be attached now.`,
      );
    }
    return { attach, project, lease, awaitingSession };
  });

  /**
   * Begins an attach's handoff: stages `begin`, then asks the headless module to yield the
   * Thread's process. Deliveries whose effects this cancels go back to the inbox, for the TUI's
   * adapter, as does what a settle this cancels was settling (#705). The TUI asks the user
   * natively, so pending approvals are superseded (#12). A call blocked on one never reaches a
   * tool boundary, so the yield interrupts at once instead.
   */
  const handOff = Effect.fn("AttachModule.handOff")(function* (
    commandId: string,
    threadId: string,
    attachId: string,
    begin: ReadonlyArray<NewEvent>,
  ) {
    const requeue = (yield* moves.move("attach", { threadId })).events;
    // A settle already running keeps what it settles, and the lease's holder what it was sent.
    const settlePending = yield* sql`
      SELECT 1 FROM effect_outbox
      WHERE thread_id = ${threadId} AND effect_type = ${Decisions.SETTLE_EFFECT}
        AND status = 'pending'
      LIMIT 1
    `;
    const unsettled =
      settlePending.length === 0
        ? []
        : (yield* readModel.unsettledDeliveries(threadId)).map((delivery) => delivery.delivery_id);
    const takenBack = (yield* moves.move("settle-cancelled", unsettled)).events;
    const superseded = yield* supersedeApprovals(sql, threadId);
    yield* stage([...begin, ...superseded, ...takenBack, ...requeue]);
    return {
      effects: [
        {
          id: `effect:yield:${commandId}`,
          type: HEADLESS_YIELD_EFFECT,
          payload: { attachId, atToolBoundary: superseded.length === 0 },
        },
      ],
      cancelPendingEffects: {
        reason: "The Thread is being attached.",
        spareWhatOutlives: "attach",
      },
    } satisfies Decision;
  });

  /** An `attach-failed` attention item, replacing the Thread's earlier one with its stale error. */
  const attachFailed = Effect.fn("AttachModule.attachFailed")(function* (
    commandId: string,
    now: number,
    row: Phase.AttachmentRow,
    item: { readonly summary: string; readonly hint: string; readonly replacedBecause: string },
  ) {
    const threadId = row.thread_id;
    const replaced = yield* resolveAttention(
      sql,
      { threadId, kinds: ["attach-failed"] },
      item.replacedBecause,
    );
    const raised = yield* openAttention(sql, commandId, now, {
      kind: "attach-failed",
      threadId,
      causeKey: `attach-failed:${threadId}:${row.attach_id}`,
      summary: item.summary,
      hint: item.hint,
    });
    return [...replaced, ...raised.events];
  });

  /**
   * What the `attach-failed` item for a layout that failed or never started the TUI says. The
   * default layout's failure is Rex's, which `regent doctor` checks (#534).
   */
  const layoutFailedItem = (thread: ThreadRow, reason: string, asked: string | null) => {
    const project = projectOf(thread);
    const chosen = project === undefined ? undefined : chooseLayout(thread, project, asked);
    const kind = chosen === undefined || "refused" in chosen ? undefined : chosen.chosen.kind;
    const name = qualifiedName(thread);
    const fix =
      asked !== null
        ? `Fix the layout named ${asked}, or leave out --layout`
        : kind === "thread" || kind === "project" || kind === "named"
          ? "Fix the Thread's layout (its role's or project's `layout`)"
          : "Run `regent doctor` to check Rex";
    return {
      summary: `${name}'s TUI did not open: ${reason}.`,
      hint: `${fix}, then run \`regent attach ${name}\` again. \`regent attach ${name} --here\` opens it in your terminal meanwhile.`,
    };
  };

  /** The `attach-failed` item for a layout that failed or never started the TUI. */
  const layoutFailure = (
    commandId: string,
    now: number,
    row: Phase.AttachmentRow,
    thread: ThreadRow,
    reason: string,
  ) =>
    attachFailed(commandId, now, row, {
      ...layoutFailedItem(thread, reason, row.layout),
      replacedBecause: "The layout failed again.",
    });

  /** The session a Thread born in its TUI starts: the harness names it. */
  const bornSession = Effect.fn("AttachModule.bornSession")(function* (
    threadId: string,
    newSessionRef: NonNullable<HarnessAttach["newSessionRef"]>,
    at: number,
  ) {
    const settings = (yield* threadById(threadId))!;
    const role = threadLaunchSettings(options, settings);
    const sessionRef = newSessionRef({
      id: SecureRandom.uuidV4Unsafe(),
      at,
      cwd: settings.cwd,
      env: threadEnv(role.env),
      launchArgs: role.args,
    });
    return newEvent(Decisions.SessionChanged, { sessionRef, previous: null });
  });

  /** The `[layouts]` table as `config.toml` holds it now: none while the file is invalid. */
  const namedLayoutsNow = (): NamedLayouts => {
    const settings = Config.load(options.configDir).settings;
    return "problem" in settings ? {} : settings.layouts;
  };

  /**
   * The layout an attach runs: one it names (`--layout`, #782), else a role's, which wins over the
   * project's (#44, story 91). A name is read against `[layouts]` now, and refused when it names
   * none.
   */
  const chooseLayout = (
    thread: ThreadRow,
    project: Config.Project | null,
    asked: string | null,
  ): { readonly chosen: ChosenLayout } | { readonly refused: string } => {
    const own = decodeLayout(thread.layout);
    const name = asked ?? (typeof own === "string" ? own : undefined);
    if (name !== undefined) {
      const layouts = namedLayoutsNow();
      const named = namedLayout(name, layouts);
      if (named === undefined) return { refused: unknownLayout(name, layouts) };
      return {
        chosen: {
          kind: "named",
          name,
          ...(asked === null ? { from: "thread", role: thread.role } : { from: "attach" }),
          ...(named.argv === undefined ? {} : { argv: named.argv }),
        },
      };
    }
    if (own !== undefined && typeof own !== "string") {
      return { chosen: { kind: "thread", argv: own, role: thread.role } };
    }
    if (project !== null && project.layout !== undefined) {
      return { chosen: { kind: "project", argv: project.layout, file: project.file } };
    }
    return { chosen: { kind: "default" } };
  };

  /** What the executor runs for a chosen layout. */
  const openLayout = (chosen: ChosenLayout): OpenLayout => {
    switch (chosen.kind) {
      case "default":
        return undefined;
      case "named":
        return chosen.argv ?? (chosen.name === "float" ? "float" : undefined);
      case "thread":
      case "project":
        return chosen.argv;
    }
  };

  /** What the Thread's layout is told (ADR-0013). */
  const layoutRequest = Effect.fn("AttachModule.layoutRequest")(function* (
    thread: ThreadRow,
    project: Config.Project | null,
    asked: Asked,
  ) {
    // A decider's own join (#612): the parent and its running attach's block in one read.
    const parent = (yield* sql<
      Pick<ThreadRow, "thread_id" | "name"> & { readonly block: string | null }
    >`
      SELECT p.thread_id, p.name, a.block FROM threads t
      JOIN threads p ON p.thread_id = t.parent
      LEFT JOIN attachments a ON a.thread_id = p.thread_id AND a.status = 'running'
      WHERE t.thread_id = ${thread.thread_id}
    `)[0];
    return {
      version: 1,
      thread: { id: thread.thread_id, name: thread.name },
      project: requestProject(project),
      harness: thread.harness,
      cwd: (yield* threadById(thread.thread_id))!.cwd,
      origin: asked.origin === null ? null : { block: asked.origin },
      parent:
        parent === undefined
          ? null
          : { id: parent.thread_id, name: parent.name, block: parent.block },
      requestedBy: asked.requestedBy,
      focus: asked.focus,
      command: hereCommand(thread.thread_id),
    } satisfies LayoutRequest;
  });

  /**
   * Why a hook's or an agent's detach must leave the TUI open (ADR-0015): the user asked for it, or
   * they have typed in it, so it is theirs.
   */
  const whyTuiIsTheHumans = Effect.fn("AttachModule.whyTuiIsTheHumans")(function* (
    row: Phase.AttachmentRow,
    thread: ThreadRow,
  ) {
    if (row.requested_by === "human") return `you opened ${qualifiedName(thread)}'s TUI`;
    const typed = yield* sql`
      SELECT 1 FROM turns
      WHERE thread_id = ${row.thread_id} AND origin = 'human' AND started_at >= ${row.created_at}
      LIMIT 1
    `;
    return typed.length > 0 ? `you have typed in ${qualifiedName(thread)}'s TUI` : undefined;
  });

  return {
    name: "attach",
    // Watches every claimed attach, as an attach that ran on across a daemon restart has none
    // from an older build. A watch already enqueued is kept, its id being the attach's.
    recover: engine
      .dispatch({
        commandId: `attach-watch-all:${SecureRandom.uuidV4Unsafe()}`,
        type: ATTACH_WATCH_ALL,
        payload: {},
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not watch the running attaches", {
            cause: Cause.pretty(cause),
          }),
        ),
        Effect.asVoid,
      ),
    commands: {
      [ATTACH_WATCH_ALL]: command(AttachWatchAll, () =>
        Effect.gen(function* () {
          // Claimed but not yet running: the watch follows the wrapper's pid (#521).
          const watchable = (yield* phases.snapshots).filter(Phase.watchedAfterRestart);
          return {
            effects: watchable.map((s) =>
              watchEffect(s.attachRow.attach_id, s.attachRow.thread_id),
            ),
          };
        }),
      ),
      [ATTACH_LAYOUT_RAN]: command(AttachLayoutRan, ({ threadId, payload }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          const row = yield* attachmentById(threadId, payload.attachId);
          if (row === undefined || row.layout_opened === 1) return {};
          yield* stage([newEvent(AttachLayoutOpened, {})]);
          return {};
        }),
      ),
      // The human closed the TUI's tab, and Rex holds it so they can undo the close: its TUI runs
      // on, unseen, until Rex frees it about a minute later. Closed is closed, so the TUI is closed
      // as `regent detach` closes it, and its exit detaches the Thread at once. The watch goes on
      // for a wrapper that never reports. The close is the Daemon's: the watch saw the block go,
      // not who closed it (#755).
      [ATTACH_BLOCK_CLOSED]: command(AttachBlockClosed, ({ threadId, payload }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          const s = yield* snapshotById(threadId, payload.attachId);
          if (s === undefined || !Phase.closesWithBlock(s)) return {};
          yield* stage([newEvent(AttachClosing, { requestedBy: "daemon" })]);
          return { effects: [watchEffect(s.attachRow.attach_id, threadId, "closing")] };
        }),
      ),
      // Rex could not say whether the TUI's block is open (#755): recorded once per watch.
      [ATTACH_WATCH_REX_FAILED]: command(AttachWatchRexFailed, ({ commandId, threadId, payload }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          const s = yield* snapshotById(threadId, payload.attachId);
          if (s === undefined) return {};
          yield* stage([newEvent(AttachWatchFailed, { detail: payload.detail })]);
          return {
            effects: [watchEffect(s.attachRow.attach_id, threadId, `rex:${commandId}`, true)],
          };
        }),
      ),
      [THREAD_ATTACH]: command(ThreadAttach, ({ commandId, threadId, payload, hook }, { now }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return yield* reject("Attach needs a Thread.");
          const asker = yield* askedBy(payload, hook);
          // A hook has no terminal for --here; the user and any agent do (ADR-0020).
          if (payload.here === true && hook !== undefined) {
            return yield* reject(
              "regent attach --here runs a TUI in the caller's terminal, so a hook cannot ask for it.",
            );
          }
          if (payload.here === true && payload.layout !== undefined) {
            return yield* reject(
              "regent attach --here runs the TUI in the caller's terminal, so it opens no layout. Leave out --layout.",
            );
          }
          const thread = yield* attachTarget(threadId);
          const asked = yield* askFor(asker, payload);
          if (payload.layout !== undefined) {
            const chosen = chooseLayout(thread, projectOf(thread) ?? null, payload.layout);
            if ("refused" in chosen) return yield* reject(chosen.refused);
          }
          const focus = asked.focus;
          const project = projectOf(thread);
          // Outside any project, the default layout opens beside the origin, in its session.
          const rexSession =
            project === null
              ? asked.origin === null
                ? NO_PROJECT_REX_SESSION
                : null
              : (project?.rexSession ?? thread.project);
          const current = yield* phases.snapshot(threadId);
          if (current !== undefined) {
            const base = { thread: qualifiedName(thread), midTurn: false, rexSession };
            // `--here` claims an attach still waiting for its TUI, whoever asked for it.
            if (payload.here === true && !Phase.claimed(current)) {
              yield* stage(current.attachRow.here === 1 ? [] : [newEvent(AttachHere, {})]);
              return {
                result: { ...base, outcome: "attaching", attachId: current.attachRow.attach_id },
              } satisfies Decision<AttachResult>;
            }
            const { outcome, block } = againOutcome(current.attachRow, focus);
            // Its TUI is already open, so the user's ask succeeds at once and reads what the
            // Thread sent them (#784). A pending one reads them when its TUI starts, if it is theirs.
            if (asked.requestedBy === "human" && outcome !== "pending") {
              yield* stage(yield* readMessagesFrom(sql, threadId));
            }
            return {
              effects:
                outcome === "focused"
                  ? [
                      {
                        id: `effect:focus:${commandId}`,
                        type: ATTACH_FOCUS_EFFECT,
                        payload: {
                          block,
                          ...(asked.origin === null ? {} : { origin: asked.origin }),
                        },
                      },
                    ]
                  : [],
              result: {
                ...base,
                outcome,
                ...(block === null ? {} : { block }),
              },
            } satisfies Decision<AttachResult>;
          }
          const { attach, lease, awaitingSession } = yield* attachable(thread, project);
          const chosen =
            project === undefined
              ? undefined
              : chooseLayout(thread, project, payload.layout ?? null);
          const showInApps =
            asked.focus &&
            payload.here !== true &&
            chosen !== undefined &&
            "chosen" in chosen &&
            Array.isArray(openLayout(chosen.chosen));
          const requested = {
            ...asked,
            here: payload.here === true,
            ...(hook === undefined ? {} : { hook }),
            ...(payload.layout === undefined ? {} : { layout: payload.layout }),
            ...(showInApps ? { showInApps } : {}),
          };
          // The layout opens its pane at once, while the handoff waits (#501). `--here` opens none.
          const layoutNow = (attachId: string) =>
            payload.here === true ? [] : [openEffect(attachId)];
          const attachId = SecureRandom.uuidV4Unsafe();
          const attaching = {
            outcome: "attaching",
            thread: qualifiedName(thread),
            midTurn: false,
            rexSession,
            attachId,
          } satisfies AttachResult;
          /** Records an attach that leaves the Thread headless for now: `how` says why. */
          const requestAttach = (how: {
            readonly shared?: true;
            readonly awaitingSession?: true;
          }) =>
            stage([
              newEvent(AttachRequested, {
                attachId,
                cutTurnId: null,
                at: now,
                ...how,
                ...requested,
              }),
            ]);
          // Its workspace is still being made (#581), on the Thread's own effect queue, which a
          // handoff would cancel, and its first create may not be queued yet. The attach waits with
          // no pane, so the TUI starts in the directory the workspace ends up at. The reaction to
          // `workspace.ready` or `workspace.failed` below resumes it.
          if (yield* phases.workspaceMaking(threadId)) {
            yield* requestAttach({
              awaitingSession: true,
              ...(attach.style === "shared" ? { shared: true } : {}),
            });
            return { result: attaching } satisfies Decision<AttachResult>;
          }
          // Codex (ADR-0012): the TUI joins the headless process, which keeps the lease and its
          // turn. The process starts if none runs, and makes the session if there is none yet.
          if (attach.style === "shared") {
            yield* requestAttach({ shared: true });
            return {
              effects: [serveEffect(attachId), ...(yield* releaseRequests(sql, threadId))],
              result: attaching,
            } satisfies Decision<AttachResult>;
          }
          // The Thread's pending headless start makes its session (#363). The Outbox runs a
          // Thread's effects in order, so this one runs once that start's delivery has settled,
          // and the Thread stays headless until then.
          if (awaitingSession) {
            yield* requestAttach({ awaitingSession: true });
            return {
              effects: [
                ...layoutNow(attachId),
                {
                  id: `effect:after-start:${commandId}`,
                  type: ATTACH_AFTER_START_EFFECT,
                  payload: { attachId },
                },
              ],
              result: attaching,
            } satisfies Decision<AttachResult>;
          }
          // A Thread with no session yet is born in the TUI, under a ref regent picks, when the
          // harness can (#10, `regent create --attach`; #215).
          const born =
            thread.session_ref === null && attach.newSessionRef !== undefined
              ? [yield* bornSession(thread.thread_id, attach.newSessionRef, now)]
              : [];
          const open = yield* readModel.openTurn(threadId);
          const midTurn = open !== undefined && lease !== undefined;
          const handingOff = yield* handOff(commandId, threadId, attachId, [
            ...born,
            newEvent(AttachRequested, { attachId, cutTurnId: null, at: now, ...requested }),
          ]);
          return {
            ...handingOff,
            // A Request its creator held for this attach goes to the TUI now (#830).
            effects: [
              ...layoutNow(attachId),
              ...handingOff.effects,
              ...(yield* releaseRequests(sql, threadId)),
            ],
            result: {
              outcome: "attaching",
              thread: qualifiedName(thread),
              midTurn,
              rexSession,
              attachId,
            },
          } satisfies Decision<AttachResult>;
        }),
      ),
      [THREAD_DETACH]: command(ThreadDetach, ({ commandId, threadId, payload, hook }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return yield* reject("Detach needs a Thread.");
          const { requestedBy } = yield* askedBy(payload, hook);
          const thread = yield* threadById(threadId);
          if (thread === undefined) return yield* reject(`No Thread has id ${threadId}.`);
          const result = (outcome: DetachRequestResult["outcome"], reason?: string) =>
            ({
              outcome,
              thread: qualifiedName(thread),
              ...(reason === undefined ? {} : { reason }),
            }) satisfies DetachRequestResult;
          const s = yield* phases.snapshot(threadId);
          // Safe to repeat (ADR-0015): a headless Thread, or a TUI already closing, is left be.
          if (s === undefined) return { result: result("headless") };
          if (Phase.closing(s)) return { result: result("closing") };
          const row = s.attachRow;
          // An accident guard, not a limit on reach (ADR-0020): an agent's or a hook's detach
          // keeps a TUI that is the human's unless it passes --force.
          if (requestedBy !== "human" && payload.force !== true) {
            const reason = yield* whyTuiIsTheHumans(row, thread);
            if (reason !== undefined) {
              const refusal = `${reason}, so ${requestedBy === "agent" ? "an agent" : "a hook"} cannot close it without --force.`;
              return { result: result("kept", refusal) } satisfies Decision<DetachRequestResult>;
            }
          }
          // A running wrapper hears it on `attach.instructions`, one still opening once its TUI
          // starts, and a handoff at its end, so the layout's late `--here` starts no attach of its
          // own. A yield whose wrapper waits stands down if it has not stopped the turn yet (#501).
          // The module picks the ending: one waiting for its workspace (#581) ends now.
          yield* stage(
            Phase.end(s, { requestedBy, hook }, "regent detach closed it before its TUI opened")
              .events,
          );
          return {
            effects: standDown(commandId, s),
            result: result("closing"),
          } satisfies Decision<DetachRequestResult>;
        }),
      ),
      [ATTACH_HANDED_OFF]: command(AttachHandedOff, ({ commandId, threadId, payload }, { now }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          const s = yield* snapshotById(threadId, payload.attachId);
          if (s?.attachRow.status !== "handoff") return {};
          const row = s.attachRow;
          const thread = (yield* threadById(threadId))!;
          const layoutFailed =
            row.layout_failed === null
              ? []
              : yield* layoutFailure(commandId, now, row, thread, row.layout_failed);
          // The attach was called off while the yield waited for a tool boundary (#501): nothing
          // was stopped, so the Thread never left headless and its turn goes on. What the handoff
          // put back in the inbox goes out headless again.
          if (payload.interrupted === "stood-down") {
            yield* stage([
              attachEnded(
                row,
                row.layout_failed ?? "it was called off before its headless turn stopped",
              ),
              ...layoutFailed,
            ]);
            const next = yield* inbox.deliver(commandId, threadId, { cause: "attach-called-off" });
            yield* stage(next.events);
            return { effects: next.effects };
          }
          const lease = yield* readModel.lease(threadId);
          if (lease !== undefined) {
            // The headless process did not exit, so the TUI must not open on its session.
            return yield* detach(
              kit,
              commandId,
              now,
              s,
              `the headless process (pid ${lease.pid}) did not exit, so the TUI was not opened`,
            );
          }
          // A turn was cut off only if the yield stopped one, and it ended interrupted. The yield
          // checks for a running turn itself, so one a delivery started after the attach was
          // decided is stopped at a tool boundary too.
          const stopped = payload.interrupted !== undefined && payload.interrupted !== "idle";
          const latest = (yield* readModel.recentTurns(threadId, 1))[0];
          const cut = stopped && latest?.status === "interrupted" ? latest : undefined;
          // A layout's wrapper that has not joined yet is told to close once its TUI starts.
          if (row.layout_failed !== null || (Phase.closing(s) && row.here === 1)) {
            const detached = yield* detach(
              kit,
              commandId,
              now,
              s,
              row.layout_failed ?? "regent detach closed it before its TUI opened",
              { cutTurnId: cut?.turn_id ?? null },
            );
            yield* stage(layoutFailed);
            return detached;
          }
          yield* stage([
            attachedLease(payload.attachId, { pid: 0, processStart: "", tokenHash: null }),
            newEvent(AttachOpening, { cutTurnId: cut?.turn_id ?? null }),
          ]);
          // The layout ran when the attach was decided (#501): what is left is the wait for its TUI.
          return { effects: [openTimeout(payload.attachId)] } satisfies Decision;
        }),
      ),
      // The Thread never left headless, so an attach given up here only ends: its turn and
      // deliveries carry on as they were.
      [ATTACH_START_SETTLED]: command(
        AttachStartSettled,
        ({ commandId, threadId, payload }, { now }) =>
          Effect.gen(function* () {
            if (threadId === undefined) return {};
            // A Request held for an attach that waited for its workspace (#830) goes out whatever
            // becomes of the attach: to the TUI it hands off to, or headless without one.
            const released = { effects: yield* releaseRequests(sql, threadId) };
            const s = yield* snapshotById(threadId, payload.attachId);
            if (s === undefined || !Phase.awaitsStart(s)) return released;
            const row = s.attachRow;
            if (Phase.closing(s)) {
              yield* stage([attachEnded(row, "regent detach closed it before its TUI opened")]);
              return released;
            }
            const thread = (yield* threadById(threadId))!;
            // A workspace that could not be made archived the Thread (#581). An archive by hand
            // ends a waiting attach itself.
            if (isArchived(thread)) {
              const reason = "its workspace could not be made";
              const failed = yield* attachFailed(commandId, now, row, {
                summary: `${qualifiedName(thread)}'s TUI did not open: ${reason}.`,
                hint: `\`regent show ${thread.thread_id}\` says why. The Thread is archived.`,
                replacedBecause: "Another attach failed.",
              });
              yield* stage([attachEnded(row, reason), ...failed]);
              return {};
            }
            // A shared (Codex) attach that waited for its workspace starts its process there now.
            if (row.shared === 1) {
              yield* stage([newEvent(AttachHandingOff, {})]);
              return {
                effects: [serveEffect(row.attach_id), ...released.effects],
              } satisfies Decision;
            }
            const handedOff = (decision: Decision) =>
              ({
                ...decision,
                effects: [...(decision.effects ?? []), ...released.effects],
              }) satisfies Decision;
            if (thread.session_ref !== null) {
              return handedOff(
                yield* handOff(commandId, threadId, row.attach_id, [
                  newEvent(AttachHandingOff, {}),
                ]),
              );
            }
            // It waited for its workspace (#581): it is born in its TUI now, in the workspace's
            // own directory, as an attach that did not wait would have been.
            const newSessionRef = attachOf(thread.harness)?.newSessionRef;
            if (newSessionRef !== undefined) {
              return handedOff(
                yield* handOff(commandId, threadId, row.attach_id, [
                  yield* bornSession(threadId, newSessionRef, now),
                  newEvent(AttachHandingOff, {}),
                ]),
              );
            }
            const reason = "its headless start made no harness session";
            const name = qualifiedName(thread);
            const failed = yield* attachFailed(commandId, now, row, {
              summary: `${name}'s TUI did not open: ${reason}.`,
              hint: `\`regent show ${name}\` shows what became of its first Message. Send it a Message, then run \`regent attach ${name}\` again.`,
              replacedBecause: "Another attach failed.",
            });
            yield* stage([attachEnded(row, reason), ...failed]);
            return released;
          }),
      ),
      // A shared attach's headless process runs: the layout opens the TUI on its endpoint.
      [Decisions.ATTACH_SERVED]: command(AttachServed, ({ threadId, payload }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          const row = yield* attachmentById(threadId, payload.attachId);
          if (row?.shared !== 1 || row.endpoint !== null) return {};
          yield* stage([newEvent(AttachServing, { endpoint: payload.endpoint })]);
          return {
            effects: [
              ...(row.here === 1 ? [] : [openEffect(payload.attachId)]),
              openTimeout(payload.attachId),
            ],
          } satisfies Decision;
        }),
      ),
      // Ctrl-C in the waiting wrapper (#501): the yield interrupts the turn now. One not yet
      // running finds the word when it starts.
      [ATTACH_HURRY]: command(AttachHurry, ({ commandId, threadId, payload }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          const s = yield* snapshotById(threadId, payload.attachId);
          if (s?.attachRow.status !== "handoff" || Phase.closing(s)) return {};
          return { effects: [yieldSignal(commandId, s.attachRow.attach_id, "now")] };
        }),
      ),
      // The waiting wrapper's pane closed (#501). While the handoff is under way, the attach
      // closes as `regent detach` closes it then. Once it is over, no TUI will start: the wrapper
      // that would start it is gone, so the Thread resumes headless now.
      [ATTACH_CANCEL]: command(AttachCancel, ({ commandId, threadId, payload }, { now }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          const s = yield* snapshotById(threadId, payload.attachId);
          if (s === undefined || s.attachRow.status === "running" || Phase.claimed(s)) return {};
          const row = s.attachRow;
          if (row.status === "opening") {
            return yield* detach(kit, commandId, now, s, "its pane closed before its TUI started");
          }
          if (Phase.closing(s)) return {};
          yield* stage([newEvent(AttachClosing, { requestedBy: "human" })]);
          return { effects: standDown(commandId, s) };
        }),
      ),
      [ATTACH_WRAPPER_READY]: command(AttachWrapperReady, ({ threadId, payload }) =>
        Effect.gen(function* () {
          const { row, snapshot } = yield* wrapperAttachment(threadId, payload, false);
          if (row.status !== "opening" || Phase.claimed(snapshot)) {
            return yield* reject("Another wrapper already took this attach.");
          }
          const thread = (yield* threadById(row.thread_id))!;
          const attach = attachOf(thread.harness);
          if (!Phase.claimable(snapshot)) {
            return yield* reject("The headless process has not served this attach yet.");
          }
          const role = threadLaunchSettings(options, thread);
          // A session with no turn that the harness does not hold yet (a Thread born by this
          // attach) is created by the TUI; any other is resumed.
          const newSession =
            attach?.newSessionRef !== undefined &&
            (yield* sql`
              SELECT 1 FROM turns
              WHERE thread_id = ${row.thread_id} AND session_ref = ${thread.session_ref}
              LIMIT 1
            `).length === 0 &&
            (attach.sessionExists === undefined ||
              !(yield* attach.sessionExists({
                cwd: thread.cwd,
                sessionRef: thread.session_ref!,
                env: threadEnv(role.env),
              })));
          const launch = attach?.command({
            cwd: thread.cwd,
            model: thread.model ?? undefined,
            ...(thread.effort === null ? {} : { effort: thread.effort }),
            permissionMode: thread.permission_mode,
            sessionRef: thread.session_ref!,
            ...(newSession ? { newSession } : {}),
            launchArgs: role.args,
            ...(row.endpoint === null ? {} : { endpoint: row.endpoint }),
          });
          if (launch === undefined) return yield* reject(`Regent cannot attach ${thread.harness}.`);
          const holder = {
            pid: payload.pid,
            processStart: payload.processStart,
            tokenHash: hashToken(payload.token),
          };
          yield* stage([
            // A shared attach's row holds the wrapper instead of the lease.
            ...(row.shared === 1 ? [] : [attachedLease(row.attach_id, holder)]),
            newEvent(AttachReady, {
              block: payload.block ?? null,
              root,
              ...(row.shared === 1 ? holder : {}),
            }),
          ]);
          return {
            result: {
              // Found here, on the Thread's PATH, not on the pane's, which may be Rex's bare one
              // (#214).
              command: resolveLaunchCommand(launch.command, role.env),
              args: launch.args,
              cwd: thread.cwd,
            },
          } satisfies Decision<WrapperLaunch>;
        }),
      ),
      [ATTACH_STARTED]: command(AttachStarted, ({ commandId, threadId, payload }) =>
        Effect.gen(function* () {
          const { row, tokenHash } = yield* wrapperAttachment(threadId, payload);
          if (row.status === "running") return {};
          const running = newEvent(AttachRunning, {
            pid: payload.pid,
            processStart: payload.processStart,
          });
          const failureResolved = yield* resolveAttention(
            sql,
            { threadId: row.thread_id, kinds: ["attach-failed"] },
            "Its TUI opened.",
          );
          // The user's own attach reads what the Thread sent them, now that its TUI is open (#784).
          const read =
            row.requested_by === "human" ? yield* readMessagesFrom(sql, row.thread_id) : [];
          // A shared attach has no adapter of its own to wait for: the headless process keeps
          // delivering.
          const started = [watchEffect(row.attach_id), ...showEffect(row)];
          if (row.shared === 1) {
            yield* stage([running, ...failureResolved, ...read]);
            return { effects: started };
          }
          yield* stage([
            attachedLease(row.attach_id, {
              pid: payload.pid,
              processStart: payload.processStart,
              tokenHash,
            }),
            running,
            ...failureResolved,
            ...read,
          ]);
          // The adapter can register before the start is recorded. This is the attach's first
          // go-live, so nothing is under way.
          if (row.adapter === null) return { effects: started };
          return {
            effects: [...started, ...(yield* onceLive(commandId, row, "attach-started-live"))],
          };
        }),
      ),
      [ATTACH_EXITED]: command(AttachExited, ({ commandId, threadId, payload }, { now }) =>
        Effect.gen(function* () {
          const { snapshot } = yield* wrapperAttachment(threadId, payload);
          const how =
            payload.signal != null
              ? `was killed by ${payload.signal}`
              : `exited with code ${payload.code ?? "unknown"}`;
          return yield* detach(kit, commandId, now, snapshot, `the TUI ${how}`);
        }),
      ),
      [ATTACH_ABORT]: command(AttachAbort, ({ commandId, threadId, payload }, { now }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          const s = yield* snapshotById(threadId, payload.attachId);
          if (s === undefined) return {};
          const row = s.attachRow;
          if (payload.ifUnclaimed === true) {
            // The wrapper's exit report ends it, or the watch when the wrapper is gone first.
            if (Phase.claimed(s)) {
              return { effects: [watchEffect(row.attach_id)] } satisfies Decision;
            }
            // The layout's wrapper joined, and waits in its pane for the handoff (#501).
            if (row.status === "handoff" && row.here === 1) return {};
          }
          // Only a layout's failure reaches an attach still handing off: the layout runs before the
          // yield (#501). The yield stands down if it can; the handoff's end fails the attach.
          if (row.status === "handoff") {
            if (Phase.waits(s)) {
              // No handoff has begun: the Thread never left headless.
              const thread = (yield* threadById(threadId))!;
              const failed = yield* layoutFailure(commandId, now, row, thread, payload.reason);
              yield* stage([attachEnded(row, payload.reason), ...failed]);
              return {};
            }
            if (row.layout_failed !== null) return {};
            yield* stage([newEvent(AttachLayoutFailed, { reason: payload.reason })]);
            return { effects: [yieldSignal(commandId, row.attach_id, "stand-down")] };
          }
          if (payload.layoutFailed !== true) {
            return yield* detach(kit, commandId, now, s, payload.reason);
          }
          const thread = (yield* threadById(threadId))!;
          const failed = yield* layoutFailure(commandId, now, row, thread, payload.reason);
          const detached = yield* detach(kit, commandId, now, s, payload.reason);
          yield* stage(failed);
          return detached;
        }),
      ),
      [ADAPTER_LIVE]: command(AdapterLive, ({ commandId, threadId, payload }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          const row = yield* attachmentById(threadId, payload.attachId);
          if (row === undefined) return {};
          yield* stage([newEvent(AttachAdapter, { connection: payload.connection })]);
          if (row.status !== "running") return {};
          // What the adapter's dropped connection lost goes back to the inbox, ahead of what
          // arrived since, and out again through this connection (#650).
          const lost =
            payload.lost === undefined
              ? undefined
              : yield* moves.move("input-dropped", payload.lost);
          if (lost !== undefined) yield* stage(lost.events);
          const settled = lost !== undefined && lost.deliveryIds.size > 0;
          if (row.adapter !== null && !settled) return {};
          // This adapter may take over from one that left mid-turn (a pi session switch), whose
          // steer can still be under way (#284).
          return {
            effects: yield* onceLive(
              commandId,
              row,
              payload.lost === undefined ? "adapter-live" : "adapter-reconnected",
            ),
          };
        }),
      ),
      [ADAPTER_GONE]: command(AdapterGone, ({ threadId, payload }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          const row = yield* attachmentById(threadId, payload.attachId);
          if (row?.adapter !== payload.connection) return {};
          yield* stage([newEvent(AttachAdapter, { connection: null })]);
          return {};
        }),
      ),
    },
    // An attach waiting for its workspace (#581) goes on once the workspace settles. Only such an
    // attach waits when a workspace settles: a Thread is attached only while live, and its
    // workspace is made only at its birth or its unarchive.
    reactions: [WorkspaceReady, WorkspaceFailed].map((definition) =>
      reaction(definition, (event) =>
        Effect.gen(function* () {
          const threadId = event.payload.threadId;
          const s = yield* phases.snapshot(threadId);
          if (s === undefined || !Phase.waits(s) || Phase.closing(s)) return [];
          const row = s.attachRow;
          // A shared attach's layout opens once its process serves (`attach.served`).
          const open =
            definition === WorkspaceReady && row.here === 0 && row.shared === 0
              ? [{ ...openEffect(row.attach_id), threadId }]
              : [];
          return [
            ...open,
            {
              id: `effect:after-workspace:${row.attach_id}`,
              type: ATTACH_AFTER_START_EFFECT,
              payload: { attachId: row.attach_id },
              threadId,
            },
          ] satisfies ReadonlyArray<NewEffect>;
        }),
      ),
    ),
    projectors: [
      projector(AttachRequested, (event) => {
        const p = event.payload;
        const shared = p.shared === true;
        return sql`
          INSERT INTO attachments (
            thread_id, attach_id, status, cut_turn_id, created_at, shared, requested_by, origin,
            focus, here, hook, awaiting_session, layout, show_in_apps
          )
          VALUES (
            ${event.threadId!}, ${p.attachId}, ${shared ? "opening" : "handoff"}, ${p.cutTurnId},
            ${event.occurredAt}, ${shared ? 1 : 0}, ${p.requestedBy}, ${p.origin},
            ${p.focus ? 1 : 0}, ${p.here ? 1 : 0},
            ${p.hook === undefined ? null : encodePrincipal(p.hook)}, ${p.awaitingSession ? 1 : 0},
            ${p.layout ?? null}, ${p.showInApps === true ? 1 : 0}
          )
        `.pipe(Effect.asVoid);
      }),
      projector(AttachHandingOff, (event) =>
        sql`UPDATE attachments SET awaiting_session = 0 WHERE thread_id = ${event.threadId!}`.pipe(
          Effect.asVoid,
        ),
      ),
      projector(AttachClosing, (event) => {
        const p = event.payload;
        return sql`
          UPDATE attachments SET closing_by = ${p.requestedBy},
            closing_hook = ${p.hook === undefined ? null : encodePrincipal(p.hook)}
          WHERE thread_id = ${event.threadId!}
        `.pipe(Effect.asVoid);
      }),
      projector(AttachLayoutFailed, (event) =>
        sql`
          UPDATE attachments SET layout_failed = ${event.payload.reason}
          WHERE thread_id = ${event.threadId!}
        `.pipe(Effect.asVoid),
      ),
      projector(AttachLayoutOpened, (event) =>
        sql`UPDATE attachments SET layout_opened = 1 WHERE thread_id = ${event.threadId!}`.pipe(
          Effect.asVoid,
        ),
      ),
      projector(AttachHere, (event) =>
        sql`UPDATE attachments SET here = 1 WHERE thread_id = ${event.threadId!}`.pipe(
          Effect.asVoid,
        ),
      ),
      projector(AttachServing, (event) =>
        sql`
          UPDATE attachments SET endpoint = ${event.payload.endpoint}
          WHERE thread_id = ${event.threadId!}
        `.pipe(Effect.asVoid),
      ),
      projector(AttachOpening, (event) => {
        const p = event.payload;
        return sql`
          UPDATE attachments SET status = 'opening', cut_turn_id = ${p.cutTurnId}
          WHERE thread_id = ${event.threadId!}
        `.pipe(Effect.asVoid);
      }),
      projector(AttachReady, (event) => {
        const p = event.payload;
        return sql`
          UPDATE attachments SET block = ${p.block}, token_hash = ${p.tokenHash ?? null},
            pid = ${p.pid ?? null}, process_start = ${p.processStart ?? null},
            root = ${p.root ?? null}
          WHERE thread_id = ${event.threadId!}
        `.pipe(Effect.asVoid);
      }),
      projector(AttachRunning, (event) => {
        const p = event.payload;
        return sql`
          UPDATE attachments SET status = 'running', pid = ${p.pid},
            process_start = ${p.processStart}
          WHERE thread_id = ${event.threadId!}
        `.pipe(Effect.asVoid);
      }),
      projector(AttachAdapter, (event) =>
        sql`
          UPDATE attachments SET adapter = ${event.payload.connection}
          WHERE thread_id = ${event.threadId!}
        `.pipe(Effect.asVoid),
      ),
      projector(AttachContinued, (event) =>
        sql`UPDATE attachments SET continued = 1 WHERE thread_id = ${event.threadId!}`.pipe(
          Effect.asVoid,
        ),
      ),
      projector(AttachEnded, (event) =>
        sql`DELETE FROM attachments WHERE thread_id = ${event.threadId!}`.pipe(Effect.asVoid),
      ),
    ],
    effects: {
      // Replay-safe: the command it asks for checks the attach is still waiting.
      [ATTACH_AFTER_START_EFFECT]: effect(AttachIdPayload, {
        processBound: false,
        outlives: {
          attach: "It is what asked for the handoff, and is still running.",
          archive: ENDS_CLOSED_ATTACH,
        },
        execute: ({ threadId, payload }) =>
          Effect.succeed(
            threadId === undefined
              ? undefined
              : { type: ATTACH_START_SETTLED, threadId, payload: { attachId: payload.attachId } },
          ),
      }),
      // Replay-safe: it runs the layout only while no wrapper has taken the attach. It runs
      // before the yield (#501), so the wrapper it starts waits for the handoff.
      [ATTACH_OPEN_EFFECT]: effect(AttachIdPayload, {
        processBound: false,
        outlives: { archive: ENDS_CLOSED_ATTACH },
        execute: Effect.fn("AttachModule.executeOpen")(function* ({ threadId, payload }) {
          if (threadId === undefined) return;
          const s = yield* snapshotById(threadId, payload.attachId);
          if (s === undefined || s.attachRow.status === "running") return;
          const row = s.attachRow;
          // A called-off attach still opens, for its wrapper to be told to close: ending it first
          // would let a late `--here` start one of its own.
          if (row.layout_failed !== null) return;
          if (Phase.claimed(s)) return;
          const abort = (reason: string, ifUnclaimed = false) => ({
            type: ATTACH_ABORT,
            threadId,
            payload: {
              attachId: payload.attachId,
              reason,
              ...(row.here === 0 ? { layoutFailed: true } : {}),
              ...(ifUnclaimed ? { ifUnclaimed } : {}),
            },
          });
          if (row.here === 0) {
            const thread = (yield* threadById(threadId))!;
            const project = projectOf(thread);
            if (project === undefined) {
              return abort(
                `Project "${thread.project}" is no longer declared, so no layout could open the TUI`,
              );
            }
            const chosen = chooseLayout(thread, project, row.layout);
            // `[layouts]` changed since the attach was asked.
            if ("refused" in chosen) return abort(chosen.refused);
            const asked = {
              requestedBy: row.requested_by,
              origin: row.origin,
              focus: row.focus === 1,
            };
            // An old Rex cannot tell the watch whether the TUI's block is open (#755).
            const opened = yield* Effect.result(
              options.layout.supported.pipe(
                Effect.andThen(
                  options.layout.open(
                    yield* layoutRequest(thread, project, asked),
                    openLayout(chosen.chosen),
                  ),
                ),
              ),
            );
            if (opened._tag === "Success") {
              return { type: ATTACH_LAYOUT_RAN, threadId, payload: { attachId: payload.attachId } };
            }
            // A wrapper may have claimed it while the layout ran. As before #606, only the lease is
            // read again: a shared attach is judged by its row as read before the layout. The
            // abort decides again, as one can claim it after this read too (#521).
            const lease = yield* readModel.lease(threadId);
            if (!Phase.claimed({ ...s, lease })) return abort(opened.failure.message, true);
          }
        }),
      }),
      // Replay-safe: it reads the attach first. Enqueued with the open effect, so the layout and
      // the wait for its `--here` share one timeout. A wrapper can claim the attach between this
      // read and the abort, so the abort decides that (#521).
      [ATTACH_OPEN_TIMEOUT_EFFECT]: effect(AttachIdPayload, {
        processBound: false,
        outlives: { archive: ENDS_CLOSED_ATTACH },
        execute: Effect.fn("AttachModule.executeOpenTimeout")(function* ({ threadId, payload }) {
          if (threadId === undefined) return;
          const row = yield* attachmentById(threadId, payload.attachId);
          // The handoff's end arms the timer again for an attach still handing off.
          if (row === undefined || row.status !== "opening") return;
          const within = Duration.format(OPEN_TIMEOUT);
          return {
            type: ATTACH_ABORT,
            threadId,
            payload: {
              attachId: payload.attachId,
              reason:
                row.here === 1
                  ? `regent attach --here did not start the TUI within ${within}`
                  : `the layout did not start the TUI within ${within}`,
              ...(row.here === 0 ? { layoutFailed: true } : {}),
              ifUnclaimed: true,
            },
          };
        }),
      }),
      // Closing a Rex block hangs up its processes and then kills them, wrapper included, so the
      // wrapper's exit report can be lost: a TUI seen gone on two runs in a row detaches its
      // Thread (#1: "the wrapper's exit report, or a dead pid"). Two runs leave the wrapper's own
      // report, which carries the exit code, time to arrive first.
      [ATTACH_WATCH_EFFECT]: effect(WatchPayload, {
        processBound: false,
        outlives: { archive: ENDS_CLOSED_ATTACH },
        execute: Effect.fn("AttachModule.executeWatch")(
          function* ({ threadId, payload }) {
            if (threadId === undefined) return;
            const s = yield* snapshotById(threadId, payload.attachId);
            // An attach that is over has no block to watch.
            if (s === undefined) return yield* blockWatch.forget(payload.attachId);
            // Before its TUI runs, a claimed attach's lease holds its wrapper's pid.
            if (s.attachRow.status === "handoff") return;
            const running = s.attachRow.status === "running";
            const watched = Phase.watchedProcess(s);
            if (
              watched === undefined ||
              (yield* verifyProcess(watched.pid, watched.processStart))
            ) {
              const block = yield* blockState(s);
              if (block === "closed") return blockClosed(threadId, s.attachRow.attach_id);
              if (block !== "open") {
                yield* Effect.logWarning(
                  "Rex could not say whether an attached TUI's block is open",
                  { threadId, block: s.attachRow.block, detail: block.failed },
                );
                if (payload.rexFailed !== true) {
                  return {
                    type: ATTACH_WATCH_REX_FAILED,
                    threadId,
                    payload: { attachId: s.attachRow.attach_id, detail: block.failed },
                  };
                }
              }
              if (payload.missed) return again(PID_WATCH_INTERVAL, { ...payload, missed: false });
              let verified = yield* Clock.currentTimeMillis;
              return {
                ...again(PID_WATCH_INTERVAL),
                stillQuiet: Effect.fn("AttachModule.stillQuiet")(function* (dirty: boolean) {
                  // A command can replace the wrapper with its TUI or close the attach.
                  if (dirty) {
                    const current = yield* snapshotById(threadId, payload.attachId).pipe(
                      Effect.orDie,
                    );
                    if (
                      current === undefined ||
                      current.attachRow.status !== s.attachRow.status ||
                      current.attachRow.block !== s.attachRow.block ||
                      Phase.closing(current) !== Phase.closing(s)
                    )
                      return false;
                    const owner = Phase.watchedProcess(current);
                    if (
                      owner?.pid !== watched?.pid ||
                      owner?.processStart !== watched?.processStart
                    )
                      return false;
                  }
                  if (
                    s.attachRow.block &&
                    Phase.closesWithBlock(s) &&
                    !blockWatch.quiet(s.attachRow.block) &&
                    !payload.rexFailed
                  )
                    return false;
                  if (watched === undefined) return true;
                  const now = yield* Clock.currentTimeMillis;
                  if (now - verified < 30_000) return pidExists(watched.pid);
                  verified = now;
                  return yield* verifyProcess(watched.pid, watched.processStart);
                }),
              };
            }
            if (!payload.missed) return again(PID_WATCH_INTERVAL, { ...payload, missed: true });
            // The abort ends the attach, and this watch with it: its block is watched no more.
            yield* blockWatch.forget(payload.attachId);
            return {
              type: ATTACH_ABORT,
              threadId,
              payload: {
                attachId: payload.attachId,
                reason: running
                  ? `the TUI (pid ${watched.pid}) is gone, and its wrapper reported no exit`
                  : `the wrapper (pid ${watched.pid}) is gone, and reported no TUI`,
              },
            };
          },
          // A watch that failed would stop for good after its retries: watch on.
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not check an attached TUI's pid", {
              cause: Cause.pretty(cause),
            }).pipe(Effect.as(again(PID_WATCH_INTERVAL))),
          ),
        ),
      }),
      // A block the human closed cannot be focused, and needs no attention item: the attach's
      // watch closes its TUI, and the CLI told whoever asked (#493).
      [ATTACH_FOCUS_EFFECT]: effect(
        Schema.Struct({ block: Schema.String, origin: Schema.optionalKey(Schema.String) }),
        {
          processBound: false,
          execute: ({ payload }): Effect.Effect<void, LayoutFailed> =>
            options.layout.focus(payload.block, payload.origin).pipe(
              Effect.catch((error) =>
                options.layout.blockOpen(payload.block).pipe(
                  Effect.orElseSucceed(() => true),
                  Effect.flatMap((open) => (open ? Effect.fail(error) : Effect.void)),
                ),
              ),
            ),
        },
      ),
      // Replay-safe: an app that shows the tab already shows it again. A block the human closed
      // since has no tab to show, which `show` logs.
      [ATTACH_SHOW_EFFECT]: effect(Schema.Struct({ block: Schema.String }), {
        processBound: false,
        execute: ({ payload }) => options.layout.show(payload.block),
      }),
    },
    queries: {
      // Refuses what `thread.attach` refuses, and an attached Thread whose project is gone, for
      // which there is no request to show.
      // The wrapper that took the attach gets the Thread's launch environment (#497): the one its
      // headless process gets, so the pane's PATH, which may be Rex's, never decides.
      [ATTACH_LAUNCH_ENV]: query(AttachLaunchEnv, ({ threadId, attachId, token }) =>
        Effect.gen(function* () {
          const { row } = yield* wrapperAttachment(threadId, { attachId, token });
          const thread = (yield* threadById(row.thread_id))!;
          const role = threadLaunchSettings(options, thread);
          // The Thread's effort, for a harness whose TUI takes it from its env, beats the role's (#808).
          const env = withAttachEffort(
            options.harnesses.get(thread.harness),
            thread.effort,
            role.env,
          );
          return { env: threadEnv(env), roleNames: Object.keys(env) };
        }),
      ),
      [ATTACH_DRY_RUN]: query(AttachDryRun, ({ threadId, ...payload }, { hook }) =>
        Effect.gen(function* () {
          const thread = yield* attachTarget(threadId);
          const asked = yield* askFor(yield* askedBy(payload, hook), payload);
          const current = (yield* phases.snapshot(threadId))?.attachRow;
          const project =
            current === undefined
              ? (yield* attachable(thread, projectOf(thread))).project
              : projectOf(thread);
          if (project === undefined) return yield* reject(undeclared(thread));
          const again = current === undefined ? undefined : againOutcome(current, asked.focus);
          const chosen = chooseLayout(thread, project, payload.layout ?? null);
          if ("refused" in chosen) return yield* reject(chosen.refused);
          return {
            thread: qualifiedName(thread),
            layout: chosen.chosen,
            request: yield* layoutRequest(thread, project, asked),
            ...(again === undefined
              ? {}
              : {
                  instead: {
                    outcome: again.outcome,
                    ...(again.block === null ? {} : { block: again.block }),
                  },
                }),
          };
        }),
      ),
    },
    streams: {
      [ATTACH_CLAIMABLE]: stream(AttachClaimable, ({ threadId, attachId }) =>
        Effect.gen(function* () {
          type Claimable = typeof AttachClaimable.event.Type;
          const ready: Claimable = { state: "claimable" };
          // Subscribe before reading, so a change between the two is not missed.
          const committed = yield* engine.subscribe;
          const claimable = (s: Phase.AttachSnapshot | undefined) =>
            s !== undefined && Phase.claimable(s);
          const now = yield* snapshotById(threadId, attachId);
          if (now === undefined) {
            return Stream.make<Array<Claimable>>({
              state: "ended",
              detail: "it is over: the Thread was detached or attached again",
            });
          }
          if (claimable(now)) return Stream.make(ready);
          return committed.pipe(
            Stream.filter((event) => event.threadId === threadId),
            Stream.mapEffect((event): Effect.Effect<Claimable | undefined> =>
              isEvent(AttachEnded, event)
                ? Effect.succeed({ state: "ended", detail: event.payload.detail })
                : snapshotById(threadId, attachId).pipe(
                    Effect.orDie,
                    Effect.map((s) => (claimable(s) ? ready : undefined)),
                  ),
            ),
            Stream.filter((state) => state !== undefined),
            Stream.take(1),
          );
        }),
      ),
      // `regent attach` waits here for its layout (#534). A failure's attach-failed item is raised
      // with the attach's end, or, during a handoff, after the layout failure the row records.
      [ATTACH_OPENED]: stream(AttachOpened, ({ threadId, attachId }) =>
        Effect.gen(function* () {
          type Outcome = typeof AttachOpened.event.Type;
          // Subscribe before reading, so a change between the two is not missed.
          const committed = yield* engine.subscribe;
          const over = Effect.fn("AttachModule.openedOver")(function* (detail: string | undefined) {
            const failed = (yield* sql<{ readonly summary: string; readonly hint: string }>`
              SELECT summary, hint FROM attention_items
              WHERE cause_key = ${`attach-failed:${threadId}:${attachId}`}
            `)[0];
            return failed !== undefined
              ? ({ state: "failed", summary: failed.summary, hint: failed.hint } satisfies Outcome)
              : ({
                  state: "ended",
                  detail: detail ?? "it is over: the Thread was detached or attached again",
                } satisfies Outcome);
          });
          const outcome = Effect.fn("AttachModule.openedOutcome")(function* (
            s: Phase.AttachSnapshot | undefined,
          ) {
            if (s === undefined) return yield* over(undefined);
            const row = s.attachRow;
            if (row.layout_failed !== null) {
              const thread = (yield* threadById(threadId))!;
              return {
                state: "failed",
                ...layoutFailedItem(thread, row.layout_failed, row.layout),
              } satisfies Outcome;
            }
            return Phase.opened(s) ? ({ state: "opened" } satisfies Outcome) : undefined;
          });
          const now = yield* outcome(yield* snapshotById(threadId, attachId));
          if (now !== undefined) return Stream.make(now);
          return committed.pipe(
            Stream.filter((event) => event.threadId === threadId),
            Stream.mapEffect((event): Effect.Effect<Outcome | undefined> =>
              (isEvent(AttachEnded, event) && event.payload.attach.id === attachId
                ? over(event.payload.detail)
                : snapshotById(threadId, attachId).pipe(Effect.flatMap(outcome))
              ).pipe(Effect.orDie),
            ),
            Stream.filter((state) => state !== undefined),
            Stream.take(1),
          );
        }),
      ),
      // A running wrapper listens here for `regent detach`'s close (#177).
      [ATTACH_INSTRUCTIONS]: stream(AttachInstructions, ({ threadId, attachId, token }) =>
        Effect.gen(function* () {
          type Instruction = typeof AttachInstructions.event.Type;
          // Subscribe before reading, so a change between the two is not missed.
          const committed = yield* engine.subscribe;
          yield* wrapperAttachment(threadId, { attachId, token });
          const next = (s: Phase.AttachSnapshot | undefined): Instruction | undefined =>
            s === undefined
              ? { instruction: "over" }
              : Phase.closing(s)
                ? { instruction: "close" }
                : undefined;
          const now = next(yield* snapshotById(threadId, attachId));
          if (now !== undefined) return Stream.make(now);
          return committed.pipe(
            Stream.filter(
              (event) =>
                event.threadId === threadId &&
                (isEvent(AttachClosing, event) || isEvent(AttachEnded, event)),
            ),
            Stream.mapEffect((event) =>
              isEvent(AttachEnded, event)
                ? Effect.succeed<Instruction | undefined>({ instruction: "over" })
                : snapshotById(threadId, attachId).pipe(Effect.orDie, Effect.map(next)),
            ),
            Stream.filter((instruction) => instruction !== undefined),
            Stream.take(1),
          );
        }),
      ),
      // The adapter of an attached Thread's TUI registers here, and gets its deliveries.
      [ADAPTER_DELIVERIES]: stream(
        AdapterDeliveries,
        (input) =>
          Effect.gen(function* () {
            const thread = yield* authenticateAgent(sql, input.from);
            const row = (yield* phases.snapshot(thread.thread_id))?.attachRow;
            if (row === undefined) {
              return yield* reject(
                `${qualifiedName(thread)} is not attached, so its adapter gets no deliveries.`,
              );
            }
            const { frames, lost } = yield* options.adapters.register(
              thread.thread_id,
              input.pushed,
            );
            const connection = SecureRandom.uuidV4Unsafe();
            const report = (type: string, reported: { readonly lost?: ReadonlyArray<string> }) =>
              engine
                .dispatch({
                  commandId: `${type}:${connection}`,
                  type,
                  threadId: thread.thread_id,
                  payload: { attachId: row.attach_id, connection, ...reported },
                })
                .pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("An adapter registration was not recorded", {
                      threadId: thread.thread_id,
                      cause: String(cause),
                    }),
                  ),
                );
            yield* Effect.addFinalizer(() => report(ADAPTER_GONE, {}));
            yield* report(ADAPTER_LIVE, lost === undefined ? {} : { lost });
            return frames;
          }),
        // The hub's unbounded queue waits for the reader instead of dropping: a delivery dropped
        // here would stay `sent` with nothing to finish it (#107). It grows only by the frames
        // pushed while the reader stalls, as t3code's live buffers do (`ws.ts:3812`, 73c1866).
        { boundsItself: true },
      ),
    },
  };
});
