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
 * A Claude or pi Thread with no session yet (`regent new --attach`, or a `pre-start` hook's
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
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import type { AdapterHub } from "../adapters/AdapterHub.ts";
import { type AgentThread, authenticateAgent } from "../adapters/agentIdentity.ts";
import { supersedeApprovals } from "../approvals/approvals.ts";
import { openAttention, resolveAttention } from "../attention/attention.ts";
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
import * as Inbox from "../headless/inbox.ts";
import { commandOperation, NoResult } from "../engine/Operation.ts";
import { encodePrincipal } from "./detach.ts";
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
import { HOOK_RUN_EFFECT } from "../hooks/HookRuns.ts";
import {
  WORKSPACE_CREATE_EFFECT,
  WORKSPACE_RESTORE_EFFECT,
  WorkspaceFailed,
  WorkspaceReady,
} from "../workspaces/workspaces.ts";
import { REQUEST_STALL_WATCH_EFFECT } from "../requests/requests.ts";
import { resolveLaunchCommand } from "../harness/executable.ts";
import { threadEnv } from "../headless/launchEnv.ts";
import { threadLaunchSettings } from "../roles/Roles.ts";
import { isSameProcess } from "../headless/processIdentity.ts";
import { entryFile } from "../regentFiles.ts";
import { PINNED_BUILD } from "../protocol.ts";
import { unsettle } from "../threads/unsettled.ts";
import { refuseUnlessDescendant } from "../threads/tree.ts";
import { attachedAgentBlock } from "./agentAttach.ts";
import type { PermissionMode } from "../threads/vocabulary.ts";
import {
  AttachAdapter,
  AttachClosing,
  AttachEnded,
  attachEnded,
  closeTui,
  endWaiting,
  detach,
} from "./detach.ts";
import {
  decodeLayout,
  type LayoutExecutor,
  type LayoutFailed,
  type LayoutRequest,
  NO_PROJECT_REX_SESSION,
  projectFor,
  requestProject,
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
/** Gives up an attach that no wrapper has claimed `OPEN_TIMEOUT` after it began to open. */
const ATTACH_OPEN_TIMEOUT_EFFECT = "attach.open-timeout";
/** Watches a claimed attach's pid, every `PID_WATCH_INTERVAL`, until the attach ends. */
const ATTACH_WATCH_EFFECT = "attach.watch";
/** At daemon start, watches every claimed attach, including one an older build left unwatched. */
const ATTACH_WATCH_ALL = "attach.watch-all";
/** The watch found a running attach's Rex block closed while its TUI runs on (#493). */
const ATTACH_BLOCK_CLOSED = "attach.block-closed";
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
const WatchPayload = Schema.Struct({ attachId: Schema.String, missed: Schema.Boolean });
const AttachWatchAll = commandOperation(ATTACH_WATCH_ALL, {
  payload: Schema.Struct({}),
  result: NoResult,
});
const AttachBlockClosed = commandOperation(ATTACH_BLOCK_CLOSED, {
  payload: AttachIdPayload,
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
const standDown = (commandId: string, row: Decisions.AttachmentRow): ReadonlyArray<NewEffect> =>
  row.status === "handoff" && row.awaiting_session === 0 && row.here === 1
    ? [yieldSignal(commandId, row.attach_id, "stand-down")]
    : [];

/** `again`: the watch after the first ended, which needs an id of its own. */
const watchEffect = (attachId: string, threadId?: string, again?: "closing"): NewEffect => ({
  id: `effect:watch:${attachId}${again === undefined ? "" : `:${again}`}`,
  type: ATTACH_WATCH_EFFECT,
  payload: { attachId, missed: false },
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
/** The adapter of an attached Thread registered, or went away. */
const AdapterLive = commandOperation(ADAPTER_LIVE, { payload: AdapterPayload, result: NoResult });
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
const againOutcome = (current: Decisions.AttachmentRow, focus: boolean) => {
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
  const kit = { decisions, inbox, continuations };
  // `anyAttachment`, not `attachment`: this module runs shared attaches (Codex) too.
  const { readModel, threadById, anyAttachment } = decisions;
  /**
   * `regent attach <id> --here` as a layout runs it. A layout starts it from a Rex block, whose
   * env is not the daemon's, so the state and config directories are passed on, and a test's
   * pinned build.
   */
  const hereCommand = (threadId: string) => [
    "/usr/bin/env",
    `REGENT_STATE_DIR=${NodePath.dirname(socketPath)}`,
    `REGENT_CONFIG_DIR=${options.configDir}`,
    ...(PINNED_BUILD === undefined ? [] : [`REGENT_BUILD=${PINNED_BUILD}`]),
    process.execPath,
    REGENT_BIN,
    "attach",
    threadId,
    "--here",
  ];

  /**
   * Whether a wrapper has already claimed the attach with its token. Until the handoff, the
   * lease is the headless process's, which claims nothing.
   */
  const isTaken = (row: Decisions.AttachmentRow) =>
    row.shared === 1
      ? Effect.succeed(row.token_hash !== null)
      : readModel
          .lease(row.thread_id)
          .pipe(
            Effect.map((lease) => lease?.generation === row.attach_id && lease.token_hash !== null),
          );

  /**
   * The project a Thread belongs to, from the config as it is now: null outside any project
   * (ADR-0016), undefined when its project is no longer declared.
   */
  const projectOf = (thread: Decisions.ThreadRow) =>
    projectFor(Config.load(options.configDir), thread.project);

  const describe = (row: Decisions.ThreadRow) => `${row.project}/${row.name}`;

  /** How a harness attaches, when regent can attach it: it knows how, and runs the harness. */
  const attachOf = (harness: string) => options.harnesses.runnable(harness)?.definition.attach;

  /** What the TUI launch needs from the Thread record. */
  const launchSettings = (threadId: string) =>
    sql<{
      readonly cwd: string;
      readonly model: string | null;
      readonly permission_mode: PermissionMode;
      readonly launch: string | null;
      readonly project: string;
      readonly role: string | null;
    }>`
      SELECT cwd, model, permission_mode, launch, project, role FROM threads
      WHERE thread_id = ${threadId}
    `.pipe(Effect.map((rows) => rows[0]!));

  const attachmentById = (threadId: string, attachId: string) =>
    anyAttachment(threadId).pipe(
      Effect.map((row) => (row?.attach_id === attachId ? row : undefined)),
    );

  /**
   * Whether Rex has closed the block a running attach's TUI runs in, which only Rex knows: a
   * close in the Rex app hangs up nothing for about a minute (#493). False while it is already
   * closing, for a block regent does not know, and when Rex cannot say.
   */
  const blockClosed = (row: Decisions.AttachmentRow) =>
    row.block === null || row.closing_by !== null
      ? Effect.succeed(false)
      : options.layout.blockOpen(row.block).pipe(
          Effect.map((open) => !open),
          Effect.orElseSucceed(() => false),
        );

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
    const row = yield* attachmentById(threadId, report.attachId);
    if (row === undefined) {
      return yield* reject("This attach is over: the Thread was detached or attached again.");
    }
    // A shared attach holds no lease: its row keeps the wrapper's token.
    if (row.shared === 1) {
      if (taken && row.token_hash !== hashToken(report.token)) {
        return yield* reject("The wrapper's token does not belong to this attach.");
      }
      return { row, tokenHash: row.token_hash };
    }
    const lease = yield* readModel.lease(threadId);
    if (lease?.generation !== report.attachId) {
      return yield* reject("This attach does not hold the Thread's lease.");
    }
    if (taken && lease.token_hash !== hashToken(report.token)) {
      return yield* reject("The wrapper's token does not belong to this attach.");
    }
    return { row, tokenHash: lease.token_hash };
  });

  /**
   * Work that waits for the live adapter of a running attach: a continuation for the turn the
   * attach cut off, or else the Messages waiting in the inbox. The caller has staged the running
   * attach and its adapter.
   */
  const onceLive = Effect.fn("AttachModule.onceLive")(function* (
    commandId: string,
    row: Decisions.AttachmentRow,
    intent: Inbox.DeliverIntent,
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
    // A TUI regent can't steer gets nothing while its turn runs, as a send to it waits: Claude
    // Code would take a push into that turn, not run it as the next (#553). The turn's end
    // delivers what waits. An adapter reconnecting after a daemon restart lands here mid-turn.
    // A Stop lost while the daemon was down leaves the turn open: recovery reads its end from the
    // transcript, and that end delivers (`../headless/attachedRecovery.ts`, #560).
    // Nor does it get a delivery while one is under way, though the adapter takes over: what it
    // was handed may not be settled yet, as after a daemon restart, whose check of the TUI
    // settles it and delivers what waits (`../headless/attachedRecovery.ts`, #633).
    const thread = yield* threadById(row.thread_id);
    const steers = options.harnesses.get(thread?.harness ?? "")?.steersWhileAttached === true;
    const waitsForTurnEnd = !steers && (yield* readModel.openTurn(row.thread_id)) !== undefined;
    const next = waitsForTurnEnd
      ? { events: [], effects: [] }
      : yield* inbox.deliver(commandId, row.thread_id, steers ? intent : {});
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
   * The agent attach rule (#160): its descendants, and the Threads it created (#593), while it is
   * attached itself. The agent's own block is the origin, whatever its shell named.
   */
  const authorizeAgentAttach = Effect.fn("AttachModule.authorizeAgentAttach")(function* (
    agent: AgentThread,
    target: Decisions.ThreadRow,
  ) {
    yield* refuseUnlessDescendant(sql, agent, target, "attach");
    return yield* attachedAgentBlock(sql, agent, describe(target));
  });

  /** Who asks for an attach of `target`, from which origin, and whether it takes focus. */
  const askFor = Effect.fn("AttachModule.askFor")(function* (
    asker: Effect.Success<ReturnType<typeof askedBy>>,
    payload: AttachAsk,
    target: Decisions.ThreadRow,
  ) {
    const origin =
      asker.agent === undefined
        ? (payload.origin ?? null)
        : yield* authorizeAgentAttach(asker.agent, target);
    return { requestedBy: asker.requestedBy, origin, focus: asker.focus } satisfies Asked;
  });

  const attachTarget = Effect.fn("AttachModule.attachTarget")(function* (threadId: string) {
    const thread = yield* threadById(threadId);
    if (thread === undefined) return yield* reject(`No Thread has id ${threadId}.`);
    if (thread.archived_at !== null) {
      return yield* reject(`Thread ${describe(thread)} is archived and cannot be attached.`);
    }
    return thread;
  });

  const undeclared = (thread: Decisions.ThreadRow) =>
    `Project "${thread.project}" is not declared, or its file is invalid, so Regent does not know its Rex session. Check ${options.configDir}/projects/${thread.project}.toml.`;

  /** Whether the Thread's isolated workspace is still being made, or made again (#581, #566). */
  const workspaceCreating = Effect.fn("AttachModule.workspaceCreating")(function* (
    threadId: string,
  ) {
    const rows = yield* sql<{ readonly workspace_state: string | null }>`
      SELECT workspace_state FROM threads WHERE thread_id = ${threadId}
    `;
    return rows[0]?.workspace_state === "creating";
  });

  /**
   * Whether a Thread not yet attached can be. A Thread with no session can when its TUI creates
   * one regent names (it is born in the TUI), or when its headless start is pending: the attach
   * then waits for the session that start makes (#363). A shared attach (Codex) joins any session
   * the process makes.
   */
  const attachable = Effect.fn("AttachModule.attachable")(function* (
    thread: Decisions.ThreadRow,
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
        `${describe(thread)} has no harness session yet. Send it a first Message, then attach.`,
      );
    }
    const lease = yield* readModel.lease(thread.thread_id);
    if (lease !== undefined && lease.holder_kind !== "headless") {
      return yield* reject(
        `${describe(thread)}'s lease is held by a ${lease.holder_kind} process (pid ${lease.pid}), so it cannot be attached now.`,
      );
    }
    return { attach, project, lease, awaitingSession };
  });

  /**
   * Begins an attach's handoff: stages `begin`, then asks the headless module to yield the
   * Thread's process. Deliveries whose effects this cancels go back to the inbox, for the TUI's
   * adapter. The TUI asks the user natively, so pending approvals are superseded (#12). A call blocked
   * on one never reaches a tool boundary, so the yield interrupts at once instead.
   */
  const handOff = Effect.fn("AttachModule.handOff")(function* (
    commandId: string,
    threadId: string,
    attachId: string,
    begin: ReadonlyArray<NewEvent>,
  ) {
    const requeue = (yield* inbox.requeue("attach", { threadId })).events;
    const superseded = yield* supersedeApprovals(sql, threadId);
    yield* stage([...begin, ...superseded, ...requeue]);
    return {
      effects: [
        {
          id: `effect:yield:${commandId}`,
          type: HEADLESS_YIELD_EFFECT,
          payload: { attachId, atToolBoundary: superseded.length === 0 },
        },
      ],
      // A pre-start hook that asked for this attach finishes first (`HooksModule`), the
      // after-start effect that asked for this handoff is still running, and a Request's stall
      // watch and a delayed Message's timer (#388) outlast the handoff.
      cancelPendingEffects: {
        reason: "The Thread is being attached.",
        spareEffectTypes: [
          HOOK_RUN_EFFECT,
          ATTACH_AFTER_START_EFFECT,
          REQUEST_STALL_WATCH_EFFECT,
          Decisions.HEADLESS_RELEASE_EFFECT,
          // A first create (#581) or an unarchive's restore (#566) makes the directory the TUI
          // runs in. An attach waits for either; these spare one an attach did not see begin.
          WORKSPACE_CREATE_EFFECT,
          WORKSPACE_RESTORE_EFFECT,
        ],
      },
    } satisfies Decision;
  });

  /** An `attach-failed` attention item, replacing the Thread's earlier one with its stale error. */
  const attachFailed = Effect.fn("AttachModule.attachFailed")(function* (
    commandId: string,
    now: number,
    row: Decisions.AttachmentRow,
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
  const layoutFailedItem = (thread: Decisions.ThreadRow, reason: string) => {
    const project = projectOf(thread);
    const own = project !== undefined && chosenLayout(thread, project).kind !== "default";
    const name = describe(thread);
    return {
      summary: `${name}'s TUI did not open: ${reason}.`,
      hint: `${own ? "Fix the Thread's layout (its role's or project's `layout`)" : "Run `regent doctor` to check Rex"}, then run \`regent attach ${name}\` again. \`regent attach ${name} --here\` opens it in your terminal meanwhile.`,
    };
  };

  /** The `attach-failed` item for a layout that failed or never started the TUI. */
  const layoutFailure = (
    commandId: string,
    now: number,
    row: Decisions.AttachmentRow,
    thread: Decisions.ThreadRow,
    reason: string,
  ) =>
    attachFailed(commandId, now, row, {
      ...layoutFailedItem(thread, reason),
      replacedBecause: "The layout failed again.",
    });

  /** The session a Thread born in its TUI starts: the harness names it. */
  const bornSession = Effect.fn("AttachModule.bornSession")(function* (
    threadId: string,
    newSessionRef: NonNullable<HarnessAttach["newSessionRef"]>,
    at: number,
  ) {
    const settings = yield* launchSettings(threadId);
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

  /** The layout an attach runs: a role's wins over the project's (#44, story 91). */
  const chosenLayout = (
    thread: Decisions.ThreadRow,
    project: Config.Project | null,
  ): ChosenLayout => {
    const own = decodeLayout(thread.layout);
    if (own !== undefined) return { kind: "thread", argv: own, role: thread.role };
    if (project !== null && project.layout !== undefined) {
      return { kind: "project", argv: project.layout, file: project.file };
    }
    return { kind: "default" };
  };

  /** What the Thread's layout is told (ADR-0013). */
  const layoutRequest = Effect.fn("AttachModule.layoutRequest")(function* (
    thread: Decisions.ThreadRow,
    project: Config.Project | null,
    asked: Asked,
  ) {
    const parent = (yield* sql<{
      readonly thread_id: string;
      readonly name: string;
      readonly block: string | null;
    }>`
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
      cwd: (yield* launchSettings(thread.thread_id)).cwd,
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
    row: Decisions.AttachmentRow,
    thread: Decisions.ThreadRow,
  ) {
    if (row.requested_by === "human") return `you opened ${describe(thread)}'s TUI`;
    const typed = yield* sql`
      SELECT 1 FROM turns
      WHERE thread_id = ${row.thread_id} AND origin = 'human' AND started_at >= ${row.created_at}
      LIMIT 1
    `;
    return typed.length > 0 ? `you have typed in ${describe(thread)}'s TUI` : undefined;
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
          const watchable = yield* sql<{ readonly thread_id: string; readonly attach_id: string }>`
            SELECT a.thread_id, a.attach_id FROM attachments a
            WHERE a.status = 'running' OR (a.status = 'opening' AND EXISTS (
              SELECT 1 FROM leases l
              WHERE l.thread_id = a.thread_id AND l.generation = a.attach_id
                AND l.token_hash IS NOT NULL
            ))
          `;
          return { effects: watchable.map((row) => watchEffect(row.attach_id, row.thread_id)) };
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
      // for a wrapper that never reports.
      [ATTACH_BLOCK_CLOSED]: command(AttachBlockClosed, ({ threadId, payload }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          const row = yield* attachmentById(threadId, payload.attachId);
          if (row?.status !== "running" || row.closing_by !== null) return {};
          yield* stage([newEvent(AttachClosing, { requestedBy: "human" })]);
          return { effects: [watchEffect(row.attach_id, threadId, "closing")] };
        }),
      ),
      [THREAD_ATTACH]: command(ThreadAttach, ({ commandId, threadId, payload, hook }, { now }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return yield* reject("Attach needs a Thread.");
          const asker = yield* askedBy(payload, hook);
          if (payload.here === true && asker.requestedBy !== "human") {
            return yield* reject(
              "regent attach --here runs a TUI in the caller's terminal, so an agent cannot ask for it.",
            );
          }
          const thread = yield* attachTarget(threadId);
          const asked = yield* askFor(asker, payload, thread);
          // The user's own attach puts a settled Thread back in play (#511); an agent's or a
          // hook's does not, as only the user's makes the TUI theirs. A refusal below undoes it.
          if (asked.requestedBy === "human") yield* stage(unsettle(thread, "attach"));
          const focus = asked.focus;
          const project = projectOf(thread);
          // Outside any project, the default layout opens beside the origin, in its session.
          const rexSession =
            project === null
              ? asked.origin === null
                ? NO_PROJECT_REX_SESSION
                : null
              : (project?.rexSession ?? thread.project);
          const current = yield* anyAttachment(threadId);
          if (current !== undefined) {
            const base = { thread: describe(thread), midTurn: false, rexSession };
            // `--here` claims an attach still waiting for its TUI, whoever asked for it.
            if (payload.here === true && !(yield* isTaken(current))) {
              yield* stage(current.here === 1 ? [] : [newEvent(AttachHere, {})]);
              return {
                result: { ...base, outcome: "attaching", attachId: current.attach_id },
              } satisfies Decision<AttachResult>;
            }
            const { outcome, block } = againOutcome(current, focus);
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
          const requested = {
            ...asked,
            here: payload.here === true,
            ...(hook === undefined ? {} : { hook }),
          };
          // The layout opens its pane at once, while the handoff waits (#501). `--here` opens none.
          const layoutNow = (attachId: string) =>
            payload.here === true ? [] : [openEffect(attachId)];
          const attachId = SecureRandom.uuidV4Unsafe();
          const attaching = {
            outcome: "attaching",
            thread: describe(thread),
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
          if (yield* workspaceCreating(threadId)) {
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
              effects: [serveEffect(attachId)],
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
          // harness can (#10, `regent new --attach`; #215).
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
            effects: [...layoutNow(attachId), ...handingOff.effects],
            result: {
              outcome: "attaching",
              thread: describe(thread),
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
          const { requestedBy, agent } = yield* askedBy(payload, hook);
          const thread = yield* threadById(threadId);
          if (thread === undefined) return yield* reject(`No Thread has id ${threadId}.`);
          // Only the parent chain may act on a Thread, as for stop; attach (#160) also admits the creator.
          if (agent !== undefined) yield* refuseUnlessDescendant(sql, agent, thread, "detach");
          const result = (outcome: DetachRequestResult["outcome"], reason?: string) =>
            ({
              outcome,
              thread: describe(thread),
              ...(reason === undefined ? {} : { reason }),
            }) satisfies DetachRequestResult;
          const row = yield* anyAttachment(threadId);
          // Safe to repeat (ADR-0015): a headless Thread, or a TUI already closing, is left be.
          if (row === undefined) return { result: result("headless") };
          if (row.closing_by !== null) return { result: result("closing") };
          if (payload.force === true && requestedBy === "agent") {
            return yield* reject(
              "An agent cannot force a detach: only the human or a hook can close a TUI that is the human's.",
            );
          }
          if (requestedBy !== "human" && payload.force !== true) {
            const reason = yield* whyTuiIsTheHumans(row, thread);
            if (reason !== undefined) {
              const refusal =
                requestedBy === "agent"
                  ? `${reason}, so an agent cannot close it.`
                  : `${reason}, so a hook cannot close it without --force.`;
              return { result: result("kept", refusal) } satisfies Decision<DetachRequestResult>;
            }
          }
          // A running wrapper hears it on `attach.instructions`, one still opening once its TUI
          // starts, and a handoff at its end, so the layout's late `--here` starts no attach of its
          // own. A yield whose wrapper waits stands down if it has not stopped the turn yet (#501).
          // An attach waiting for its workspace (#581) has no pane yet: it ends now.
          if (row.awaiting_session === 1 && (yield* workspaceCreating(threadId))) {
            yield* stage([
              endWaiting(row, requestedBy, hook, "regent detach closed it before its TUI opened"),
            ]);
            return { result: result("closing") } satisfies Decision<DetachRequestResult>;
          }
          yield* stage(closeTui(row, requestedBy, hook));
          return {
            effects: standDown(commandId, row),
            result: result("closing"),
          } satisfies Decision<DetachRequestResult>;
        }),
      ),
      [ATTACH_HANDED_OFF]: command(AttachHandedOff, ({ commandId, threadId, payload }, { now }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          const row = yield* attachmentById(threadId, payload.attachId);
          if (row?.status !== "handoff") return {};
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
            const next = yield* inbox.deliver(commandId, threadId, {});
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
              row,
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
          if (row.layout_failed !== null || (row.closing_by !== null && row.here === 1)) {
            const detached = yield* detach(
              kit,
              commandId,
              now,
              { ...row, cut_turn_id: cut?.turn_id ?? null },
              row.layout_failed ?? "regent detach closed it before its TUI opened",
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
            const row = yield* attachmentById(threadId, payload.attachId);
            if (row?.awaiting_session !== 1) return {};
            if (yield* workspaceCreating(threadId)) return {};
            if (row.closing_by !== null) {
              yield* stage([attachEnded(row, "regent detach closed it before its TUI opened")]);
              return {};
            }
            const thread = (yield* threadById(threadId))!;
            // A workspace that could not be made archived the Thread (#581). An archive by hand
            // ends a waiting attach itself.
            if (thread.archived_at !== null) {
              const reason = "its workspace could not be made";
              const failed = yield* attachFailed(commandId, now, row, {
                summary: `${describe(thread)}'s TUI did not open: ${reason}.`,
                hint: `\`regent show ${thread.thread_id}\` says why. The Thread is archived.`,
                replacedBecause: "Another attach failed.",
              });
              yield* stage([attachEnded(row, reason), ...failed]);
              return {};
            }
            // A shared (Codex) attach that waited for its workspace starts its process there now.
            if (row.shared === 1) {
              yield* stage([newEvent(AttachHandingOff, {})]);
              return { effects: [serveEffect(row.attach_id)] } satisfies Decision;
            }
            if (thread.session_ref !== null) {
              return yield* handOff(commandId, threadId, row.attach_id, [
                newEvent(AttachHandingOff, {}),
              ]);
            }
            // It waited for its workspace (#581): it is born in its TUI now, in the workspace's
            // own directory, as an attach that did not wait would have been.
            const newSessionRef = attachOf(thread.harness)?.newSessionRef;
            if (newSessionRef !== undefined) {
              return yield* handOff(commandId, threadId, row.attach_id, [
                yield* bornSession(threadId, newSessionRef, now),
                newEvent(AttachHandingOff, {}),
              ]);
            }
            const reason = "its headless start made no harness session";
            const failed = yield* attachFailed(commandId, now, row, {
              summary: `${describe(thread)}'s TUI did not open: ${reason}.`,
              hint: `\`regent show ${describe(thread)}\` shows what became of its first Message. Send it a Message, then run \`regent attach ${describe(thread)}\` again.`,
              replacedBecause: "Another attach failed.",
            });
            yield* stage([attachEnded(row, reason), ...failed]);
            return {};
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
          const row = yield* attachmentById(threadId, payload.attachId);
          if (row?.status !== "handoff" || row.closing_by !== null) return {};
          return { effects: [yieldSignal(commandId, row.attach_id, "now")] };
        }),
      ),
      // The waiting wrapper's pane closed (#501). While the handoff is under way, the attach
      // closes as `regent detach` closes it then. Once it is over, no TUI will start: the wrapper
      // that would start it is gone, so the Thread resumes headless now.
      [ATTACH_CANCEL]: command(AttachCancel, ({ commandId, threadId, payload }, { now }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          const row = yield* attachmentById(threadId, payload.attachId);
          if (row === undefined || row.status === "running" || (yield* isTaken(row))) return {};
          if (row.status === "opening") {
            return yield* detach(
              kit,
              commandId,
              now,
              row,
              "its pane closed before its TUI started",
            );
          }
          if (row.closing_by !== null) return {};
          yield* stage([newEvent(AttachClosing, { requestedBy: "human" })]);
          return { effects: standDown(commandId, row) };
        }),
      ),
      [ATTACH_WRAPPER_READY]: command(AttachWrapperReady, ({ threadId, payload }) =>
        Effect.gen(function* () {
          const { row, tokenHash } = yield* wrapperAttachment(threadId, payload, false);
          if (row.status !== "opening" || tokenHash !== null) {
            return yield* reject("Another wrapper already took this attach.");
          }
          const thread = (yield* threadById(row.thread_id))!;
          const settings = yield* launchSettings(row.thread_id);
          const attach = attachOf(thread.harness);
          // A session that never ran a turn (a Thread born by this attach, or one `/clear` left
          // unused) holds no conversation to resume, so the TUI creates it.
          const newSession =
            attach?.newSessionRef !== undefined &&
            (yield* sql`
              SELECT 1 FROM turns
              WHERE thread_id = ${row.thread_id} AND session_ref = ${thread.session_ref}
              LIMIT 1
            `).length === 0;
          if (row.shared === 1 && row.endpoint === null) {
            return yield* reject("The headless process has not served this attach yet.");
          }
          const role = threadLaunchSettings(options, settings);
          const launch = attach?.command({
            cwd: settings.cwd,
            model: settings.model ?? undefined,
            permissionMode: settings.permission_mode,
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
              cwd: settings.cwd,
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
          // A shared attach has no adapter of its own to wait for: the headless process keeps
          // delivering.
          const watch = watchEffect(row.attach_id);
          if (row.shared === 1) {
            yield* stage([running, ...failureResolved]);
            return { effects: [watch] };
          }
          yield* stage([
            attachedLease(row.attach_id, {
              pid: payload.pid,
              processStart: payload.processStart,
              tokenHash,
            }),
            running,
            ...failureResolved,
          ]);
          // The adapter can register before the start is recorded. This is the attach's first
          // go-live, so nothing is under way.
          if (row.adapter === null) return { effects: [watch] };
          return { effects: [watch, ...(yield* onceLive(commandId, row, {}))] };
        }),
      ),
      [ATTACH_EXITED]: command(AttachExited, ({ commandId, threadId, payload }, { now }) =>
        Effect.gen(function* () {
          const { row } = yield* wrapperAttachment(threadId, payload);
          const how =
            payload.signal != null
              ? `was killed by ${payload.signal}`
              : `exited with code ${payload.code ?? "unknown"}`;
          return yield* detach(kit, commandId, now, row, `the TUI ${how}`);
        }),
      ),
      [ATTACH_ABORT]: command(AttachAbort, ({ commandId, threadId, payload }, { now }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          const row = yield* attachmentById(threadId, payload.attachId);
          if (row === undefined) return {};
          if (payload.ifUnclaimed === true) {
            // The wrapper's exit report ends it, or the watch when the wrapper is gone first.
            if (yield* isTaken(row)) {
              return { effects: [watchEffect(row.attach_id)] } satisfies Decision;
            }
            // The layout's wrapper joined, and waits in its pane for the handoff (#501).
            if (row.status === "handoff" && row.here === 1) return {};
          }
          // Only a layout's failure reaches an attach still handing off: the layout runs before the
          // yield (#501). The yield stands down if it can; the handoff's end fails the attach.
          if (row.status === "handoff") {
            if (row.awaiting_session === 1) {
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
            return yield* detach(kit, commandId, now, row, payload.reason);
          }
          const thread = (yield* threadById(threadId))!;
          const failed = yield* layoutFailure(commandId, now, row, thread, payload.reason);
          const detached = yield* detach(kit, commandId, now, row, payload.reason);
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
          if (row.status !== "running" || row.adapter !== null) return {};
          // This adapter may take over from one that left mid-turn (a pi session switch), whose
          // steer can still be under way (#284). Only a TUI regent steers gets that (#633).
          return { effects: yield* onceLive(commandId, row, { despiteUnderWay: true }) };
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
          const rows = yield* sql<{
            readonly attach_id: string;
            readonly here: number;
            readonly shared: number;
          }>`
            SELECT attach_id, here, shared FROM attachments
            WHERE thread_id = ${threadId} AND awaiting_session = 1 AND closing_by IS NULL
          `;
          const row = rows[0];
          if (row === undefined) return [];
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
            focus, here, hook, awaiting_session
          )
          VALUES (
            ${event.threadId!}, ${p.attachId}, ${shared ? "opening" : "handoff"}, ${p.cutTurnId},
            ${event.occurredAt}, ${shared ? 1 : 0}, ${p.requestedBy}, ${p.origin},
            ${p.focus ? 1 : 0}, ${p.here ? 1 : 0},
            ${p.hook === undefined ? null : encodePrincipal(p.hook)}, ${p.awaitingSession ? 1 : 0}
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
        execute: Effect.fn("AttachModule.executeOpen")(function* ({ threadId, payload }) {
          if (threadId === undefined) return;
          const row = yield* attachmentById(threadId, payload.attachId);
          if (row === undefined || row.status === "running") return;
          // A called-off attach still opens, for its wrapper to be told to close: ending it first
          // would let a late `--here` start one of its own.
          if (row.layout_failed !== null) return;
          if (yield* isTaken(row)) return;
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
            const layout = chosenLayout(thread, project);
            const asked = {
              requestedBy: row.requested_by,
              origin: row.origin,
              focus: row.focus === 1,
            };
            const opened = yield* Effect.result(
              options.layout.open(
                yield* layoutRequest(thread, project, asked),
                layout.kind === "default" ? undefined : layout.argv,
              ),
            );
            if (opened._tag === "Success") {
              return { type: ATTACH_LAYOUT_RAN, threadId, payload: { attachId: payload.attachId } };
            }
            if (!(yield* isTaken(row))) return abort(opened.failure.message, true);
          }
        }),
      }),
      // Replay-safe: it reads the attach first. Enqueued with the open effect, so the layout and
      // the wait for its `--here` share one timeout. A wrapper can claim the attach between this
      // read and the abort, so the abort decides that (#521).
      [ATTACH_OPEN_TIMEOUT_EFFECT]: effect(AttachIdPayload, {
        processBound: false,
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
        execute: Effect.fn("AttachModule.executeWatch")(
          function* ({ threadId, payload }) {
            if (threadId === undefined) return;
            const row = yield* attachmentById(threadId, payload.attachId);
            // Before its TUI runs, a claimed attach's lease holds its wrapper's pid.
            if (row === undefined || row.status === "handoff") return;
            const running = row.status === "running";
            const watched = (yield* sql<{
              readonly pid: number;
              readonly process_start: string;
            }>`
              SELECT l.pid, l.process_start FROM attachments a
              JOIN leases l ON l.thread_id = a.thread_id AND l.generation = a.attach_id
              WHERE a.thread_id = ${threadId} AND a.attach_id = ${payload.attachId}
                AND a.shared = 0
              UNION ALL
              SELECT pid, process_start FROM attachments
              WHERE thread_id = ${threadId} AND attach_id = ${payload.attachId} AND shared = 1
                AND pid IS NOT NULL AND process_start IS NOT NULL
            `)[0];
            if (watched === undefined || isSameProcess(watched.pid, watched.process_start)) {
              if (running && (yield* blockClosed(row))) {
                return {
                  type: ATTACH_BLOCK_CLOSED,
                  threadId,
                  payload: { attachId: row.attach_id },
                };
              }
              return payload.missed
                ? again(PID_WATCH_INTERVAL, { ...payload, missed: false })
                : again(PID_WATCH_INTERVAL);
            }
            if (!payload.missed) return again(PID_WATCH_INTERVAL, { ...payload, missed: true });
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
    },
    queries: {
      // Refuses what `thread.attach` refuses, and an attached Thread whose project is gone, for
      // which there is no request to show.
      // The wrapper that took the attach gets the Thread's launch environment (#497): the one its
      // headless process gets, so the pane's PATH, which may be Rex's, never decides.
      [ATTACH_LAUNCH_ENV]: query(AttachLaunchEnv, ({ threadId, attachId, token }) =>
        Effect.gen(function* () {
          const { row } = yield* wrapperAttachment(threadId, { attachId, token });
          const role = threadLaunchSettings(options, yield* launchSettings(row.thread_id));
          return { env: threadEnv(role.env), roleNames: Object.keys(role.env) };
        }),
      ),
      [ATTACH_DRY_RUN]: query(AttachDryRun, ({ threadId, ...payload }, { hook }) =>
        Effect.gen(function* () {
          const thread = yield* attachTarget(threadId);
          const asked = yield* askFor(yield* askedBy(payload, hook), payload, thread);
          const current = yield* anyAttachment(threadId);
          const project =
            current === undefined
              ? (yield* attachable(thread, projectOf(thread))).project
              : projectOf(thread);
          if (project === undefined) return yield* reject(undeclared(thread));
          const again = current === undefined ? undefined : againOutcome(current, asked.focus);
          return {
            thread: describe(thread),
            layout: chosenLayout(thread, project),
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
          const claimable = (row: Decisions.AttachmentRow | undefined) =>
            row?.attach_id === attachId &&
            row.status !== "handoff" &&
            (row.shared === 0 || row.endpoint !== null);
          const now = yield* attachmentById(threadId, attachId);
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
                : attachmentById(threadId, attachId).pipe(
                    Effect.orDie,
                    Effect.map((row) => (claimable(row) ? ready : undefined)),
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
            row: Decisions.AttachmentRow | undefined,
          ) {
            if (row?.attach_id !== attachId) return yield* over(undefined);
            if (row.layout_failed !== null) {
              const thread = (yield* threadById(threadId))!;
              return {
                state: "failed",
                ...layoutFailedItem(thread, row.layout_failed),
              } satisfies Outcome;
            }
            const opened =
              row.layout_opened === 1 ||
              row.here === 1 ||
              row.status === "running" ||
              (yield* isTaken(row));
            return opened ? ({ state: "opened" } satisfies Outcome) : undefined;
          });
          const now = yield* outcome(yield* attachmentById(threadId, attachId));
          if (now !== undefined) return Stream.make(now);
          return committed.pipe(
            Stream.filter((event) => event.threadId === threadId),
            Stream.mapEffect((event): Effect.Effect<Outcome | undefined> =>
              (isEvent(AttachEnded, event) && event.payload.attach.id === attachId
                ? over(event.payload.detail)
                : attachmentById(threadId, attachId).pipe(Effect.flatMap(outcome))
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
          const next = (row: Decisions.AttachmentRow | undefined): Instruction | undefined =>
            row?.attach_id !== attachId
              ? { instruction: "over" }
              : row.closing_by !== null
                ? { instruction: "close" }
                : undefined;
          const now = next(yield* attachmentById(threadId, attachId));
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
                : attachmentById(threadId, attachId).pipe(Effect.orDie, Effect.map(next)),
            ),
            Stream.filter((instruction) => instruction !== undefined),
            Stream.take(1),
          );
        }),
      ),
      // The adapter of an attached Thread's TUI registers here, and gets its deliveries.
      [ADAPTER_DELIVERIES]: stream(
        AdapterDeliveries,
        ({ from }) =>
          Effect.gen(function* () {
            const thread = yield* authenticateAgent(sql, from);
            const row = yield* anyAttachment(thread.thread_id);
            if (row === undefined) {
              return yield* reject(
                `${thread.project}/${thread.name} is not attached, so its adapter gets no deliveries.`,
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
                    Effect.logWarning("An adapter registration was not recorded", {
                      threadId: thread.thread_id,
                      cause: String(cause),
                    }),
                  ),
                );
            yield* Effect.addFinalizer(() => report(ADAPTER_GONE));
            yield* report(ADAPTER_LIVE);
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
