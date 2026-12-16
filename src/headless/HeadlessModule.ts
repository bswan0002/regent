/**
 * Headless Threads and Messages that wake (ticket #4): the inbox, deliveries, the lease, and the
 * Turn ledger, decided as engine commands, with the Supervisor running the processes.
 *
 * A Message sent to an idle Thread wakes it: the send schedules a delivery, and the deliver
 * effect starts or reuses the Thread's headless process and prompts it. A Message to a busy
 * Thread waits in the inbox; when the turn ends, every waiting Message goes out together as one
 * prompt, in arrival order (story 76). The process stays warm for the idle timeout, then
 * exits; its exit releases the lease.
 *
 * Prior art, t3code at commit 73c1866:
 * - `sendToThread` (`apps/server/src/orchestration-v2/ThreadManagementService.ts:905-1039`):
 *   refuse archived Threads, and return the outcome as recorded in the command's own events.
 *   The outcome is the initial one (amendment 3 of #1): `woke` or `queued`. Later changes are
 *   recorded on the Message and shown by `show` and `peek`.
 * - Effect ids derive from the command, and a deliver effect that finds its delivery already
 *   handled does nothing, so a re-run never prompts twice.
 * - Archive cancels the Thread's pending effects (amendment 2) and stops its process.
 *   `thread.archive`'s decider calls `archiveContribution` and commits its events and effects
 *   in the archive's own transaction, as t3code's `dispatchThreadMutation` calls per-concern
 *   helpers (`Orchestrator.ts:5904-6075`).
 * Deviations:
 * - t3code queues each Message as its own run (`O2/QueuedRunOrder.ts:13-51`); regent delivers
 *   the Messages waiting together in one prompt (story 76).
 * - t3code cancels undelivered Messages silently on archive (`Orchestrator.ts:5910-5931`);
 *   regent fails them and returns them in the archive result, which tells `human`. Telling
 *   agent senders needs a Message from regent itself, which no ticket has built yet; an agent
 *   sees the failure in `regent_threads` no longer listing the Thread.
 * - Turn origin is `regent` for a turn started by a delivery and `harness` for one pi started
 *   by itself. `human` arrives with attach, where the user types (#9, #10).
 *
 * The Turn ledger (`TurnLedger.ts`) decides what each turn's start and end mean. A headless
 * process's driver events are translated here; every other source of turns (Claude's hooks and
 * SDK result, the attached pi adapter) is a translator the daemon composition hands in
 * (`turnTranslators`), so this module knows no harness's reports.
 *
 * Delivery modes `steer` and `interrupt` (ticket #8) act on a busy Thread's running turn; an idle
 * Thread wakes whatever the mode (the inbox, `inbox.ts`). A steer is a delivery of kind `steer`: the
 * harness holds it for the running turn, and it counts as `steered` only when the harness reads
 * it. One the harness drops goes back to the inbox; one still unread at the turn's end runs as
 * the next prompt. Both become `queued` (amendment 3). An interrupt leaves its Message in the
 * inbox and stops the turn; the turn's end delivers the inbox in arrival order. A harness that
 * never acknowledges is killed, and its exit does the same (amendment 14). Prior art, t3code:
 * steer outcomes `steer.updated {pending|completed|cancelled}` and the requeue of unread steers
 * (`O2/Orchestrator.ts:3653-3790`, `O2/EffectWorker.ts:399-480`). Deviations:
 * - t3code re-dispatches a declined steer as a new queued run with a derived command id; regent
 *   puts its Messages back in the inbox, where they go out with the next delivery.
 * - An interrupt-mode send does not cancel the Thread's pending effects (amendment 2). The
 *   worker runs a Thread's effects in order, so a steer or delivery ahead of the interrupt
 *   runs first, and the interrupt's `clear_queue` (pi) or the turn's end (Claude) settles it.
 *   Cancelling a running deliver effect could requeue Messages the harness already accepted.
 *
 * Agent senders (ticket #6): a Message carries the sending Thread's credentials when an agent
 * sent it through its adapter (`agentIdentity.ts`), and is stored by the sender's id; without
 * them the sender is `human`. The prompt names each sender in an envelope (`envelope.ts`). A
 * delivery that fails for good raises an attention item, which the next delivery to reach the
 * Thread clears.
 *
 * The Wake budget (ticket #7, `wakeBudget.ts`): a send from another Thread to one whose budget is
 * spent is held, whatever the Thread is doing. Every prompt delivery runs through the inbox
 * (`inbox.ts`), which pays one wake for a prompt carrying unsolicited Messages and holds
 * them when no wake is left (#35). A `human` Message, a turn the user typed, and `wake.budget.reset`
 * reset it and release what it held.
 *
 * Session changes and lost sessions (ticket #14). A Thread follows its harness session: pi's
 * session switch and the Claude driver's `init` come as `session-changed` from the driver, and a
 * Claude `/clear` comes as hooks. `/clear` fires `SessionEnd{reason:"clear"}` on the old session,
 * then `SessionStart{source:"clear"}` with a new id (observed on Claude Code 2.1.333;
 * `/compact` keeps the id). The Thread follows the new id only when its own session ended that
 * way under the same lease generation, so a nested `claude` that inherited the token cannot move
 * it. A session that cannot be resumed (`SessionLost`) is replaced by a new one whose first
 * prompt opens with a summary of the Thread's Messages and turn finals, and the user hears of it,
 * unless the old one may still be live: then the Thread is held, and the user's next Message tells
 * regent to replace it. Prior art, t3code at commit 73c1866: a new `session_id` in `init` is
 * recorded (`ClaudeAdapterV2.ts:14590-14597`); a missing conversation moves the thread to a
 * fresh session with a context handoff (`ProviderTurnStartService.ts:2061-2160`), except when
 * the session may be in use, because "a fresh session would split the conversation"
 * (`:2120-2128`). Deviations:
 * - t3code hands off its own transcript of the thread; regent has no transcript of its own, so
 *   the seed is built from the message log and turn finals (#1, "Session changes").
 * - t3code has no "file changed recently" test: it learns a session is in use from the
 *   provider's error. regent cannot ask Claude, so a write within `RECENT_SESSION_WRITE` counts.
 *
 * Crash recovery and restart (ticket #13). At daemon start the process-bound effects are
 * cancelled, `recover` checks every lease by pid and start time and dispatches `headless.recover`
 * for each Thread with something in flight, and only then are the replay-safe effects requeued
 * (amendment 1 of #1). The recovery command releases a dead holder's lease, expires its
 * approvals, puts scheduled deliveries back in the inbox, settles sent ones on the harness's own
 * record (ADR-0017), and runs the holder kind's transition:
 * an attached TUI still running stays attached; one that died, or an attach that never opened,
 * detaches (`../attach/detach.ts`); a headless Thread cut mid-turn gets a continuation, and one
 * whose delivery the crash cut gets it again unless the harness read it, when the turn it started
 * is continued. A headless process that dies by itself is settled and continued the same way
 * (story 38). Automatic continuations are capped at 3 within 5 minutes
 * (amendment 10, `continuations.ts`). `regent daemon stop` interrupts running turns,
 * records them cut off, and marks them for the next start, which continues them free: neither
 * the cap nor the Wake budget counts a planned restart. Every resume reads the transcript's tip
 * first, and an entry newer than regent's last release of the session raises an attention item
 * (amendment 5). Prior art, t3code at commit 73c1866: `EffectOutbox.reconcileAfterProcessLoss`
 * (`O2/EffectOutbox.ts:150-172,556-588`) after `ProviderRuntimeRecoveryService`
 * (`:1130-1191`), the continuation and its chain cap (`O2/RestartContinuation.ts:39-139,292-315`),
 * and `processLossCount` that planned restarts do not spend (`:1014-1047`). Deviations:
 * - t3code marks a cut run `cancelled` and holds the queue; regent records the turn
 *   `interrupted` (its cut-off state) and resends deliveries the crash cut, under the cap. t3code
 *   resends nothing it handed the provider; regent settles each on the harness's record first,
 *   and resends what it cannot account for with a possible-repeat note (ADR-0017).
 * - t3code anchors its divergence check on message uuids a warm process emitted; regent checks
 *   time against its last release of the lease, before every resume (`transcriptTip.ts`).
 */
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import {
  command,
  type CommandHandler,
  CommandRejected,
  DaemonEngine,
  DaemonSocketPath,
  type Decision,
  again,
  effect,
  actorOf,
  type ModuleFactory,
  type NewEffect,
  type NewEvent,
  projector,
  reaction,
  stage,
  Staging,
  type StoredEvent,
  stream,
} from "../engine/Module.ts";
import { eventDefinition, isEvent, newEvent } from "../engine/Event.ts";
import { commandOperation, NoResult } from "../engine/Operation.ts";
import { MAX_EFFECT_ATTEMPTS } from "../engine/Worker.ts";
import { STOP_GRACE } from "../daemon/stopGrace.ts";
import { authenticateAgent } from "../adapters/agentIdentity.ts";
import type * as AdapterHub from "../adapters/AdapterHub.ts";
import { combine, openAttention, resolveAttention } from "../attention/attention.ts";
import {
  acknowledgeExpired,
  pendingApprovals,
  ApprovalAnswered,
  ApprovalExpired,
  ApprovalOpened,
  approvalProjectors,
  cancelApprovals,
  expireApprovals,
} from "../approvals/approvals.ts";
import { makeApprovalCommands } from "../approvals/ApprovalCommands.ts";
import { chatStream } from "../chat/feed.ts";
import { ChatReceipts, ThreadChat } from "../chat/operations.ts";
import { chatReceipts } from "../chat/recorded.ts";
import { roleLaunchSettings } from "../harness/roleLaunch.ts";
import { isArchived, isLive, readThread, readThreads, type ThreadRow } from "../threads/row.ts";
import { NO_PROJECT, PermissionMode, qualifiedName } from "../threads/vocabulary.ts";
import { realDirectory } from "../config/Config.ts";
import { type EvidenceSpec, sessionHoldsRole } from "../harness/HarnessDefinition.ts";
import type { HarnessRegistry } from "../harness/HarnessRegistry.ts";
import { AttachAdapter, detach } from "../attach/detach.ts";
import * as Phase from "../attach/phase.ts";
import { threadLaunchSettings, threadRoleBlock } from "../roles/Roles.ts";
import { threadEnv } from "./launchEnv.ts";
import { encodeMentions, mentionsProblem } from "./mentions.ts";
import { DriverError, type InputRefused, lostReport, type SkillInvocation } from "./Driver.ts";
import { AttachSignal } from "./Interrupter.ts";
import { makeAttachedRecovery } from "./attachedRecovery.ts";
import { isSameProcess } from "./processIdentity.ts";
import * as Accounts from "./accounts.ts";
import * as Continuations from "./continuations.ts";
import * as Decisions from "./decisions.ts";
import * as Transitions from "./deliveryTransitions.ts";
import * as HarnessSwap from "./harnessSwap.ts";
import * as Inbox from "./inbox.ts";
import * as Resume from "./resume.ts";
import * as Requests from "../requests/requests.ts";
import { contextReminder, seedOpening } from "../requests/reminder.ts";
import {
  AccountTurnCompleted,
  AccountLifted,
  AccountPaused,
  ContinuationCounted,
  DeliveryScheduled,
  DeliveryEvidenceRecorded,
  DeliverySendRecorded,
  DeliverySent,
  DeliverySettled,
  DeliveryVerdict,
  HEADLESS_DELIVER_EFFECT,
  HEADLESS_INTERRUPT_EFFECT,
  HEADLESS_RELEASE_EFFECT,
  HEADLESS_STEER_EFFECT,
  InboxHeld,
  InboxReleased,
  LeaseAcquired,
  LeaseReleased,
  MessageFailed,
  MessageOutcomeChanged,
  MessageQueued,
  MessageReleased,
  ResumePlanned,
  ResumeTaken,
  SessionChanged,
  SETTLE_EFFECT,
  settleEffect,
  SettlePlan,
  SessionEnding,
  SessionReleased,
  SubagentEnded,
  SubagentStarted,
  TurnChecked,
  TurnEndedEvent,
  TurnOriginCorrected,
  TurnStartedEvent,
} from "./decisions.ts";
import { awaitSentSettled } from "./quiesce.ts";
import * as ReadModel from "./readModel.ts";
import type { DeliveryKind } from "./readModel.ts";
import * as Reports from "./reports.ts";
import {
  DeliveryEvidence,
  DeliverySend,
  HeadlessContextCompacted,
  HeadlessDialogCancelled,
  HeadlessExited,
  HeadlessIdleArmed,
  HeadlessSessionChanged,
  HeadlessStarted,
  HeadlessStopping,
  IdleArmedPayload,
  InputDropped,
  SteerLate,
  SteerRead,
  TurnEnded,
  TurnSilenceOver,
  TurnSilent,
  TurnStarted,
  TurnWatchArmed,
  TurnWatchPayload,
} from "./reports.ts";

export type { MessageOutcome, SendOutcome } from "./decisions.ts";
import * as Supervisor from "./Supervisor.ts";
import {
  MESSAGE_SEND,
  MessageSend,
  type PeekEvent,
  THREAD_PEEK,
  ThreadPeek,
  WAKE_BUDGET_RESET,
  WakeBudgetReset,
} from "./operations.ts";
import * as TurnLedger from "./TurnLedger.ts";
import { failureView } from "./turnFailure.ts";
import { cutOpenTurn, type TurnSource } from "./TurnLedger.ts";
import * as WakeBudget from "./wakeBudget.ts";

const encodeJsonEffect = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const encodeJson = (value: unknown) => encodeJsonEffect(value).pipe(Effect.orDie);

/** A session file written this recently may have a live writer, so it is never replaced (#14). */
const RECENT_SESSION_WRITE_MS = 5 * 60_000;
/** The seed's record of the Thread: at most this many entries, newest kept. */
const SEED_ENTRIES = 40;
const SEED_ENTRY_CHARS = 2_000;
/**
 * After a crash, how long past the old daemon's last record of a Thread its lease holder may
 * still have written a prompt row of its own: a harness writes a turn's prompt a few
 * milliseconds after regent records the turn's start (pi after `agent_start`, Claude after
 * `UserPromptSubmit`), and a dying process may be mid-write. A prompt later than this, while no
 * daemon ran, was written by something else (#13, the transcript-tip check).
 */
const CRASHED_HOLDER_WRITE_GRACE_MS = 5_000;
/** Wall time, not the daemon clock: the OS reaps the process on its own schedule. */
const ORPHAN_EXIT_WAIT_MS = 5_000;

// Commands the deliver effect reports with.
const DELIVERY_CONFIRM = "delivery.confirm";
const DELIVERY_FAIL = "delivery.fail";
/** The harness refused a prompt after its send (ADR-0017). */
const DELIVERY_REFUSED = "delivery.refused";
/** A settle's verdict on what a gone process was sent (#413, ADR-0017). */
const DELIVERY_SETTLE = "delivery.settle";
const HEADLESS_RECOVER = "headless.recover";
// A paused account's timer, and each of its Threads' resume (#421).
const ACCOUNT_LIFT = "account.lift";
const ACCOUNT_RESUME = "account.resume";
const INTERRUPT_SETTLED = "interrupt.settled";
/** A delayed Message's timer is due: it is sent now (#388). */
const MESSAGE_RELEASE = "message.release";
const HEADLESS_STOP_EFFECT = "headless.stop";
const HEADLESS_APPLY_SETTINGS_EFFECT = "headless.apply-settings";
/** A process's idle timer: it stops the process if it is still quiet (`Supervisor.ts`). */
const HEADLESS_IDLE_EFFECT = "headless.idle";
/** A watched turn's silence watch: it opens `turn-silent` once the turn is quiet too long. */
const TURN_SILENCE_EFFECT = "turn.silence";
/** A delivery's start found the Thread's session lost (#14). */
const SESSION_LOST = "session.lost";
/** A delivery's start found the directory of a Thread outside any project missing (#242). */
const DIRECTORY_MISSING = "directory.missing";
/**
 * Hands the Thread over for an attach: interrupts a running turn at its next tool boundary,
 * then stops the process and waits for its exit, and reports `attach.handed-off` (#9).
 */
export const HEADLESS_YIELD_EFFECT = "headless.yield";
/**
 * The user's word to a yield waiting for a tool boundary (#501): interrupt `now`, or `stand-down`
 * because the attach was called off. Outside the Thread's effect queue, which the yield holds.
 */
export const HEADLESS_YIELD_SIGNAL_EFFECT = "headless.yield-signal";
/** The Thread's session is lost but may be live, so the Thread waits for the user. */
const SessionHeld = eventDefinition("session.held", {
  payload: Schema.Struct({ sessionRef: Schema.String, detail: Schema.String }),
});
/** The lost session is superseded; the next start opens a new one, seeded. */
const SessionReplaced = eventDefinition("session.replaced", {
  payload: Schema.Struct({ previous: Schema.String, detail: Schema.String, seed: Schema.String }),
});
/**
 * The harness compacted its context, and its driver puts regent's back (the registry's `driver`
 * method, Codex): the next prompt opens with the context reminder.
 */
const ContextOwed = eventDefinition("context.owed", {
  payload: Schema.Struct({ text: Schema.String }),
});

/**
 * A headless process's driver events (pi, Codex). An idle pi holds no prompt it accepted, and
 * Codex withdraws its own pending approvals at a turn's end while pi raises none.
 */
const DRIVER_EVENTS: TurnSource = {
  idleHoldsNothing: true,
  settlesApprovals: true,
  confirmsHumanAtEnd: false,
  endCheckedLater: false,
};

export interface FailedMessage {
  readonly messageId: string;
  readonly sender: string;
  readonly body: string;
}

const RecoverPayload = Schema.Struct({
  /** The Thread's attached TUI is still running, so it stays attached. */
  attachedAlive: Schema.Boolean,
  /** The dead TUI's transcript ends in the user's stop of its open turn. */
  humanStopped: Schema.optionalKey(Schema.Boolean),
});
const SessionLostPayload = Schema.Struct({
  deliveryId: Schema.String,
  lost: Reports.LostReport,
  /** Whether a process holding the Thread's lease may still be running. */
  holderAlive: Schema.Boolean,
});
const DirectoryMissingPayload = Schema.Struct({ deliveryId: Schema.String, cwd: Schema.String });
const DeliverySentPayload = Schema.Struct({
  deliveryId: Schema.String,
  disposition: Schema.Literals(["started", "queued", "handled"]),
  /** A steer that found no running turn and went as a queued prompt instead. */
  late: Schema.optionalKey(Schema.Boolean),
});
const InterruptEffectPayload = Schema.Struct({
  messageId: Schema.String,
  atToolBoundary: Schema.optionalKey(Schema.Boolean),
});
const InterruptSettledPayload = Schema.Struct({
  messageId: Schema.String,
  result: Schema.Literals(["interrupted", "killed", "idle"]),
});
const YieldPayload = Schema.Struct({ attachId: Schema.String, atToolBoundary: Schema.Boolean });
const YieldSignalPayload = Schema.Struct({
  attachId: Schema.String,
  signal: AttachSignal,
});
const ServePayload = Schema.Struct({ attachId: Schema.String });
const DeliveryFailedPayload = Schema.Struct({
  deliveryId: Schema.String,
  error: Schema.String,
});

/** How the user reads what a harness asked them, by the request's method. */
const dialogText = (payload: typeof Reports.DialogCancelledPayload.Type): string => {
  const title = payload.title === "" ? "" : `: ${payload.title}`;
  const detail =
    payload.detail === undefined || payload.detail === payload.title ? "" : `\n${payload.detail}`;
  switch (payload.method) {
    case "AskUserQuestion":
      return `asked you a question${title}${detail}\nregent told it no one could answer now.`;
    // Codex's question (#346): it gets no answers, so regent tells it nothing.
    case "item/tool/requestUserInput":
      return `asked you a question${title}${detail}\nregent cancelled the request.`;
    // OpenCode's question tool (ADR-0022): its form is cancelled, with a note the model reads.
    case "question":
      return `asked you a question${title}${detail}\nregent dismissed it and told it no one could answer now.`;
    case "ExitPlanMode":
      return `proposed a plan and waits for your go-ahead${detail}`;
    case "MCP elicitation":
      return `had an MCP server ask for your input${title}${detail}\nregent cancelled the request.`;
    default:
      return `asked for a person (a ${payload.method} dialog${title}), and Regent cancelled it because the Thread runs headless.`;
  }
};
const DeliverEffectPayload = Schema.Struct({ deliveryId: Schema.String });

const SettleEffectPayload = Schema.Struct({ plan: SettlePlan });
const DeliverySettlePayload = Schema.Struct({
  verdicts: Schema.Array(
    Schema.Struct({
      deliveryId: Schema.String,
      verdict: DeliveryVerdict,
      inputId: Schema.optionalKey(Schema.String),
    }),
  ),
  plan: SettlePlan,
});

// The commands the headless module's effects, the Supervisor, and hooks report with.
const DeliveryConfirm = commandOperation(DELIVERY_CONFIRM, {
  payload: DeliverySentPayload,
  result: NoResult,
});
const ReleasePayload = Schema.Struct({ messageId: Schema.String });
const DeliverySettle = commandOperation(DELIVERY_SETTLE, {
  payload: DeliverySettlePayload,
  result: NoResult,
});
const MessageRelease = commandOperation(MESSAGE_RELEASE, {
  payload: ReleasePayload,
  result: NoResult,
});
const DeliveryFail = commandOperation(DELIVERY_FAIL, {
  payload: DeliveryFailedPayload,
  result: NoResult,
});
const DeliveryRefused = commandOperation(DELIVERY_REFUSED, {
  payload: DeliveryFailedPayload,
  result: NoResult,
});
const InterruptSettled = commandOperation(INTERRUPT_SETTLED, {
  payload: InterruptSettledPayload,
  result: NoResult,
});
const SessionLost = commandOperation(SESSION_LOST, {
  payload: SessionLostPayload,
  result: NoResult,
});
const DirectoryMissing = commandOperation(DIRECTORY_MISSING, {
  payload: DirectoryMissingPayload,
  result: NoResult,
});
const HeadlessRecover = commandOperation(HEADLESS_RECOVER, {
  payload: RecoverPayload,
  result: NoResult,
});
const LiftPayload = Schema.Struct({ account: Schema.String, pausedUntil: Schema.Number });
const AccountLift = commandOperation(ACCOUNT_LIFT, { payload: LiftPayload, result: NoResult });
const AccountResume = commandOperation(ACCOUNT_RESUME, {
  payload: Schema.Struct({}),
  result: NoResult,
});

const reject = (reason: string) => Effect.fail(new CommandRejected({ reason }));

/** A silence as a `turn-silent` item gives it: whole minutes, or seconds under two. */
const silentFor = (ms: number) => {
  const seconds = Math.floor(ms / 1000);
  return seconds < 120 ? `${seconds} seconds` : `${Math.floor(seconds / 60)} minutes`;
};

/** What peek shows for a committed event, or undefined for events it does not show. */
const peekEvent = (event: StoredEvent): PeekEvent | undefined => {
  const at = DateTime.formatIso(DateTime.makeUnsafe(event.occurredAt));
  if (isEvent(MessageFailed, event)) {
    const { messageIds, reason } = event.payload;
    return { type: "messages-failed", at, messageIds, reason };
  }
  if (isEvent(LeaseAcquired, event)) return { type: "process-started", at, pid: event.payload.pid };
  if (isEvent(LeaseReleased, event)) {
    return { type: "process-exited", at, detail: event.payload.detail };
  }
  if (isEvent(SessionChanged, event)) {
    return { type: "session-changed", at, sessionRef: event.payload.sessionRef };
  }
  if (isEvent(SubagentStarted, event)) {
    const { agentId, agentType } = event.payload;
    return { type: "subagent-started", at, agentId, agentType };
  }
  if (isEvent(SubagentEnded, event)) {
    return { type: "subagent-ended", at, agentId: event.payload.agentId };
  }
  if (isEvent(MessageQueued, event)) {
    const { messageId, senderName, body, outcome } = event.payload;
    return { type: "message", at, messageId, sender: senderName, body, outcome };
  }
  if (isEvent(MessageOutcomeChanged, event)) {
    const { messageIds, outcome } = event.payload;
    return { type: "outcome", at, messageIds, outcome };
  }
  if (isEvent(MessageReleased, event)) {
    const { messageId, outcome } = event.payload;
    return { type: "outcome", at, messageIds: [messageId], outcome };
  }
  if (isEvent(DeliveryScheduled, event)) {
    const { kind, messageIds } = event.payload;
    return { type: kind === "steer" ? "steering" : "delivering", at, messageIds };
  }
  if (isEvent(DeliverySendRecorded, event)) {
    const { deliveryId, messageIds, possibleRepeat } = event.payload;
    return {
      type: "sent",
      at,
      deliveryId,
      messageIds,
      ...(possibleRepeat === true ? { possibleRepeat } : {}),
    };
  }
  if (isEvent(DeliveryEvidenceRecorded, event)) {
    const { deliveryId, skillLoaded } = event.payload;
    return skillLoaded === undefined
      ? undefined
      : { type: "skill-loaded", at, deliveryId, skill: skillLoaded };
  }
  if (isEvent(DeliverySettled, event)) {
    const { messageIds, verdict } = event.payload;
    return { type: "settled", at, messageIds, verdict };
  }
  if (isEvent(DeliverySent, event)) {
    const { done, messageIds, deliveryId } = event.payload;
    return done ? { type: "delivered", at, messageIds } : { type: "accepted", at, deliveryId };
  }
  if (isEvent(TurnStartedEvent, event)) {
    const { turnId, origin } = event.payload;
    return { type: "turn-started", at, turnId, origin };
  }
  if (isEvent(TurnEndedEvent, event)) {
    const { turnId, outcome, finalText, failure } = event.payload;
    return {
      type: "turn-ended",
      at,
      turnId,
      outcome,
      ...(finalText === undefined ? {} : { finalText }),
      ...(outcome === "failed" ? { failure: failureView(failure ?? {}) } : {}),
    };
  }
  if (isEvent(SessionReplaced, event)) {
    return { type: "session-replaced", at, previous: event.payload.previous };
  }
  if (isEvent(SessionHeld, event)) {
    return { type: "session-held", at, sessionRef: event.payload.sessionRef };
  }
  if (isEvent(WakeBudget.MessagesHeld, event)) {
    return { type: "held", at, messageIds: event.payload.messageIds };
  }
  if (isEvent(WakeBudget.WakeSpent, event)) {
    return { type: "wake-spent", at, count: event.payload.count };
  }
  if (isEvent(WakeBudget.WakeReset, event)) {
    const { by } = event.payload;
    return { type: "wake-reset", at, ...(by === undefined ? {} : { by }) };
  }
  if (isEvent(ApprovalOpened, event)) {
    const { approvalId, tool, input } = event.payload;
    return { type: "approval-requested", at, approvalId, tool, input };
  }
  if (isEvent(ApprovalAnswered, event)) {
    const { approvalId, decision, by } = event.payload;
    return {
      type: "approval-answered",
      at,
      approvalId,
      decision,
      ...(by === undefined ? {} : { by }),
    };
  }
  if (isEvent(ApprovalExpired, event)) {
    const { approvalId, reason } = event.payload;
    return { type: "approval-expired", at, approvalId, reason };
  }
  return undefined;
};

interface ArchiveContribution {
  readonly events: ReadonlyArray<NewEvent>;
  readonly effects: ReadonlyArray<NewEffect>;
  readonly failedMessages: ReadonlyArray<FailedMessage>;
}

/**
 * Headless's part of archiving a Thread, for `thread.archive`'s decider to commit in its own
 * transaction: cancel unfinished deliveries, fail the inbox, cancel pending approvals, and stop
 * the process.
 */
export const archiveContribution = Effect.fn("HeadlessModule.archiveContribution")(function* (
  sql: SqlClient.SqlClient,
  readModel: ReadModel.ReadModel,
  threadId: string,
  /** Unique within the command, which may archive a whole subtree (#50). */
  effectKey: string,
) {
  const failedMessages: Array<FailedMessage> = (yield* readModel.inbox(threadId)).map(
    (message) => ({ messageId: message.message_id, sender: message.sender, body: message.body }),
  );
  const { events } = yield* Transitions.make(sql).move("archive", { threadId });
  if (failedMessages.length > 0) {
    events.push(
      newEvent(MessageFailed, {
        messageIds: failedMessages.map((message) => message.messageId),
        reason: "The Thread was archived before the Message was delivered.",
      }),
    );
  }
  // Its approvals go with it, before the stop withdraws their calls.
  events.push(...(yield* cancelApprovals(sql, threadId, "The Thread was archived.")));
  const effects: ReadonlyArray<NewEffect> = [
    { id: `effect:stop:${effectKey}`, type: HEADLESS_STOP_EFFECT, payload: {} },
  ];
  return { events, effects, failedMessages } satisfies ArchiveContribution;
});

/** A note for whatever next wakes the Thread: its next delivered prompt opens with it (#50). */
const ThreadNoted = eventDefinition("thread.noted", {
  payload: Schema.Struct({ note: Schema.String }),
});

/**
 * Headless's part of stopping a Thread (#50), for the stop cascade to commit in its own
 * transaction. The Thread stays live and becomes idle:
 * - its inbox is held until the user next speaks to it, so the stopped turn's end delivers nothing;
 * - the queued Messages of the Requests it no longer serves (`withdrawn`) leave its inbox;
 * - each delivery not yet claimed is cancelled with its effect (the caller cancels the Thread's
 *   pending delivery effects), and its other Messages go back to the inbox;
 * - its pending approvals are cancelled, before the interrupt withdraws their calls;
 * - a running turn, or a delivery already under way, is interrupted (the existing interrupt path,
 *   which kills a harness that never acknowledges);
 * - `note`, if any, waits for its next delivered prompt. Nothing wakes it to deliver the note.
 * A delivery already claimed is left to finish, as an interrupt-mode send leaves it: cancelling it
 * could requeue Messages the harness already took. Its turn is then the one interrupted. The worker
 * claims without the Thread's lock, so a delivery may be claimed between this read and the
 * commit: its cancellation is checked again in the transaction (`unclaimedOnly`), and the
 * interrupt goes out whenever any delivery is unfinished, so a late claim is still stopped.
 */
export const stopContribution = Effect.fn("HeadlessModule.stopContribution")(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  input: {
    /** Unique within the command, which may stop a whole subtree. */
    readonly effectKey: string;
    readonly withdrawn: ReadonlyArray<string>;
    /** The Requests the stop cancelled: their Messages in a cancelled delivery leave too. */
    readonly cancelledRequests: ReadonlyArray<string>;
    readonly withdrawReason: string;
    readonly note: string | undefined;
  },
) {
  const readModel = ReadModel.make(sql);
  const events: Array<NewEvent> = [];
  const held = yield* sql`SELECT 1 FROM inbox_holds WHERE thread_id = ${threadId}`;
  if (held.length === 0) {
    events.push(newEvent(InboxHeld, { reason: "stopped" }));
  }
  // A Request the stop cancelled takes its Messages out of any delivery the stop cancels.
  const cancelledRequests = new Set(input.cancelledRequests);
  const carryingCancelled = (yield* sql<{
    readonly message_id: string;
    readonly delivery_id: string;
    readonly request_id: string | null;
  }>`
    SELECT m.message_id, m.delivery_id, m.request_id FROM messages m
    JOIN deliveries d ON d.delivery_id = m.delivery_id
    WHERE d.thread_id = ${threadId} AND m.status = 'delivering' AND m.request_part = 'request'
    ORDER BY d.rowid, m.rowid
  `).filter((row) => cancelledRequests.has(row.request_id ?? ""));
  const stopped = yield* Transitions.make(sql).move(
    "stop",
    { threadId },
    {
      unclaimedOnly: true,
      fails: new Set(carryingCancelled.map((row) => row.message_id)),
      queuesAll: true,
    },
  );
  events.push(...stopped.events);
  const withdrawn = new Set(input.withdrawn);
  for (const row of carryingCancelled) {
    if (stopped.deliveryIds.has(row.delivery_id)) withdrawn.add(row.message_id);
  }
  if (withdrawn.size > 0) {
    events.push(
      newEvent(MessageFailed, { messageIds: [...withdrawn], reason: input.withdrawReason }),
    );
  }
  events.push(...(yield* cancelApprovals(sql, threadId, "The Thread was stopped.")));
  if (input.note !== undefined) events.push(newEvent(ThreadNoted, { note: input.note }));
  const running =
    (yield* readModel.openTurn(threadId)) !== undefined ||
    (yield* readModel.unfinishedDeliveries(threadId)).length > 0;
  const effects: Array<NewEffect> = running
    ? [
        {
          id: `effect:interrupt:${input.effectKey}`,
          type: HEADLESS_INTERRUPT_EFFECT,
          // No Message waits on this interrupt, so its settling records nothing.
          payload: { messageId: `stop:${input.effectKey}` },
        },
      ]
    : [];
  return { events, effects };
});

/** The effects a stop cancels on each stopped Thread, if not yet claimed (#50). */
export const STOP_CANCELS_EFFECTS: ReadonlyArray<string> = [
  Decisions.HEADLESS_DELIVER_EFFECT,
  Decisions.HEADLESS_STEER_EFFECT,
];

/** The outgoing process of a harness swap is gone (#851): change the Thread's harness. */
const HARNESS_SWAP_APPLY = "harness-swap.apply";
const HarnessSwapApply = commandOperation(HARNESS_SWAP_APPLY, {
  payload: Schema.Struct({}),
  result: Schema.Unknown,
});
const HARNESS_SWAP_CANCEL = "harness-swap.cancel";
const HarnessSwapCancel = commandOperation(HARNESS_SWAP_CANCEL, {
  payload: Schema.Struct({ reason: Schema.String }),
  result: Schema.Unknown,
});

const ApplySettingsPayload = Schema.Struct({
  model: Schema.optionalKey(Schema.String),
  effort: Schema.optionalKey(Schema.NullOr(Schema.String)),
  permissionMode: Schema.optionalKey(PermissionMode),
});

/**
 * Headless's part of `regent set`, for `thread.set`'s decider to commit in its own transaction:
 * the Thread's process, if one runs, takes the new settings live, or restarts to take them.
 * Every later launch reads them from the Thread.
 */
export const settingsContribution = (
  commandId: string,
  settings: typeof ApplySettingsPayload.Type,
): ReadonlyArray<NewEffect> => [
  { id: `effect:settings:${commandId}`, type: HEADLESS_APPLY_SETTINGS_EFFECT, payload: settings },
];

export interface HeadlessModuleOptions {
  readonly configDir: string;
  /** The harnesses it runs, with their drivers. */
  readonly harnesses: HarnessRegistry;
  /** The live adapters of attached Threads, which deliveries to them go through (#9). */
  readonly adapters: AdapterHub.AdapterHub;
  /**
   * The sources of turns other than a headless process's driver events: each harness's reports
   * that are not driver events, translated for the Turn ledger (`TurnLedger.ts`).
   */
  readonly turnTranslators: ReadonlyArray<TurnLedger.TurnTranslator>;
}

export const makeHeadlessModule: (options: HeadlessModuleOptions) => ModuleFactory = Effect.fn(
  "HeadlessModule.makeHeadlessModule",
)(function* (options) {
  const sql = yield* SqlClient.SqlClient;
  const engine = yield* DaemonEngine;
  const decisions = Decisions.make(sql);
  const phases = Phase.make(sql);
  const { readModel, threadById } = decisions;
  const inbox = Inbox.make(sql, options.configDir, options.harnesses);
  const moves = Transitions.make(sql);
  const continuations = Continuations.make(sql, inbox);
  const accounts = Accounts.make(sql, options.configDir, options.harnesses);
  const swap = HarnessSwap.make(sql, options.configDir, options.harnesses, inbox);
  const { adapters } = options;
  const supervisor = yield* Supervisor.make({
    sql,
    engine,
    harnesses: options.harnesses,
    configDir: options.configDir,
    socketPath: yield* DaemonSocketPath,
  });

  /**
   * Each attach's word to its yield (#501), by attach id. A word sent before the yield runs waits
   * here for it; the yield removes its entry when it ends.
   */
  const yieldSignals = new Map<string, Deferred.Deferred<AttachSignal>>();
  const yieldSignal = (attachId: string) => {
    let signal = yieldSignals.get(attachId);
    if (signal === undefined) {
      signal = Deferred.makeUnsafe<AttachSignal>();
      yieldSignals.set(attachId, signal);
    }
    return signal;
  };

  /** A stop request has begun (#384): no delivery is started from now on. */
  let quiescing = false;
  /** The Threads of the delivery effects running now, which a stop request waits for too. */
  const delivering = yield* SubscriptionRef.make<ReadonlyArray<string>>([]);
  const whileDelivering = <A, E, R>(threadId: string, run: Effect.Effect<A, E, R>) =>
    SubscriptionRef.update(delivering, (threads) => [...threads, threadId]).pipe(
      Effect.andThen(run),
      Effect.ensuring(
        SubscriptionRef.update(delivering, (threads) => {
          const at = threads.indexOf(threadId);
          return [...threads.slice(0, at), ...threads.slice(at + 1)];
        }),
      ),
    );

  const approvals = makeApprovalCommands({ sql, supervisor });
  const ledger = TurnLedger.make(sql, inbox, accounts, continuations);
  const attachedRecovery = makeAttachedRecovery({
    sql,
    decisions,
    ledger,
    harnesses: options.harnesses,
    inbox,
    transcriptSpec: (thread) =>
      thread.session_ref === null
        ? Effect.undefined
        : launchSettingsOf(thread.thread_id).pipe(
            Effect.map((settings) => ({
              cwd: thread.cwd,
              sessionRef: thread.session_ref!,
              env: threadEnv(settings.env),
            })),
            Effect.orElseSucceed(() => undefined),
          ),
  });
  const translated: Record<string, CommandHandler> = {};
  for (const translate of options.turnTranslators) {
    const commands = translate({
      sql,
      decisions,
      inbox,
      ledger,
      harnesses: options.harnesses,
      configDir: options.configDir,
    });
    for (const [type, handler] of Object.entries(commands)) {
      // Two sources claiming one command would silently drop one's reports.
      if (type in translated) throw new Error(`Two turn translators handle ${type}.`);
      translated[type] = handler;
    }
  }

  /** Resolves the Thread's `turn-silent` item, if one is open. */
  const resolveSilent = (threadId: string, resolution: string) =>
    resolveAttention(sql, { threadId, kinds: ["turn-silent"] }, resolution);

  const budgetSize = () => WakeBudget.budgetSize(options.configDir);

  /**
   * The summary a replacement session's first prompt opens with: the Thread's Messages and the
   * final text of each turn, oldest first, as regent recorded them (#1, "Session changes").
   */
  const seedFor = Effect.fn("HeadlessModule.seedFor")(function* (
    thread: ThreadRow,
    lost: Reports.LostReport,
  ) {
    const messages = yield* sql<ReadModel.MessageRow>`
      SELECT * FROM messages WHERE thread_id = ${thread.thread_id} AND status = 'delivered'
      ORDER BY rowid
    `;
    const turns = yield* sql<ReadModel.TurnRow>`
      SELECT * FROM turns
      WHERE thread_id = ${thread.thread_id} AND final_text IS NOT NULL AND final_text <> ''
      ORDER BY started_at, rowid
    `;
    const senderIds = [...new Set(messages.map((message) => message.sender))].filter(
      (sender) => sender !== "human",
    );
    const names = new Map(
      (yield* readThreads(sql, senderIds)).map(
        (row) => [row.thread_id, qualifiedName(row)] as const,
      ),
    );
    const clip = (text: string) =>
      text.length > SEED_ENTRY_CHARS ? `${text.slice(0, SEED_ENTRY_CHARS)} […]` : text;
    const when = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));
    const entries = [
      ...messages.map((message) => ({
        at: message.delivered_at ?? message.created_at,
        text: `${when(message.delivered_at ?? message.created_at)} Message from ${
          message.sender === "human" ? "the human" : (names.get(message.sender) ?? message.sender)
        }:\n${clip(message.body)}`,
      })),
      ...turns.map((turn) => ({
        at: turn.ended_at ?? turn.started_at,
        text: `${when(turn.ended_at ?? turn.started_at)} Your final reply in that turn${
          turn.status === "completed" ? "" : ` (${turn.status})`
        }:\n${clip(turn.final_text ?? "")}`,
      })),
    ]
      .sort((a, b) => a.at - b.at)
      .slice(-SEED_ENTRIES);
    // The Request it serves, role instructions included, survives the lost session too (#44).
    const reminder = yield* contextReminder(sql, options, {
      threadId: thread.thread_id,
      kind: "reseed",
    });
    return [
      `[regent] Your previous session (${lost.sessionRef}) could not be resumed: ${lost.detail}. This is a new session for the same Thread, ${qualifiedName(thread)}. Below is Regent's record of the Thread so far, oldest first: the Messages you received and the final reply of each of your turns${entries.length === SEED_ENTRIES ? `, the last ${SEED_ENTRIES} of them` : ""}. Your tool results and working notes are not in it. Pick up from where it ends.`,
      "<regent-record>",
      entries.length === 0 ? "(nothing recorded yet)" : entries.map((e) => e.text).join("\n\n"),
      "</regent-record>",
      ...(reminder === undefined ? [] : ["", reminder]),
    ].join("\n");
  });

  /**
   * A start found the Thread's session lost (#14). Unless it may still be live, the session is
   * replaced: the next start opens a new one whose first prompt carries the seed. A session that
   * may be live holds the Thread until the user messages it, which tells regent to replace it. A
   * Thread already on hold for this session stays on hold, however old its file (#634). The caller has staged putting the
   * lost delivery back in the inbox.
   */
  const decideLost = Effect.fn("HeadlessModule.decideLost")(function* (
    commandId: string,
    threadId: string,
    now: number,
    report: {
      readonly lost: Reports.LostReport;
      readonly holderAlive: boolean;
    },
  ) {
    const { lost } = report;
    const thread = yield* threadById(threadId);
    if (!isLive(thread)) return {};
    // The Thread moved on from that session meanwhile: try again on the one it has now.
    if (thread.session_ref !== lost.sessionRef) {
      const next = yield* inbox.deliver(commandId, threadId, { cause: "session-lost" });
      yield* stage(next.events);
      return { effects: next.effects };
    }
    // Only the user's Message ends the hold: what this start carried waits with the rest.
    if (thread.session_held === lost.sessionRef) {
      yield* stage(yield* inbox.sessionHeld(threadId));
      return {};
    }
    const recent = lost.modifiedAt !== undefined && now - lost.modifiedAt < RECENT_SESSION_WRITE_MS;
    if (thread.session_released !== lost.sessionRef && (report.holderAlive || recent)) {
      const seconds = Math.max(0, Math.round((now - (lost.modifiedAt ?? now)) / 1000));
      const why = report.holderAlive
        ? "a process holding its lease may still be running"
        : `its session file changed ${seconds} second${seconds === 1 ? "" : "s"} ago`;
      // regent cannot re-seed it on its own, so the Requests it serves end now (#44, story 35):
      // The user's word replaces the session later, but the requester should not wait for that. The
      // caller staged the requeue first, so a Request Message the lost delivery carried is
      // pending here and fails with its Request (#326).
      const failed = yield* Requests.failServedRequests(
        sql,
        commandId,
        now,
        threadId,
        `${qualifiedName(thread)} lost its session (${lost.detail}), and Regent cannot give it a new one by itself because ${why}, so it is on hold until its session is replaced.`,
      );
      const held = combine(
        {
          events: [
            newEvent(SessionHeld, { sessionRef: lost.sessionRef, detail: lost.detail }),
            ...(yield* inbox.sessionHeld(threadId)),
          ],
        },
        failed,
        yield* openAttention(sql, commandId, now, {
          kind: "session-held",
          threadId,
          causeKey: `session-held:${threadId}`,
          summary: `${qualifiedName(thread)} could not resume its session ${lost.sessionRef} (${lost.detail}), but ${why}, so a new session could fork it. The Thread is held, and its Messages wait in its inbox.`,
          hint: `Make sure nothing else is using that session (an open \`claude --resume\` or \`pi --session\`), then send the Thread a Message (\`regent send ${qualifiedName(thread)} "..."\`): Regent then gives it a new session seeded with a summary of its record.`,
        }),
      );
      yield* stage(held.events);
      return { effects: held.effects };
    }
    const seed = yield* seedFor(thread, lost);
    const replaced = combine(
      {
        events: [
          newEvent(SessionReplaced, { previous: lost.sessionRef, detail: lost.detail, seed }),
          ...(yield* resolveAttention(
            sql,
            { threadId, kinds: ["session-held"] },
            "Regent gave the Thread a new session.",
          )),
        ],
      },
      yield* openAttention(sql, commandId, now, {
        kind: "lost-session",
        threadId,
        causeKey: `lost-session:${threadId}`,
        summary: `${qualifiedName(thread)} could not resume its session ${lost.sessionRef} (${lost.detail}), so Regent gave it a new session, seeded with a summary of its Messages and turn finals. Its tool results and working notes from the old session are gone.`,
        hint: `Check that it picked up where it left off with \`regent show ${qualifiedName(thread)}\` or \`regent peek ${qualifiedName(thread)}\`. Messaging the Thread clears this.`,
      }),
    );
    yield* stage(replaced.events);
    const next = yield* inbox.deliver(commandId, threadId, { cause: "session-lost" });
    yield* stage(next.events);
    return { effects: [...replaced.effects, ...next.effects] };
  });

  /**
   * The harness the Thread just changed to could not start (#851): it goes back to the one it left,
   * with these deliveries' Messages in its inbox. Undefined, and nothing staged, when it did not
   * just change.
   */
  const returnFromSwap = Effect.fn("HeadlessModule.returnFromSwap")(function* (
    commandId: string,
    threadId: string | undefined,
    deliveryIds: ReadonlyArray<string>,
    failure: string,
  ) {
    const back =
      threadId === undefined ? undefined : yield* swap.goBack(commandId, threadId, failure);
    if (back === undefined) return undefined;
    yield* stage([...(yield* moves.move("harness-failed", deliveryIds)).events, ...back.events]);
    return { effects: back.effects };
  });

  /** A headless process started: it takes the lease. */
  const decideStarted: (
    commandId: string,
    threadId: string | undefined,
    payload: typeof Reports.StartedPayload.Type,
    now: number,
  ) => Effect.Effect<Decision, CommandRejected | SqlError, Staging> = Effect.fn(
    "HeadlessModule.decideStarted",
  )(function* (commandId, threadId, payload, now) {
    if (threadId === undefined) return yield* reject("A process report needs a Thread.");
    const thread = yield* threadById(threadId);
    if (thread === undefined) return yield* reject(`No Thread has id ${threadId}.`);
    if (isArchived(thread)) {
      return yield* reject(`Thread ${qualifiedName(thread)} is archived.`);
    }
    if (yield* phases.is(threadId, Phase.takenFromHeadless)) {
      return yield* reject(`Thread ${qualifiedName(thread)} is attached, or being attached.`);
    }
    const held = yield* readModel.lease(threadId);
    if (held !== undefined && held.generation !== payload.generation) {
      return yield* reject(
        `Thread ${qualifiedName(thread)}'s lease is held by a ${held.holder_kind} process (pid ${held.pid}).`,
      );
    }
    const events: Array<NewEvent> = [
      newEvent(LeaseAcquired, {
        holderKind: "headless",
        generation: payload.generation,
        pid: payload.pid,
        processStart: payload.processStart,
        tokenHash: payload.tokenHash ?? null,
        ...(payload.sessionRole === undefined ? {} : { sessionRole: payload.sessionRole }),
      }),
    ];
    const effects: Array<NewEffect> = [];
    if (thread.session_ref !== payload.sessionRef) {
      events.push(
        newEvent(SessionChanged, { sessionRef: payload.sessionRef, previous: thread.session_ref }),
      );
    }
    // A held session that a process could open after all was not lost (#14).
    if (thread.session_held !== null) {
      events.push(
        newEvent(SessionReleased, { sessionRef: thread.session_held }),
        ...(yield* resolveAttention(
          sql,
          { threadId, kinds: ["session-held"] },
          "A process opened the Thread's session.",
        )),
      );
    }
    // Defence in depth (amendment 5 of #1): the resumed session's transcript should end before
    // regent last let go of it. A newer entry was written by something regent did not run, such
    // as a `claude --resume` in a terminal, so the two may have forked.
    if (
      payload.tipAt !== undefined &&
      thread.session_left_at !== null &&
      thread.session_ref === payload.sessionRef &&
      payload.tipAt > thread.session_left_at
    ) {
      const at = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
      const raised = yield* openAttention(sql, commandId, now, {
        kind: "session-diverged",
        threadId,
        causeKey: `session-diverged:${threadId}`,
        summary: `${qualifiedName(thread)}'s session ${payload.sessionRef} has an entry from ${at(payload.tipAt)}, after Regent last ran it (until ${at(thread.session_left_at)}). Something Regent did not start wrote to it, such as a \`claude --resume\` or \`pi --session\` in a terminal, so the Thread and that process may have forked the conversation. Regent resumed it anyway.`,
        hint: `Close any other process using that session, then check \`regent show ${qualifiedName(thread)}\`. Messaging the Thread clears this.`,
      });
      events.push(...raised.events);
    }
    // A fresh process for the Thread is up, so an effect that failed for good on the last
    // one (a stop that never finished) no longer matters.
    events.push(
      ...(yield* resolveAttention(
        sql,
        { threadId, kinds: ["effect-failed"] },
        "A new headless process for the Thread started.",
      )),
    );
    yield* stage(events);
    return { effects };
  });

  /**
   * A headless process exited: release the lease, cut its open turn, and deliver what waited.
   * Accepted for archived Threads too: an exit must always release it.
   */
  const decideExited: (
    commandId: string,
    threadId: string | undefined,
    payload: typeof Reports.ExitedPayload.Type,
    now: number,
  ) => Effect.Effect<Decision, CommandRejected | SqlError, Staging> = Effect.fn(
    "HeadlessModule.decideExited",
  )(function* (commandId, threadId, payload, now) {
    if (threadId === undefined) return {};
    const held = yield* readModel.lease(threadId);
    if (held === undefined || held.generation !== payload.generation) return {};
    // The process's calls died with it, so its approvals can never be answered.
    const orphaned = yield* expireApprovals(sql, commandId, now, {
      threadId,
      generation: payload.generation,
      reason: `its headless process exited (${payload.detail})`,
    });
    const open = yield* readModel.openTurn(threadId);
    const events: Array<NewEvent> = [
      newEvent(LeaseReleased, { generation: payload.generation, detail: payload.detail }),
      ...(yield* cutOpenTurn(readModel, threadId, payload.detail)),
      ...orphaned.events,
      ...(yield* resolveSilent(threadId, "Its headless process exited.")),
    ];
    // A TUI that shared the process (Codex, #60) lost it: its attach ends with it, and a
    // later process serves no TUI.
    const attach = yield* phases.snapshot(threadId);
    if (attach !== undefined) events.push(...Phase.headlessExited(attach, payload.detail));
    const effects: Array<NewEffect> = [...orphaned.effects];
    const unfinished = yield* readModel.unfinishedDeliveries(threadId);
    const sent = unfinished.filter((delivery) => delivery.status === "sent");
    // The process could not resume its session after all: what it was sent never reached the
    // session, which is replaced, then delivered (#14). A replacement session cannot be lost, so
    // this cannot loop.
    if (payload.resumeFailed !== undefined) {
      const back = yield* moves.move(
        "session-lost",
        sent.map((delivery) => delivery.delivery_id),
      );
      yield* stage([...events, ...back.events]);
      const lost = yield* decideLost(commandId, threadId, now, {
        lost: payload.resumeFailed,
        holderAlive: false,
      });
      return { effects: [...effects, ...(lost.effects ?? [])] };
    }
    yield* stage(events);
    // The daemon is stopping: the next start settles what was sent, and continues what this
    // cut (#13).
    if (payload.stoppedBy === "daemon") return { effects };
    // A harness the Thread just changed to died before it ran a turn: the Thread goes back. With
    // deliveries sent, only once those are settled (`afterSettle`): it may have read them.
    if (sent.length === 0 && payload.stoppedBy === undefined && !(yield* swap.started(threadId))) {
      const returned = yield* returnFromSwap(
        commandId,
        threadId,
        unfinished.map((delivery) => delivery.delivery_id),
        payload.detail,
      );
      if (returned !== undefined) return { effects: [...effects, ...returned.effects] };
    }
    const plan: SettlePlan = {
      after: "exit",
      ...(payload.stoppedBy === undefined ? {} : { stoppedBy: payload.stoppedBy }),
      ...(open === undefined ? {} : { turnId: open.turn_id }),
      why: `Your headless process exited unexpectedly (${payload.detail}), so Regent started a new one.`,
      detail: payload.detail,
    };
    if (sent.length === 0) {
      const resumed = yield* afterSettle(commandId, threadId, now, plan, Resume.NOTHING_RESOLVED);
      return { effects: [...effects, ...resumed.effects] };
    }
    // What the process was sent is settled on the harness's record, and the verdict resumes the
    // Thread (ADR-0017). A delivery scheduled behind it waits too, so it keeps its order and
    // writes nothing the settle would read.
    const waiting = (yield* moves.move("settling", { threadId }, { unclaimedOnly: true })).events;
    yield* stage(waiting);
    return {
      effects: [...effects, settleEffect(commandId, plan)],
      ...(waiting.length === 0
        ? {}
        : {
            cancelPendingEffects: {
              effectTypes: [HEADLESS_DELIVER_EFFECT, HEADLESS_STEER_EFFECT],
              pendingOnly: true,
              reason: "Its Thread's process exited, and what it was sent is being settled.",
            },
          }),
    };
  });

  /**
   * Resumes the Thread after an exit, recovery, detach, or an attached TUI's check, once what was
   * sent is settled (#413, #414, #560): `./resume.ts` decides what resumes it.
   */
  const afterSettle = Effect.fn("HeadlessModule.afterSettle")(function* (
    commandId: string,
    threadId: string,
    now: number,
    plan: SettlePlan,
    verdict: Resume.Verdict,
  ) {
    const resumed = yield* Resume.afterVerdict(
      { decisions, inbox, continuations, phases },
      commandId,
      threadId,
      now,
      plan,
      verdict,
    );
    // A Thread that just changed harness goes back when the new one ran no turn, and past the
    // crash-loop cap, instead of stopping.
    const ranNoTurn =
      plan.after === "exit" && plan.stoppedBy === undefined && !(yield* swap.started(threadId));
    const capped = resumed.events.some((event) => event.type === InboxHeld.name);
    if ((ranNoTurn || capped) && "why" in plan) {
      const returned = yield* returnFromSwap(commandId, threadId, [], plan.detail);
      if (returned !== undefined) return returned;
    }
    yield* stage(resumed.events);
    return { effects: resumed.effects };
  });

  /** The Thread's launch settings: where its harness keeps its record can come from `[launch] env`. */
  const launchSettingsOf = Effect.fn("HeadlessModule.launchSettingsOf")(function* (
    threadId: string,
  ) {
    const row = yield* readThread(sql, threadId);
    return row === undefined ? roleLaunchSettings(null) : threadLaunchSettings(options, row);
  });

  /**
   * Asks the harness's record for a verdict on each delivery a gone process was sent (#413). A
   * delivery sent before regent stored its text, a harness with no reader, and a record that
   * still can't be read on the effect's last attempt all give `unknown`.
   */
  const settleVerdicts = Effect.fn("HeadlessModule.settleVerdicts")(function* (
    thread: ThreadRow,
    deliveries: ReadonlyArray<ReadModel.DeliveryRow>,
    mode: EvidenceSpec["mode"],
    lastAttempt: boolean,
    live = false,
  ) {
    const asked = deliveries.flatMap((delivery) =>
      delivery.sent_text === null || delivery.sent_at === null
        ? []
        : [
            {
              deliveryId: delivery.delivery_id,
              text: delivery.sent_text,
              sentAt: delivery.sent_at,
              ...(delivery.input_id === null ? {} : { inputId: delivery.input_id }),
              ...(delivery.sent_checkpoint === null
                ? {}
                : { checkpoint: delivery.sent_checkpoint }),
            },
          ],
    );
    const reader = options.harnesses.get(thread.harness)?.evidence;
    const settings = yield* launchSettingsOf(thread.thread_id);
    const read =
      reader === undefined || asked.length === 0 || thread.session_ref === null
        ? {}
        : yield* reader({
            cwd: thread.cwd,
            sessionRef: thread.session_ref,
            env: threadEnv(settings.env),
            launchArgs: settings.args,
            mode,
            ...(live ? { live } : {}),
            deliveries: asked,
          }).pipe(Effect.catch((error) => (lastAttempt ? Effect.succeed({}) : Effect.fail(error))));
    return deliveries.map((delivery) => {
      const finding = read[delivery.delivery_id] ?? ("unknown" as const);
      return {
        deliveryId: delivery.delivery_id,
        ...(typeof finding === "string" ? { verdict: finding } : finding),
      };
    });
  });

  /**
   * Hands a scheduled delivery to its Thread's process: as a prompt after the running turn, or
   * steered into it. Idempotent: a delivery already handled by an earlier run, or cancelled,
   * is never prompted twice.
   */
  const deliveryEffect = (kind: DeliveryKind) =>
    effect(DeliverEffectPayload, {
      processBound: true,
      execute: Effect.fn("HeadlessModule.executeDelivery")(
        function* ({ threadId, payload, attempt }) {
          if (threadId === undefined) return;
          // The daemon stops before this runs again; the next start's recovery puts the
          // delivery's Messages back in the inbox.
          if (quiescing) return again(STOP_GRACE);
          // A failure after the send is never retried (ADR-0017). The harness's refusal puts the
          // delivery back; after any other, the Supervisor stopped the process, whose exit settles it.
          const failedToSend = Effect.fn("HeadlessModule.failedToSend")(function* (
            failure: DriverError | InputRefused,
          ) {
            if (
              failure._tag === "InputRefused" &&
              (yield* moves.movable(payload.deliveryId, "refused")) !== undefined
            ) {
              return {
                type: DELIVERY_REFUSED,
                threadId,
                payload: { deliveryId: payload.deliveryId, error: failure.message },
              };
            }
            if ((yield* moves.movable(payload.deliveryId, "retries-exhausted")) === undefined) {
              return undefined;
            }
            if (attempt < MAX_EFFECT_ATTEMPTS) return yield* failure;
            return {
              type: DELIVERY_FAIL,
              threadId,
              payload: { deliveryId: payload.deliveryId, error: failure.message },
            };
          });
          const found = yield* moves.movable(payload.deliveryId, "send");
          if (found === undefined) return;
          const { messages } = found;
          if (messages.length === 0) return;
          // A replacement session's first prompt opens with its seed (#14), and the first prompt
          // after a driver-reported compaction with the context reminder (`ContextOwed`).
          const thread = yield* threadById(threadId);
          const harness = thread === undefined ? undefined : options.harnesses.get(thread.harness);
          const attached = yield* phases.is(threadId, Phase.takenFromHeadless);
          // An attached pi or Claude TUI's hook gives the role and seed to whichever turn starts
          // first, so a Message pushed there carries neither (`Inbox.joinPrompt`, #847).
          const hookJoins = attached && harness?.roleInstructions === "prompt";
          const seed = hookJoins ? undefined : yield* seedOpening(sql, options, threadId);
          // A stopped Thread hears why with whatever next wakes it (#50).
          const note = thread?.pending_note ?? null;
          const {
            prompt: messagesPrompt,
            headline,
            skill: messageSkill,
            skills: messageSkills,
          } = yield* inbox.promptFor(threadId, messages);
          // The Thread's first Message opens with its role's instructions (#44, story 87), unless
          // a turn the user typed took them first (#842) or the session holds them (#844).
          const role =
            thread === undefined ||
            hookJoins ||
            sessionHoldsRole(harness?.roleInstructions) ||
            seed?.givesRole === true ||
            !(yield* decisions.roleDue(threadId))
              ? undefined
              : threadRoleBlock(options, thread);
          const opened = (text: string) =>
            [role, seed?.text, note, text]
              .filter((part) => part !== undefined && part !== null)
              .join("\n\n");
          const prompt = opened(messagesPrompt);
          // A skill the Message opens with keeps its arguments first, and regent's notes after them.
          const skill: SkillInvocation | undefined = messageSkill && {
            name: messageSkill.name,
            args: [messageSkill.args, role, seed?.text, note]
              .filter((part) => part !== undefined && part !== null && part !== "")
              .join("\n\n"),
          };
          if (attached) {
            // Attached: through the TUI's adapter, the send recorded for the TUI's lease just
            // before the push. If it has no adapter, the Messages go back to the inbox, and the
            // next adapter's registration delivers them.
            const lease = yield* readModel.lease(threadId);
            if (lease === undefined) {
              return yield* failedToSend(
                new DriverError({ operation: "record the send", detail: "no TUI holds the lease" }),
              );
            }
            // Where the session's record stands before the TUI can take it: its receipt comes
            // after (#909).
            const sendCheckpoint =
              thread === undefined
                ? undefined
                : options.harnesses.get(thread.harness)?.sendCheckpoint;
            const checkpoint =
              sendCheckpoint === undefined || thread?.session_ref == null
                ? undefined
                : yield* sendCheckpoint({
                    cwd: thread.cwd,
                    sessionRef: thread.session_ref,
                    env: threadEnv((yield* launchSettingsOf(threadId)).env),
                  });
            const pushed = yield* Effect.result(
              adapters.push(
                threadId,
                {
                  type: "deliver",
                  deliveryId: payload.deliveryId,
                  prompt,
                  ...(headline === undefined ? {} : { headline }),
                  deliverAs: kind === "steer" ? "steer" : "followUp",
                },
                Supervisor.recordSend(engine, {
                  threadId,
                  deliveryId: payload.deliveryId,
                  text: prompt,
                  generation: lease.generation,
                  ...(checkpoint === undefined ? {} : { checkpoint }),
                }),
              ),
            );
            if (pushed._tag === "Failure") return yield* failedToSend(pushed.failure);
            return pushed.success
              ? {
                  type: DELIVERY_CONFIRM,
                  threadId,
                  payload: { deliveryId: payload.deliveryId, disposition: "queued" },
                }
              : {
                  type: Reports.INPUT_DROPPED,
                  threadId,
                  payload: { deliveryId: payload.deliveryId },
                };
          }
          // Only a workspace has a provider to make it again; a Thread outside any project runs in
          // a directory the user made, which regent never recreates. A running turn is left to finish.
          if (
            thread?.project === NO_PROJECT &&
            realDirectory(thread.cwd) === undefined &&
            (yield* readModel.openTurn(threadId)) === undefined
          ) {
            return {
              type: DIRECTORY_MISSING,
              threadId,
              payload: { deliveryId: payload.deliveryId, cwd: thread.cwd },
            };
          }
          const said: Supervisor.Prompt = {
            text: prompt,
            ...(skill === undefined ? {} : { skill }),
            ...(messageSkills === undefined
              ? {}
              : {
                  skills: {
                    selected: messageSkills.selected,
                    write: (form) => opened(messageSkills.write(form)),
                  },
                }),
          };
          const sent = yield* Effect.result(
            kind === "steer"
              ? supervisor.steer(threadId, payload.deliveryId, said)
              : supervisor.deliver(threadId, payload.deliveryId, said),
          );
          if (sent._tag === "Success") {
            return {
              type: DELIVERY_CONFIRM,
              threadId,
              payload: {
                deliveryId: payload.deliveryId,
                disposition: sent.success.disposition,
                ...(sent.success.late ? { late: true } : {}),
              },
            };
          }
          if (sent.failure._tag === "SessionLost") {
            const lease = yield* readModel.lease(threadId);
            return {
              type: SESSION_LOST,
              threadId,
              payload: {
                deliveryId: payload.deliveryId,
                lost: lostReport(sent.failure),
                holderAlive: lease !== undefined && isSameProcess(lease.pid, lease.process_start),
              },
            };
          }
          return yield* failedToSend(sent.failure);
        },
        (run, { threadId }) => (threadId === undefined ? run : whileDelivering(threadId, run)),
      ),
    });

  /** A swap waiting for a brief hears how its turn or delivery ended (#851). */
  const nudgeSwap = Effect.fn("HeadlessModule.nudgeSwap")(function* (event: StoredEvent) {
    const thread = event.threadId == null ? undefined : yield* threadById(event.threadId);
    return (thread?.pending_swap ?? null) === null ? [] : [Decisions.swapEffect(event.sequence)];
  });

  return {
    name: "headless",
    reactions: [
      // A completed turn may yet be failed by its harness's later check: the ledger reports it.
      reaction(TurnEndedEvent, (event) =>
        event.payload.outcome === "completed" ? Effect.succeed([]) : nudgeSwap(event),
      ),
      reaction(Decisions.DeliveryFailed, nudgeSwap),
      reaction(Decisions.DeliveryCancelled, nudgeSwap),
      reaction(LeaseReleased, nudgeSwap),
    ],
    commands: {
      ...approvals.commands,
      ...attachedRecovery.commands,
      [MESSAGE_SEND]: command(MessageSend, (command, { now }) =>
        Effect.gen(function* () {
          const { commandId, threadId, payload } = command;
          if (threadId === undefined) return yield* reject("A Message needs a Thread.");
          // An agent proves which Thread it speaks for, a hook is itself (ADR-0015), and an
          // agent's shell that cannot show its Thread is an unidentified agent (#773); anything
          // else is the user.
          const sender =
            payload.from === undefined ? undefined : yield* authenticateAgent(sql, payload.from);
          const actor = actorOf(command, sender);
          const { afterMs } = payload;
          // Only a delayed Message to itself is a Thread's own later wake (#388).
          if (sender?.thread_id === threadId && afterMs === undefined) {
            return yield* reject(
              "A Thread cannot send a Message to itself, except one delayed with `after` to wake itself later.",
            );
          }
          const thread = yield* threadById(threadId);
          if (thread === undefined) return yield* reject(`No Thread has id ${threadId}.`);
          if (isArchived(thread)) {
            return yield* reject(
              `Thread ${qualifiedName(thread)} is archived, so a Message to it would never be delivered.`,
            );
          }
          const mentions = payload.mentions ?? [];
          const misplaced = mentionsProblem(payload.body, mentions);
          if (misplaced !== undefined) return yield* reject(misplaced);
          const deliveryMode = payload.deliveryMode ?? "queue";
          if (options.harnesses.driver(thread.harness) === undefined) {
            return yield* reject(
              `Regent cannot run ${thread.harness} Threads headless yet, so ${qualifiedName(thread)} cannot receive Messages.`,
            );
          }
          // The sender knows the id before the Daemon answers, so Chat can tell its own Message.
          const messageId = commandId;
          // A delayed Message of the user's is their speaking to the Thread neither now nor at its time:
          // a stop they make meanwhile still holds it.
          const fromHuman = actor === "human" && afterMs === undefined;
          // The user speaking to the Thread answers the dialogs it could not ask them. Its Messages to
          // them stay open until they read them, so the open items and the unread Messages always agree. Read as
          // the command found them, before anything is staged.
          const answered = fromHuman
            ? [
                ...(yield* resolveAttention(
                  sql,
                  {
                    threadId,
                    kinds: [
                      "dialog-cancelled",
                      // No longer raised (#208), but items from before still clear.
                      "birth-fallback",
                      "lost-session",
                      "swap-failed",
                      "session-held",
                      "crash-loop",
                      "usage-limit-loop",
                      "session-diverged",
                    ],
                  },
                  "You sent the Thread a Message.",
                )),
                // The user has seen the expired approval, so continuation may run again.
                ...(yield* acknowledgeExpired(sql, threadId, "You sent the Thread a Message.")),
              ]
            : [];
          // The user's Message also resets the Wake budget, releases what it and their stop held, and
          // replaces a session held as lost (#7, #14, amendment 11 of #1): staged first, so the
          // send routes past them.
          const human = fromHuman ? yield* inbox.humanSends(thread) : { events: [], effects: [] };
          yield* stage(human.events);
          const delayed = afterMs === undefined ? undefined : { ms: afterMs, dueAt: now + afterMs };
          const sent = yield* inbox.send(commandId, thread, {
            messageId,
            sender: actor,
            senderName: sender === undefined ? actor : qualifiedName(sender),
            body: payload.body,
            mentions,
            deliveryMode,
            ...(delayed === undefined ? {} : { delayed }),
          });
          yield* stage([...sent.events, ...answered]);
          return {
            effects: [...sent.effects, ...human.effects],
            result: {
              messageId,
              outcome: sent.outcome,
              ...(sent.fallback === undefined ? {} : { fallback: sent.fallback }),
              ...(delayed === undefined
                ? {}
                : { dueAt: DateTime.formatIso(DateTime.makeUnsafe(delayed.dueAt)) }),
            },
          };
        }),
      ),
      [HARNESS_SWAP_APPLY]: command(HarnessSwapApply, ({ commandId, threadId }, { now }) =>
        threadId === undefined ? Effect.succeed({}) : swap.apply(commandId, threadId, now),
      ),
      [HARNESS_SWAP_CANCEL]: command(
        HarnessSwapCancel,
        ({ commandId, threadId, payload }, { now }) =>
          threadId === undefined
            ? Effect.succeed({})
            : swap.cancel(commandId, threadId, now, payload.reason),
      ),
      [MESSAGE_RELEASE]: command(MessageRelease, ({ commandId, threadId, payload }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          const message = yield* readModel.message(payload.messageId);
          // Archive failed it, or a replay already released it.
          if (message?.status !== "pending" || message.not_before === null) return {};
          const thread = yield* threadById(threadId);
          if (!isLive(thread)) return {};
          const sent = yield* inbox.release(commandId, thread, message);
          yield* stage(sent.events);
          return { effects: sent.effects };
        }),
      ),
      [DELIVERY_CONFIRM]: command(DeliveryConfirm, ({ commandId, threadId, payload }) =>
        Effect.gen(function* () {
          const delivering = (yield* moves.unfinished(payload.deliveryId))?.messages ?? [];
          // The send already made it `sent` (#412). Accepting it records when and moves nothing:
          // the Messages count as delivered when their turn starts, or when pi is idle again
          // having read them. A `handled` answer is evidence of reading: a prompt pi consumed
          // starts no turn, so it is delivered and done now.
          const moved =
            payload.disposition === "handled"
              ? (yield* moves.move("handled", [payload.deliveryId])).events
              : yield* moves.accept(payload.deliveryId);
          const events: Array<NewEvent> =
            payload.late === true && moved.length > 0 ? inbox.late(delivering) : [];
          events.push(...moved);
          if (threadId !== undefined) {
            // A delivery reached the harness, so neither an earlier failed one nor a missing
            // directory blocks the Thread.
            events.push(
              ...(yield* resolveAttention(
                sql,
                { threadId, kinds: ["headless-failure", "directory-missing"] },
                "A later delivery reached the Thread.",
              )),
            );
          }
          // Staged first, so the delivery's Wake budget counts a late steer's wake (#300).
          yield* stage(events);
          if (threadId === undefined || payload.disposition !== "handled") return {};
          const next = yield* inbox.deliver(commandId, threadId, { cause: "delivery-handled" });
          yield* stage(next.events);
          return { effects: next.effects };
        }),
      ),
      // The send (#412, ADR-0017): committed just before the driver writes the prompt, and only
      // while the delivery is scheduled and the receiving process still holds the lease. It is
      // ordered against an attach's requeue, the process's exit, and a stop: whichever commits
      // first wins. A refusal fails the driver's write before it puts anything in the process.
      [Reports.DELIVERY_SEND]: command(DeliverySend, ({ threadId, payload }) =>
        Effect.gen(function* () {
          const found = yield* moves.movable(payload.deliveryId, "send");
          if (found === undefined || found.delivery.thread_id !== threadId) {
            return yield* reject(
              `Delivery ${payload.deliveryId} is not scheduled for this Thread, so it is not sent.`,
            );
          }
          const lease = yield* readModel.lease(found.delivery.thread_id);
          if (lease?.generation !== payload.generation) {
            return yield* reject(
              `The process the delivery was for (lease generation ${payload.generation}) no longer holds the Thread's lease.`,
            );
          }
          yield* stage(
            (yield* moves.move("send", [payload.deliveryId], {
              text: payload.text,
              generation: payload.generation,
              ...(payload.checkpoint === undefined ? {} : { checkpoint: payload.checkpoint }),
            })).events,
          );
          return {};
        }),
      ),
      // Recorded whatever the delivery's status: it can come after the turn that read it ended.
      [Reports.DELIVERY_EVIDENCE]: command(DeliveryEvidence, ({ threadId, payload }) =>
        Effect.gen(function* () {
          const known = yield* sql`
            SELECT 1 FROM deliveries
            WHERE delivery_id = ${payload.deliveryId} AND thread_id = ${threadId}
          `;
          if (known.length > 0) yield* stage([newEvent(DeliveryEvidenceRecorded, payload)]);
          return {};
        }),
      ),
      // A settle's verdict (#413, ADR-0017). It moves only deliveries still sent, so a replay
      // or a second settle changes nothing, then resumes the Thread as its plan says.
      [DELIVERY_SETTLE]: command(DeliverySettle, ({ commandId, threadId, payload }, { now }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          const thread = yield* threadById(threadId);
          if (!isLive(thread)) return {};
          const events: Array<NewEvent> = [];
          const requeued = new Set<string>();
          let cutTurnId: string | undefined;
          for (const { deliveryId, verdict, inputId } of payload.verdicts) {
            const settled = yield* moves.settle(deliveryId, verdict);
            if (settled === undefined || settled.delivery.thread_id !== threadId) continue;
            events.push(...settled.events);
            if (inputId !== undefined) {
              events.push(newEvent(DeliveryEvidenceRecorded, { deliveryId, inputId }));
            }
            for (const id of settled.messageIds) requeued.add(id);
            if (settled.cause !== "settled-read") continue;
            // A turn's start would have made it done, so the ledger has no turn for it.
            const read = yield* ledger.readWhileGone(
              threadId,
              deliveryId,
              settled.delivery.sent_at,
              payload.plan.detail,
            );
            events.push(...read.events);
            cutTurnId = read.turnId;
          }
          // The effect's report has its id, so only a detach's, which settles once, resumes
          // with nothing moved.
          if (events.length === 0 && payload.plan.after !== "detach") return {};
          yield* stage(events);
          return yield* afterSettle(commandId, threadId, now, payload.plan, {
            requeued,
            cutTurnId,
          });
        }),
      ),
      [DELIVERY_FAIL]: command(DeliveryFail, ({ commandId, threadId, payload }, { now }) =>
        Effect.gen(function* () {
          const found = yield* moves.movable(payload.deliveryId, "retries-exhausted");
          if (found === undefined) return {};
          // A harness the Thread just changed to could not start: it goes back, with its Messages.
          const returned = yield* returnFromSwap(
            commandId,
            threadId,
            [payload.deliveryId],
            payload.error,
          );
          if (returned !== undefined) return returned;
          const messageIds = found.messages.map((message) => message.message_id);
          const failed = (yield* moves.move("retries-exhausted", [payload.deliveryId], {
            error: payload.error,
          })).events;
          if (threadId === undefined) {
            yield* stage(failed);
            return {};
          }
          const thread = yield* threadById(threadId);
          const raised = yield* openAttention(sql, commandId, now, {
            kind: "headless-failure",
            threadId,
            causeKey: `headless-failure:${threadId}`,
            summary: `Regent could not deliver ${messageIds.length} Message(s) to ${thread === undefined ? threadId : qualifiedName(thread)} after ${MAX_EFFECT_ATTEMPTS} attempts: ${payload.error}`,
            hint: "The Messages failed and were not delivered. Check `regent show` and the daemon log, fix the cause, then send again. This clears when a delivery reaches the Thread.",
          });
          yield* stage([...failed, ...raised.events]);
          // Messages that queued behind the failed delivery get their own attempt.
          const next = yield* inbox.deliver(commandId, threadId, { cause: "delivery-failed" });
          yield* stage(next.events);
          return { effects: next.effects };
        }),
      ),
      // The harness refused the prompt it was sent (ADR-0017): its Messages go back to the inbox,
      // in their arrival slots, and go out with the next delivery, not at once, so a harness that
      // refuses every prompt cannot loop. The user sees why until a delivery reaches the Thread.
      [DELIVERY_REFUSED]: command(DeliveryRefused, ({ commandId, threadId, payload }, { now }) =>
        Effect.gen(function* () {
          const returned = yield* returnFromSwap(
            commandId,
            threadId,
            [payload.deliveryId],
            payload.error,
          );
          if (returned !== undefined) return returned;
          const requeued = yield* moves.move("refused", [payload.deliveryId]);
          if (requeued.deliveryIds.size === 0) return {};
          yield* stage(requeued.events);
          if (threadId === undefined) return {};
          const thread = yield* threadById(threadId);
          const raised = yield* openAttention(sql, commandId, now, {
            kind: "headless-failure",
            threadId,
            causeKey: `headless-failure:${threadId}`,
            summary: `${thread === undefined ? threadId : qualifiedName(thread)} refused ${requeued.messageIds.size} Message(s): ${payload.error}`,
            hint: "The Messages are back in the Thread's inbox and go out with its next delivery. Check `regent show` and the daemon log. This clears when a delivery reaches the Thread.",
          });
          yield* stage(raised.events);
          return {};
        }),
      ),
      // The harness read a steer into its running turn: its Messages are delivered.
      [Reports.STEER_READ]: command(SteerRead, ({ payload }) =>
        Effect.gen(function* () {
          yield* stage((yield* moves.move("read", [payload.deliveryId], { steered: true })).events);
          return {};
        }),
      ),
      // The turn ended before the harness read the steer, so it runs as the next prompt: the
      // delivery stays accepted, and its turn's start delivers it.
      [Reports.STEER_LATE]: command(SteerLate, ({ payload }) =>
        Effect.gen(function* () {
          const found = yield* moves.sent(payload.deliveryId);
          if (found === undefined) return {};
          yield* stage(inbox.late(found.messages));
          return {};
        }),
      ),
      // The harness dropped the prompt unread: its Messages go back to the inbox, in their
      // arrival slots, and go out with the next delivery.
      [Reports.INPUT_DROPPED]: command(InputDropped, ({ commandId, threadId, payload }) =>
        Effect.gen(function* () {
          const requeued = yield* moves.move("input-dropped", [payload.deliveryId]);
          if (requeued.deliveryIds.size === 0) return {};
          yield* stage(requeued.events);
          if (threadId === undefined) return {};
          const next = yield* inbox.deliver(commandId, threadId, { cause: "delivery-dropped" });
          yield* stage(next.events);
          return { effects: next.effects };
        }),
      ),
      // The running turn stopped for an interrupt-mode Message, or ended first.
      [INTERRUPT_SETTLED]: command(InterruptSettled, ({ commandId, threadId, payload }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          const settled = yield* inbox.interruptSettled(
            commandId,
            threadId,
            payload.messageId,
            payload.result === "idle",
          );
          yield* stage(settled.events);
          return { effects: settled.effects };
        }),
      ),
      [Reports.HEADLESS_STARTED]: command(
        HeadlessStarted,
        ({ commandId, threadId, payload }, { now }) =>
          decideStarted(commandId, threadId, payload, now),
      ),
      [Reports.HEADLESS_SESSION_CHANGED]: command(
        HeadlessSessionChanged,
        ({ commandId, threadId, payload }, { now }) =>
          threadId === undefined
            ? Effect.succeed({})
            : ledger.record(commandId, threadId, now, DRIVER_EVENTS, {
                type: "session-changed",
                sessionRef: payload.sessionRef,
              }),
      ),
      [Reports.HEADLESS_CONTEXT_COMPACTED]: command(HeadlessContextCompacted, ({ threadId }) =>
        Effect.gen(function* () {
          const thread = threadId === undefined ? undefined : yield* threadById(threadId);
          if (!isLive(thread)) return {};
          if (options.harnesses.get(thread.harness)?.contextReinjection !== "driver") return {};
          const reminder = yield* contextReminder(sql, options, {
            threadId: thread.thread_id,
            kind: "compact",
          });
          if (reminder === undefined) return {};
          yield* stage([newEvent(ContextOwed, { text: reminder })]);
          return {};
        }),
      ),
      [Reports.HEADLESS_DIALOG_CANCELLED]: command(
        HeadlessDialogCancelled,
        ({ commandId, threadId, payload }, { now }) =>
          Effect.gen(function* () {
            if (threadId === undefined) return {};
            const thread = yield* threadById(threadId);
            if (!isLive(thread)) return {};
            const raised = yield* openAttention(sql, commandId, now, {
              kind: "dialog-cancelled",
              threadId,
              causeKey: `dialog-cancelled:${threadId}`,
              summary: `${qualifiedName(thread)} ${dialogText(payload)}`,
              hint:
                payload.method === "ExitPlanMode"
                  ? `Answer with \`regent send ${qualifiedName(thread)} "..."\`, which clears this. To let it implement the plan, first change its permission mode with \`regent set ${qualifiedName(thread)} --permission-mode <mode>\`.`
                  : `Tell the agent what it needs with \`regent send ${qualifiedName(thread)} "..."\`, which clears this.`,
            });
            yield* stage(raised.events);
            return {};
          }),
      ),
      [Reports.HEADLESS_EXITED]: command(
        HeadlessExited,
        ({ commandId, threadId, payload }, { now }) =>
          decideExited(commandId, threadId, payload, now),
      ),
      // A delivery's start found the session lost. Its Messages go back to the inbox, and the
      // Thread recovers in a new session or waits for the user (#14).
      [SESSION_LOST]: command(SessionLost, ({ commandId, threadId, payload }, { now }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          const requeued = yield* moves.move("session-lost", [payload.deliveryId]);
          if (requeued.deliveryIds.size === 0) return {};
          yield* stage(requeued.events);
          return yield* decideLost(commandId, threadId, now, {
            lost: payload.lost,
            holderAlive: payload.holderAlive,
          });
        }),
      ),
      // A delivery's start found the Thread's directory missing (#242). Its Messages go back to
      // the inbox, which holds them while the item is open and the directory is still gone
      // (`inbox.ts`); the idle process that ran in the old directory stops, so the next turn
      // starts in whatever is there then.
      [DIRECTORY_MISSING]: command(DirectoryMissing, ({ commandId, threadId, payload }, { now }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          const requeued = yield* moves.move("directory-missing", [payload.deliveryId]);
          if (requeued.deliveryIds.size === 0) return {};
          yield* stage(requeued.events);
          const thread = yield* threadById(threadId);
          if (!isLive(thread)) return {};
          const label = qualifiedName(thread);
          const raised = yield* openAttention(sql, commandId, now, {
            kind: "directory-missing",
            threadId,
            causeKey: `directory-missing:${threadId}`,
            summary: `${label} is outside any project, and its directory ${payload.cwd} is missing, so no turn can start. Its Messages wait in its inbox.`,
            hint: `Put the directory back (Regent never recreates it): the next Message to the Thread then runs it. A Message from you (\`regent send ${label} "..."\`) always tries again. If it is gone for good, archive the Thread with \`regent archive ${label}\`.`,
          });
          yield* stage(raised.events);
          return {
            effects: [{ id: `effect:stop:${commandId}`, type: HEADLESS_STOP_EFFECT, payload: {} }],
          };
        }),
      ),
      // Driver events pass straight to the Turn ledger: the Supervisor already named the turn
      // and the delivery that started it.
      [Reports.TURN_STARTED]: command(TurnStarted, ({ commandId, threadId, payload }, { now }) =>
        threadId === undefined
          ? Effect.succeed({})
          : ledger.record(commandId, threadId, now, DRIVER_EVENTS, {
              type: "turn-started",
              turnId: payload.turnId,
              ...(payload.deliveryId === undefined ? {} : { deliveryId: payload.deliveryId }),
              byHuman: payload.byHuman === true,
            }),
      ),
      [Reports.TURN_ENDED]: command(TurnEnded, ({ commandId, threadId, payload }, { now }) =>
        threadId === undefined
          ? Effect.succeed({})
          : ledger.record(commandId, threadId, now, DRIVER_EVENTS, {
              type: "turn-ended",
              turnId: payload.turnId,
              outcome: payload.outcome,
              ...(payload.finalText === undefined ? {} : { finalText: payload.finalText }),
              ...(payload.finalItemId === undefined ? {} : { finalItemId: payload.finalItemId }),
              humanStopped: payload.byHuman === true && payload.outcome === "interrupted",
              dropped: [],
              ...(payload.failure === undefined ? {} : { failure: payload.failure }),
            }),
      ),
      // The user or an agent resets the Wake budget by hand; what it held goes out if the Thread is
      // idle. The user's stop still holds the inbox until they speak to the Thread (#117). An
      // agent's reset records its Thread, and the text names it (#765, ADR-0020).
      [WAKE_BUDGET_RESET]: command(WakeBudgetReset, (sent) =>
        Effect.gen(function* () {
          const { commandId, threadId, payload } = sent;
          if (threadId === undefined) return yield* reject("A budget reset needs a Thread.");
          const agent =
            payload.from === undefined ? undefined : yield* authenticateAgent(sql, payload.from);
          const thread = yield* threadById(threadId);
          if (thread === undefined) return yield* reject(`No Thread has id ${threadId}.`);
          if (isArchived(thread)) {
            return yield* reject(`Thread ${qualifiedName(thread)} is archived.`);
          }
          const reset = yield* inbox.resetBudget(
            threadId,
            agent !== undefined
              ? `${qualifiedName(agent)} reset the Wake budget.`
              : sent.unidentifiedAgent === true
                ? "An unidentified agent reset the Wake budget."
                : "You reset the Wake budget.",
            actorOf(sent, agent),
          );
          yield* stage(reset.events);
          const next = yield* inbox.deliver(commandId, threadId, { cause: "wake-budget-reset" });
          yield* stage(next.events);
          return {
            effects: [...reset.effects, ...next.effects],
            result: {
              left: budgetSize(),
              released: reset.released.size,
            },
          };
        }),
      ),
      ...translated,
      [ACCOUNT_LIFT]: command(AccountLift, ({ commandId, payload }) =>
        Effect.gen(function* () {
          const lifted = yield* accounts.lift(commandId, payload.account, payload.pausedUntil);
          yield* stage(lifted.events);
          return { effects: lifted.effects };
        }),
      ),
      [ACCOUNT_RESUME]: command(AccountResume, ({ commandId, threadId }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          const resumed = yield* continuations.afterUsageLimit(
            commandId,
            threadId,
            Accounts.resumesAfterUsageLimit(options.configDir),
          );
          yield* stage(resumed.events);
          return { effects: resumed.effects };
        }),
      ),
      [Reports.HEADLESS_IDLE_ARMED]: command(HeadlessIdleArmed, ({ payload }) =>
        Effect.succeed({
          effects: [
            {
              id: `effect:idle:${payload.generation}:${payload.arm}`,
              type: HEADLESS_IDLE_EFFECT,
              payload,
              delayMs: Duration.toMillis(Supervisor.idleTimeout(options.configDir)),
            },
          ],
        }),
      ),
      // A watched turn's silence clock started again: its earlier item, if any, resolves (#385).
      [Reports.TURN_WATCH_ARMED]: command(TurnWatchArmed, ({ threadId, payload }, { now }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          yield* stage(yield* resolveSilent(threadId, "Its harness reported again."));
          return {
            effects: [
              {
                id: `effect:turn-silence:${payload.turnId}:${payload.watch}`,
                type: TURN_SILENCE_EFFECT,
                payload,
                delayMs: Math.max(0, payload.dueAt - now),
              },
            ],
          };
        }),
      ),
      [Reports.TURN_SILENT]: command(TurnSilent, ({ commandId, threadId, payload }, { now }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          // The ledger's turn, which a hook may already have ended.
          const open = yield* readModel.openTurn(threadId);
          if (open === undefined) return {};
          // It waits for the user's answer, which `approval-pending` already asks of them.
          if ((yield* pendingApprovals(sql, threadId)).length > 0) return {};
          const thread = yield* threadById(threadId);
          if (!isLive(thread)) return {};
          const label = qualifiedName(thread);
          // The Request whose requester waits on this turn: the oldest, when it serves several.
          const served = (yield* Requests.servedRequests(sql, threadId))[0];
          const opened = yield* openAttention(sql, commandId, now, {
            kind: "turn-silent",
            threadId,
            causeKey: `turn-silent:${open.turn_id}`,
            ...(served === undefined ? {} : { requestId: served.request_id }),
            summary: `${label}'s turn ${open.turn_id} has had no event from its harness for ${silentFor(payload.silentForMs)}${payload.tool === undefined ? "" : `, while ${payload.tool} runs`}.`,
            hint: `See what it last did with \`regent peek ${label}\`. regent stopped nothing: \`regent stop ${label}\` ends the turn. This clears at the turn's next event, or its end.`,
          });
          yield* stage(opened.events);
          return {};
        }),
      ),
      [Reports.TURN_SILENCE_OVER]: command(TurnSilenceOver, ({ threadId, payload }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          yield* stage(yield* resolveSilent(threadId, payload.resolution));
          return {};
        }),
      ),
      // The daemon is stopping as planned (`regent daemon stop`, or a signal): the turn it is
      // about to cut is continued by the next start, free (#13).
      [Reports.HEADLESS_STOPPING]: command(HeadlessStopping, ({ threadId }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          const open = yield* readModel.openTurn(threadId);
          const delivering = (yield* readModel.unfinishedDeliveries(threadId)).length > 0;
          if (open === undefined && !delivering) return {};
          yield* stage([newEvent(ResumePlanned, { turnId: open?.turn_id ?? null })]);
          return {};
        }),
      ),
      // Crash recovery for one Thread (#13), at daemon start after the process-bound effects
      // were cancelled and before the worker runs (amendment 1 of #1). Its lease holder was
      // checked by pid and start time: a headless process is gone (recovery
      // killed any survivor), and an attached TUI may still run.
      // - An attached TUI still running stays attached, as does an attach whose wrapper claimed
      //   it and still runs (#521). Its adapter reconnects and gets what waited, including
      //   deliveries the cancelled effects never made.
      // - Otherwise the lease is released, the approvals of the lost process expire, scheduled
      //   deliveries go back to the inbox, and the holder kind's transition runs: an attach whose
      //   TUI died or never opened detaches; a headless Thread cut mid-turn is continued, and
      //   one whose delivery the crash cut gets it again, under the crash-loop cap. A turn a
      //   planned stop cut is continued free. What the lost process was sent is settled on the
      //   harness's record first, and the verdict continues the Thread (#413).
      [HEADLESS_RECOVER]: command(HeadlessRecover, ({ commandId, threadId, payload }, { now }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          // The process whose silence opened it is gone.
          const events: Array<NewEvent> = [
            ...(yield* resolveSilent(threadId, "The daemon restarted.")),
          ];
          const planned = (yield* sql<{ readonly turn_id: string | null }>`
            SELECT turn_id FROM planned_resumes WHERE thread_id = ${threadId}
          `)[0];
          if (planned !== undefined) events.push(newEvent(ResumeTaken, {}));
          const lease = yield* readModel.lease(threadId);
          // The attach module says what the restart does to the Thread's attach: it waits on for
          // its workspace, ends now, stays with its wrapper or TUI, or detaches.
          const s = yield* phases.snapshot(threadId);
          const restart =
            s === undefined
              ? undefined
              : { attached: s, ...Phase.afterRestart(s, payload.attachedAlive) };
          if (restart?.outcome === "ended") events.push(...restart.events);
          if (restart?.outcome === "stays") {
            const { attached } = restart;
            events.push(...(yield* moves.move("recovery", { threadId })).events);
            if (Phase.adapterRegistered(attached)) {
              events.push(newEvent(AttachAdapter, { connection: null }));
            }
            yield* stage(events);
            // Its TUI may have ended a turn, or been handed a delivery, while no daemon heard
            // (#560): the transcript says.
            return { effects: yield* attachedRecovery.afterRestart(commandId, attached, now) };
          }
          // The process that asked is gone, so its approvals expire and hold continuation
          // until the user speaks to the Thread (amendment 9 of #1).
          const orphaned = yield* expireApprovals(sql, commandId, now, {
            threadId,
            reason: "the daemon restarted",
            afterCrash: true,
          });
          if (restart?.outcome === "detaches") {
            yield* stage([...events, ...orphaned.events]);
            const detached = yield* detach(
              { decisions, inbox, moves, continuations, phases },
              commandId,
              now,
              restart.attached,
              restart.detail,
              { afterCrash: true, humanStopped: payload.humanStopped === true },
            );
            return { effects: [...orphaned.effects, ...(detached.effects ?? [])] };
          }
          if (lease !== undefined && lease.holder_kind !== "attached") {
            // regent last knew the session when the last daemon last recorded something for the
            // Thread, give or take its holder's own last writes: a prompt written later, while
            // no daemon ran, was not its process's.
            const lastSeen = (yield* sql<{ readonly occurred_at: number }>`
              SELECT occurred_at FROM events WHERE thread_id = ${threadId}
              ORDER BY sequence DESC LIMIT 1
            `)[0]?.occurred_at;
            const leftAt =
              lastSeen === undefined
                ? undefined
                : Math.min(now, lastSeen + CRASHED_HOLDER_WRITE_GRACE_MS);
            events.push(
              newEvent(LeaseReleased, {
                generation: lease.generation,
                detail: "the previous daemon ended",
                ...(leftAt === undefined ? {} : { leftAt }),
              }),
            );
          }
          const open = yield* readModel.openTurn(threadId);
          events.push(...(yield* cutOpenTurn(readModel, threadId, "the previous daemon ended")));
          const requeued = yield* moves.move("recovery", { threadId });
          events.push(...requeued.events);
          // Staged before resuming reads them: the ended attach no longer waits for its TUI, and
          // an expired approval blocks continuation.
          yield* stage([...events, ...orphaned.events]);
          // A settle the crash cut runs again, and its own verdict resumes the Thread (#413).
          const settling = yield* sql`
            SELECT 1 FROM effect_outbox
            WHERE thread_id = ${threadId} AND effect_type = ${SETTLE_EFFECT}
              AND status IN ('pending', 'running')
            LIMIT 1
          `;
          if (settling.length > 0) return { effects: orphaned.effects };
          const turnId = open?.turn_id ?? planned?.turn_id ?? undefined;
          const plan: SettlePlan = {
            after: "recovery",
            planned: planned !== undefined,
            ...(turnId === undefined ? {} : { turnId }),
            why:
              planned !== undefined
                ? "Regent was restarted (`regent daemon stop` or `regent daemon restart`), which stopped your turn."
                : "the Regent daemon ended unexpectedly, and your headless process with it.",
            detail: "the previous daemon ended",
            resend: [...requeued.messageIds],
          };
          // What the lost process was sent is settled first, and the verdict resumes the Thread.
          if ((yield* readModel.unsettledDeliveries(threadId)).length > 0) {
            return { effects: [...orphaned.effects, settleEffect(commandId, plan)] };
          }
          const resumed = yield* afterSettle(
            commandId,
            threadId,
            now,
            plan,
            Resume.NOTHING_RESOLVED,
          );
          return { effects: [...orphaned.effects, ...resumed.effects] };
        }),
      ),
    },
    projectors: [
      ...WakeBudget.projectors(sql),
      ...approvalProjectors(sql),
      projector(ThreadNoted, (event) => {
        const { note } = event.payload;
        return sql`
          UPDATE threads
          SET pending_note = CASE WHEN pending_note IS NULL THEN ${note}
            ELSE pending_note || char(10) || char(10) || ${note} END
          WHERE thread_id = ${event.threadId!}
        `.pipe(Effect.asVoid);
      }),
      projector(InboxHeld, (event) =>
        sql`
          INSERT INTO inbox_holds (thread_id, held_at, reason)
          VALUES (${event.threadId!}, ${event.occurredAt}, ${event.payload.reason ?? "human-stopped"})
          ON CONFLICT (thread_id) DO NOTHING
        `.pipe(Effect.asVoid),
      ),
      projector(ContinuationCounted, (event) =>
        sql`
          INSERT INTO automatic_continuations (thread_id, cause, created_at)
          VALUES (${event.threadId!}, ${event.payload.cause}, ${event.occurredAt})
        `.pipe(Effect.asVoid),
      ),
      // A pause already running is extended, never shortened; a lifted one starts again.
      // `paused_at` is when the pause took its end, which a reset's distance is measured from.
      projector(AccountPaused, (event) => {
        const p = event.payload;
        return sql`
          INSERT INTO paused_accounts (
            account, harness, paused_at, paused_until, reported, fallback_streak, paused_by
          ) VALUES (
            ${p.account}, ${p.harness}, ${event.occurredAt}, ${p.pausedUntil},
            ${p.reported ? 1 : 0}, ${p.fallbackStreak ?? 0}, ${event.threadId!}
          )
          ON CONFLICT (account) DO UPDATE SET
            fallback_streak = COALESCE(${p.fallbackStreak ?? null}, fallback_streak),
            paused_at = CASE WHEN lifted_at IS NULL AND excluded.paused_until <= paused_until
              THEN paused_at ELSE excluded.paused_at END,
            paused_by = CASE WHEN lifted_at IS NULL THEN paused_by ELSE excluded.paused_by END,
            reported = CASE WHEN lifted_at IS NOT NULL OR excluded.paused_until > paused_until
              THEN excluded.reported ELSE reported END,
            paused_until = CASE WHEN lifted_at IS NULL
              THEN MAX(paused_until, excluded.paused_until) ELSE excluded.paused_until END,
            lifted_at = NULL
        `.pipe(Effect.asVoid);
      }),
      projector(AccountLifted, (event) =>
        sql`
          UPDATE paused_accounts SET lifted_at = ${event.occurredAt}
          WHERE account = ${event.payload.account}
        `.pipe(Effect.asVoid),
      ),
      projector(AccountTurnCompleted, (event) =>
        sql`
          UPDATE paused_accounts
          SET fallback_streak = 0, lifted_at = COALESCE(lifted_at, ${event.occurredAt})
          WHERE account = ${event.payload.account}
        `.pipe(Effect.asVoid),
      ),
      projector(ResumePlanned, (event) =>
        sql`
          INSERT INTO planned_resumes (thread_id, turn_id, created_at)
          VALUES (${event.threadId!}, ${event.payload.turnId}, ${event.occurredAt})
          ON CONFLICT (thread_id) DO UPDATE SET
            turn_id = excluded.turn_id, created_at = excluded.created_at
        `.pipe(Effect.asVoid),
      ),
      projector(ResumeTaken, (event) =>
        sql`DELETE FROM planned_resumes WHERE thread_id = ${event.threadId!}`.pipe(Effect.asVoid),
      ),
      projector(InboxReleased, (event) =>
        sql`DELETE FROM inbox_holds WHERE thread_id = ${event.threadId!}`.pipe(Effect.asVoid),
      ),
      projector(MessageQueued, (event) => {
        const p = event.payload;
        return sql`
            INSERT INTO messages (
              message_id, thread_id, sender, body, requested_mode, outcome, status, created_at,
              budget_spent, request_id, request_part, not_before, mentions
            ) VALUES (
              ${p.messageId}, ${event.threadId!}, ${p.sender}, ${p.body}, ${p.deliveryMode}, ${p.outcome},
              'pending', ${event.occurredAt}, ${p.free === true ? 1 : 0}, ${p.requestId ?? null},
              ${p.requestPart ?? null}, ${p.notBefore ?? null},
              ${p.mentions === undefined ? null : encodeMentions(p.mentions)}
            )
          `.pipe(Effect.asVoid);
      }),
      projector(MessageReleased, (event) => {
        const p = event.payload;
        return sql`
            UPDATE messages SET not_before = NULL, outcome = ${p.outcome}
            WHERE message_id = ${p.messageId}
          `.pipe(Effect.asVoid);
      }),
      projector(
        DeliveryScheduled,
        Effect.fn("HeadlessModule.projectDeliveryScheduled")(function* (event) {
          const p = event.payload;
          yield* sql`
              INSERT INTO deliveries (delivery_id, thread_id, status, kind, created_at, updated_at)
              VALUES (
                ${p.deliveryId}, ${event.threadId!}, 'scheduled', ${p.kind},
                ${event.occurredAt}, ${event.occurredAt}
              )
            `;
          yield* sql`
              UPDATE messages SET status = 'delivering', delivery_id = ${p.deliveryId}
              WHERE ${sql.in("message_id", p.messageIds)}
            `;
        }),
      ),
      // The events that move a delivery, guarded by the transition table.
      ...Transitions.projectors(sql),
      projector(DeliveryEvidenceRecorded, ({ payload }) =>
        sql`
          UPDATE deliveries SET input_id = COALESCE(input_id, ${payload.inputId ?? null}),
            skill_loaded = COALESCE(skill_loaded, ${payload.skillLoaded ?? null})
          WHERE delivery_id = ${payload.deliveryId}
        `.pipe(Effect.asVoid),
      ),
      projector(DeliverySettled, (event) => {
        const p = event.payload;
        return p.verdict !== "unknown" || p.messageIds.length === 0
          ? Effect.void
          : sql`
              UPDATE messages SET possible_repeat = 1 WHERE ${sql.in("message_id", p.messageIds)}
            `.pipe(Effect.asVoid);
      }),
      projector(MessageOutcomeChanged, (event) => {
        const p = event.payload;
        return sql`
            UPDATE messages SET outcome = ${p.outcome} WHERE ${sql.in("message_id", p.messageIds)}
          `.pipe(Effect.asVoid);
      }),
      projector(
        MessageFailed,
        Effect.fn("HeadlessModule.projectMessageFailed")(function* (event) {
          const p = event.payload;
          yield* sql`
              UPDATE messages SET status = 'failed', failure = ${p.reason}
              WHERE ${sql.in("message_id", p.messageIds)}
            `;
        }),
      ),
      projector(LeaseAcquired, (event) => {
        const p = event.payload;
        return sql`
            INSERT INTO leases (
              thread_id, holder_kind, generation, pid, process_start, acquired_at, token_hash,
              session_role
            ) VALUES (
              ${event.threadId!}, ${p.holderKind}, ${p.generation}, ${p.pid}, ${p.processStart},
              ${event.occurredAt}, ${p.tokenHash}, ${p.sessionRole ?? null}
            )
            ON CONFLICT (thread_id) DO UPDATE SET
              holder_kind = excluded.holder_kind, generation = excluded.generation, pid = excluded.pid,
              process_start = excluded.process_start, acquired_at = excluded.acquired_at,
              token_hash = excluded.token_hash, session_role = excluded.session_role
          `.pipe(Effect.asVoid);
      }),
      projector(
        LeaseReleased,
        Effect.fn("HeadlessModule.projectLeaseReleased")(function* (event) {
          const p = event.payload;
          const released = yield* sql`
            DELETE FROM leases WHERE thread_id = ${event.threadId!} AND generation = ${p.generation}
            RETURNING thread_id
          `;
          if (released.length === 0) return;
          yield* sql`
            UPDATE threads SET session_left_at = ${p.leftAt ?? event.occurredAt}
            WHERE thread_id = ${event.threadId!}
          `;
        }),
      ),
      projector(
        SessionChanged,
        Effect.fn("HeadlessModule.projectSessionChanged")(function* (event) {
          const p = event.payload;
          if (p.previous !== null) {
            yield* sql`
                INSERT INTO superseded_sessions (thread_id, session_ref, superseded_at)
                VALUES (${event.threadId!}, ${p.previous}, ${event.occurredAt})
              `;
          }
          yield* sql`
              UPDATE threads SET session_ref = ${p.sessionRef}, session_ending = NULL,
                session_ending_generation = NULL, session_held = NULL, session_released = NULL,
                session_left_at = NULL
              WHERE thread_id = ${event.threadId!}
            `;
        }),
      ),
      projector(SessionEnding, (event) => {
        const p = event.payload;
        return sql`
            UPDATE threads SET session_ending = ${p.sessionRef}, session_ending_generation = ${p.generation}
            WHERE thread_id = ${event.threadId!}
          `.pipe(Effect.asVoid);
      }),
      projector(SessionHeld, (event) =>
        sql`
            UPDATE threads SET session_held = ${event.payload.sessionRef}
            WHERE thread_id = ${event.threadId!}
          `.pipe(Effect.asVoid),
      ),
      projector(SessionReleased, (event) =>
        sql`
            UPDATE threads SET session_held = NULL, session_released = ${event.payload.sessionRef}
            WHERE thread_id = ${event.threadId!}
          `.pipe(Effect.asVoid),
      ),
      projector(
        SessionReplaced,
        Effect.fn("HeadlessModule.projectSessionReplaced")(function* (event) {
          const p = event.payload;
          yield* sql`
              INSERT INTO superseded_sessions (thread_id, session_ref, superseded_at)
              VALUES (${event.threadId!}, ${p.previous}, ${event.occurredAt})
            `;
          yield* sql`
              UPDATE threads SET session_ref = NULL, session_seed = ${p.seed}, seed_reminds = 0, session_ending = NULL,
                session_ending_generation = NULL, session_held = NULL, session_released = NULL,
                session_left_at = NULL
              WHERE thread_id = ${event.threadId!}
            `;
        }),
      ),
      projector(Decisions.HarnessSwapAsked, (event) =>
        encodeJson(event.payload).pipe(
          Effect.flatMap(
            (pending) =>
              sql`UPDATE threads SET pending_swap = ${pending} WHERE thread_id = ${event.threadId!}`,
          ),
          Effect.asVoid,
        ),
      ),
      projector(Decisions.HarnessSwapTurnCompleted, (event) =>
        sql`
          UPDATE threads
          SET pending_swap = json_set(pending_swap, '$.completedTurn', ${event.payload.turnId})
          WHERE thread_id = ${event.threadId!} AND pending_swap IS NOT NULL
        `.pipe(Effect.asVoid),
      ),
      projector(Decisions.HarnessSwapCancelled, (event) =>
        sql`UPDATE threads SET pending_swap = NULL WHERE thread_id = ${event.threadId!}`.pipe(
          Effect.asVoid,
        ),
      ),
      projector(Decisions.HarnessSwapProven, (event) =>
        sql`UPDATE threads SET swapped_from = NULL WHERE thread_id = ${event.threadId!}`.pipe(
          Effect.asVoid,
        ),
      ),
      projector(
        Decisions.HarnessSwapped,
        Effect.fn("HeadlessModule.projectHarnessSwapped")(function* (event) {
          const p = event.payload;
          const origin = p.origin === null ? null : yield* encodeJson(p.origin);
          yield* sql`
            UPDATE threads SET launch_harness = COALESCE(launch_harness, harness),
              harness = ${p.to.harness}, model = ${p.to.model},
              effort = ${p.to.effort}, permission_mode = ${p.to.permissionMode},
              session_ref = ${p.sessionRef}, session_left_at = ${p.leftAt},
              session_ending = NULL, session_ending_generation = NULL, session_held = NULL,
              session_released = NULL, pending_swap = NULL, swapped_from = ${origin}
            WHERE thread_id = ${event.threadId!}
          `;
          if (p.from.sessionRef !== null) {
            yield* sql`
              INSERT INTO superseded_sessions (thread_id, session_ref, superseded_at)
              VALUES (${event.threadId!}, ${p.from.sessionRef}, ${event.occurredAt})
            `;
          }
          if (p.sessionRef !== null) {
            yield* sql`
              DELETE FROM superseded_sessions
              WHERE thread_id = ${event.threadId!} AND session_ref = ${p.sessionRef}
            `;
          }
          // Its subagents went with its process, and would hold a Reply of the new harness's.
          yield* sql`
            UPDATE subagents SET ended_at = ${event.occurredAt}
            WHERE thread_id = ${event.threadId!} AND ended_at IS NULL
          `;
        }),
      ),
      projector(Decisions.ThreadSeeded, (event) =>
        sql`
          UPDATE threads SET session_seed = ${event.payload.text},
            seed_reminds = ${event.payload.reminds ? 1 : 0}
          WHERE thread_id = ${event.threadId!}
        `.pipe(Effect.asVoid),
      ),
      // The next prompt opens with it, made again then (`seedOpening`), as with a replacement
      // session's seed, and the turn it starts clears it. A second compaction before then replaces the first's reminder; a
      // replacement session's seed, which carries its own, stays.
      projector(ContextOwed, (event) =>
        sql`
          UPDATE threads SET session_seed = ${event.payload.text}, seed_reminds = 0
          WHERE thread_id = ${event.threadId!}
            AND (session_seed IS NULL OR session_seed LIKE '<regent-context>%')
        `.pipe(Effect.asVoid),
      ),
      projector(
        TurnStartedEvent,
        Effect.fn("HeadlessModule.projectTurnStarted")(function* (event) {
          const p = event.payload;
          yield* sql`
              INSERT INTO turns (
                turn_id, thread_id, origin, delivery_id, status, started_at, prompt_id, session_ref
              )
              VALUES (
                ${p.turnId}, ${event.threadId!}, ${p.origin}, ${p.deliveryId}, 'open',
                ${p.startedAt ?? event.occurredAt}, ${p.promptId ?? null},
                (SELECT session_ref FROM threads WHERE thread_id = ${event.threadId!})
              )
            `;
          if (p.deliveryId === null) return;
          // The delivery that started this turn carried a replacement session's seed and the
          // Thread's note, if any.
          yield* sql`
              UPDATE threads SET session_seed = NULL, pending_note = NULL
              WHERE thread_id = ${event.threadId!}
                AND (session_seed IS NOT NULL OR pending_note IS NOT NULL)
            `;
          yield* Transitions.readAtTurnStart(sql, p.deliveryId, event.occurredAt);
        }),
      ),
      projector(TurnOriginCorrected, (event) =>
        sql`UPDATE turns SET origin = ${event.payload.origin} WHERE turn_id = ${event.payload.turnId}`.pipe(
          Effect.asVoid,
        ),
      ),
      projector(TurnEndedEvent, (event) => {
        const p = event.payload;
        // A failed turn always has a class; a later end with no failure keeps the first one's.
        const failure =
          p.outcome !== "failed"
            ? sql`failure_class = NULL, failure_resets_at = NULL, failure_label = NULL`
            : p.failure === undefined
              ? sql`failure_class = COALESCE(failure_class, 'unknown')`
              : sql`failure_class = ${p.failure.class},
                  failure_resets_at = ${p.failure.resetsAt ?? null},
                  failure_label = ${p.failure.label ?? null}`;
        return sql`
            UPDATE turns SET status = ${p.outcome}, ended_at = COALESCE(ended_at, ${event.occurredAt}),
              final_item_id = CASE WHEN final_text IS NULL THEN ${p.finalItemId ?? null} ELSE final_item_id END,
              final_text = COALESCE(final_text, ${p.finalText ?? null}), ${failure},
              background_pending = ${
                p.backgroundPending === undefined
                  ? sql`background_pending`
                  : p.backgroundPending
                    ? 1
                    : 0
              }
            WHERE turn_id = ${p.turnId}
          `.pipe(Effect.asVoid);
      }),
      projector(TurnChecked, (event) =>
        sql`UPDATE turns SET result_checked = 1 WHERE turn_id = ${event.payload.turnId}`.pipe(
          Effect.asVoid,
        ),
      ),
      projector(SubagentStarted, (event) => {
        const p = event.payload;
        return sql`
            INSERT INTO subagents (thread_id, agent_id, agent_type, started_at)
            VALUES (${event.threadId!}, ${p.agentId}, ${p.agentType}, ${event.occurredAt})
          `.pipe(Effect.asVoid);
      }),
      projector(SubagentEnded, (event) =>
        sql`
            UPDATE subagents SET ended_at = ${event.occurredAt}
            WHERE thread_id = ${event.threadId!} AND agent_id = ${event.payload.agentId}
          `.pipe(Effect.asVoid),
      ),
    ],
    effects: {
      ...approvals.effects,
      ...attachedRecovery.effects,
      [HEADLESS_DELIVER_EFFECT]: deliveryEffect("prompt"),
      [HEADLESS_RELEASE_EFFECT]: effect(ReleasePayload, {
        processBound: false,
        outlives: { attach: "A delayed Message's timer (#388) outlasts the handoff." },
        execute: ({ threadId, payload }) =>
          Effect.succeed(
            threadId === undefined ? undefined : { type: MESSAGE_RELEASE, threadId, payload },
          ),
      }),
      [HEADLESS_STEER_EFFECT]: deliveryEffect("steer"),
      // Settles what a gone process was sent (#413). Replay-safe: it only reads, so a crash
      // mid-settle runs it again, and its verdict moves only deliveries still sent.
      [SETTLE_EFFECT]: effect(SettleEffectPayload, {
        processBound: false,
        execute: Effect.fn("HeadlessModule.executeSettle")(function* ({
          threadId,
          payload,
          attempt,
        }) {
          if (threadId === undefined) return;
          const thread = yield* threadById(threadId);
          if (!isLive(thread)) return;
          const { plan } = payload;
          // A TUI still attached holds its lease, so what it was handed is named in the plan.
          const unsettled =
            plan.after === "attached"
              ? (yield* readModel.unfinishedDeliveries(threadId)).filter(
                  (delivery) =>
                    delivery.status === "sent" && plan.deliveryIds.includes(delivery.delivery_id),
                )
              : (yield* readModel.unsettledDeliveries(threadId)).filter(
                  (delivery) =>
                    plan.after !== "detach" || Decisions.handedTo(plan.generation, delivery),
                );
          // A detach's verdict resumes the Thread even when a late report left nothing to settle.
          if (unsettled.length === 0 && plan.after !== "detach") return;
          const verdicts = yield* settleVerdicts(
            thread,
            unsettled,
            plan.after === "detach" || plan.after === "attached" ? "attached" : "headless",
            attempt >= MAX_EFFECT_ATTEMPTS,
            plan.after === "attached",
          );
          return {
            type: DELIVERY_SETTLE,
            threadId,
            payload: {
              // A running TUI has its session, so a transcript not found proves no loss, and
              // proves no read either: the delivery goes again, marked a possible repeat.
              verdicts:
                plan.after === "attached"
                  ? verdicts.map((settled) =>
                      settled.verdict === "lost"
                        ? { ...settled, verdict: "unknown" as const }
                        : settled,
                    )
                  : verdicts,
              plan: payload.plan,
            },
          };
        }),
      }),
      // Stops the running turn for an interrupt-mode Message, then reports how it went. A
      // harness that never acknowledges is killed (amendment 14 of #1).
      [HEADLESS_INTERRUPT_EFFECT]: effect(InterruptEffectPayload, {
        processBound: true,
        execute: Effect.fn("HeadlessModule.executeInterrupt")(function* ({ threadId, payload }) {
          if (threadId === undefined) return;
          if (yield* phases.is(threadId, Phase.takenFromHeadless)) {
            // Attached pi: the adapter aborts the turn, and the turn's end delivers the inbox.
            const running = (yield* readModel.openTurn(threadId)) !== undefined;
            const pushed = running && (yield* adapters.push(threadId, { type: "interrupt" }));
            return {
              type: INTERRUPT_SETTLED,
              threadId,
              payload: { messageId: payload.messageId, result: pushed ? "interrupted" : "idle" },
            };
          }
          const result = yield* supervisor.interrupt(
            threadId,
            payload.atToolBoundary === true ? { atToolBoundary: true } : {},
          );
          return {
            type: INTERRUPT_SETTLED,
            threadId,
            payload: { messageId: payload.messageId, result },
          };
        }),
      }),
      // Process-bound: the timer of a process the daemon's end took with it.
      [HEADLESS_IDLE_EFFECT]: effect(IdleArmedPayload, {
        processBound: true,
        execute: ({ threadId, payload }) =>
          threadId === undefined ? Effect.void : supervisor.idleCheck(threadId, payload),
      }),
      // Process-bound: the silence clock is the process's, and the daemon's end cuts the turn.
      [TURN_SILENCE_EFFECT]: effect(TurnWatchPayload, {
        processBound: true,
        execute: ({ threadId, payload }) =>
          threadId === undefined ? Effect.void : supervisor.silenceCheck(threadId, payload),
      }),
      // Process-bound: after a crash the process is gone, and the next launch reads the Thread.
      [HEADLESS_APPLY_SETTINGS_EFFECT]: effect(ApplySettingsPayload, {
        processBound: true,
        execute: ({ threadId, payload }) =>
          threadId === undefined ? Effect.void : supervisor.applySettings(threadId, payload),
      }),
      // Interrupts a running turn at its next tool boundary, unless the user hurries it (`now`)
      // or calls the attach off first (`stand-down`, #501): then nothing is stopped, and the
      // Thread stays headless.
      [HEADLESS_YIELD_EFFECT]: effect(YieldPayload, {
        processBound: true,
        outlives: {
          archive:
            "A failed workspace's archive asks a descendant's TUI to close, and the handoff's end ends the attach (#651).",
        },
        execute: Effect.fn("HeadlessModule.executeYield")(function* ({ threadId, payload }) {
          if (threadId === undefined) return;
          const signal = yieldSignal(payload.attachId);
          const handedOff = (interrupted: string) => ({
            type: Decisions.ATTACH_HANDED_OFF,
            threadId,
            payload: { attachId: payload.attachId, interrupted },
          });
          return yield* Effect.gen(function* () {
            const early = yield* Deferred.poll(signal);
            // Called off before it began: there is nothing to wait for. A turn whose approvals the
            // handoff superseded can't run on, so it stops anyway, and the detach resumes it.
            const calledOff =
              payload.atToolBoundary &&
              early._tag === "Some" &&
              (yield* early.value) === "stand-down";
            // Without a running turn this returns `idle` at once.
            const interrupted = calledOff
              ? "stood-down"
              : payload.atToolBoundary
                ? yield* supervisor.interruptForAttach(threadId, Deferred.await(signal))
                : yield* supervisor.interrupt(threadId);
            if (interrupted === "stood-down") {
              // The handoff cancelled the turn's silence watch, and the turn runs on.
              yield* supervisor.rearmSilence(threadId);
              return handedOff(interrupted);
            }
            yield* supervisor.stop(threadId);
            return handedOff(interrupted);
          }).pipe(Effect.ensuring(Effect.sync(() => yieldSignals.delete(payload.attachId))));
        }),
      }),
      // Outside the Thread's queue, which the yield holds while it waits for a boundary.
      [HEADLESS_YIELD_SIGNAL_EFFECT]: effect(YieldSignalPayload, {
        processBound: true,
        execute: ({ payload }) =>
          Deferred.succeed(yieldSignal(payload.attachId), payload.signal).pipe(Effect.asVoid),
      }),
      // A shared attach (Codex, #60): the TUI joins the running process, started if need be.
      [Decisions.HEADLESS_SERVE_EFFECT]: effect(ServePayload, {
        processBound: true,
        execute: Effect.fn("HeadlessModule.executeServe")(function* ({ threadId, payload }) {
          if (threadId === undefined) return;
          const served = yield* Effect.result(supervisor.serve(threadId));
          return served._tag === "Success"
            ? {
                type: Decisions.ATTACH_SERVED,
                threadId,
                payload: { attachId: payload.attachId, endpoint: served.success },
              }
            : {
                type: Decisions.ATTACH_ABORT,
                threadId,
                payload: {
                  attachId: payload.attachId,
                  reason: `the headless process could not serve the TUI: ${served.failure.message}`,
                },
              };
        }),
      }),
      [Decisions.HEADLESS_TUI_LEFT_EFFECT]: effect(Schema.Struct({}), {
        processBound: true,
        execute: ({ threadId }) =>
          threadId === undefined ? Effect.void : supervisor.tuiLeft(threadId),
      }),
      // Replay-safe: the lift checks the pause it is for, and each resume reads the Thread.
      [Accounts.ACCOUNT_LIFT_EFFECT]: effect(LiftPayload, {
        processBound: false,
        execute: ({ payload }) => Effect.succeed({ type: ACCOUNT_LIFT, payload }),
      }),
      [Accounts.ACCOUNT_RESUME_EFFECT]: effect(Schema.Struct({}), {
        processBound: false,
        execute: ({ threadId }) =>
          Effect.succeed(
            threadId === undefined ? undefined : { type: ACCOUNT_RESUME, threadId, payload: {} },
          ),
      }),
      // What the user speaking released in a descendant goes out under the descendant's lock.
      [WakeBudget.WAKE_RELEASE_EFFECT]: effect(Schema.Struct({ threadId: Schema.String }), {
        processBound: false,
        execute: ({ payload }) =>
          Effect.succeed({ type: WAKE_BUDGET_RESET, threadId: payload.threadId, payload: {} }),
      }),
      [Decisions.HEADLESS_SWAP_EFFECT]: effect(Schema.Struct({}), {
        processBound: false,
        execute: Effect.fn("HeadlessModule.executeSwap")(function* ({ threadId }) {
          if (threadId === undefined) return;
          const next = yield* swap.next(threadId);
          if (next.step === "wait") return;
          if (next.step === "cancel") {
            return { type: HARNESS_SWAP_CANCEL, threadId, payload: { reason: next.reason } };
          }
          yield* supervisor.stop(threadId);
          return { type: HARNESS_SWAP_APPLY, threadId, payload: {} };
        }),
      }),
      [HEADLESS_STOP_EFFECT]: effect(Schema.Struct({}), {
        processBound: true,
        execute: ({ threadId }) =>
          threadId === undefined ? Effect.void : supervisor.stop(threadId),
      }),
    },
    queries: {
      ...approvals.queries,
      ...attachedRecovery.queries,
      [ChatReceipts.name]: chatReceipts(sql),
    },
    streams: {
      [ThreadChat.name]: chatStream(sql, options, engine, supervisor),
      [THREAD_PEEK]: stream(ThreadPeek, ({ threadId }) =>
        Effect.gen(function* () {
          const thread = yield* threadById(threadId);
          if (thread === undefined) return yield* reject(`No Thread has id ${threadId}.`);
          // Subscribe before reading the snapshot, so nothing falls between them.
          const committed = yield* engine.subscribe;
          const activity = yield* supervisor.activity(threadId);
          const paused = yield* accounts.pauseView(threadId);
          const tool = supervisor.runningTools(threadId).at(-1);
          const snapshot: PeekEvent = {
            type: "snapshot",
            thread: qualifiedName(thread),
            turnState: yield* readModel.turnState(threadId),
            pid: supervisor.pid(threadId) ?? null,
            inbox: (yield* readModel.inbox(threadId)).map((message) => ({
              messageId: message.message_id,
              sender: message.sender,
              body: message.body,
              ...(message.not_before === null
                ? {}
                : { dueAt: DateTime.formatIso(DateTime.makeUnsafe(message.not_before)) }),
            })),
            ...(paused === undefined ? {} : { paused }),
            ...(tool === undefined ? {} : { tool }),
          };
          const recorded = committed.pipe(
            Stream.filter((event) => event.threadId === threadId),
            Stream.map(peekEvent),
            Stream.filter((shown) => shown !== undefined),
          );
          const live = activity.pipe(
            Stream.map((item): PeekEvent => ({ type: "activity", ...item })),
          );
          return Stream.concat(Stream.make(snapshot), Stream.merge(recorded, live));
        }),
      ),
    },
    busy: supervisor.withPendingWork,
    quiesce: (within) =>
      Effect.suspend(() => {
        quiescing = true;
        return awaitSentSettled(sql, engine, delivering, within);
      }),
    // Crash recovery (#13). Every lease is checked against its holder's pid and start time
    // (amendment 5 of #1). A headless process left by the last daemon is stopped: its pipe
    // watchdog should have, but make sure, and release its lease only once it is seen gone, so
    // two writers never share the session. One that will not die keeps its lease, and its
    // Thread is left alone. An attached TUI still running stays attached. Then
    // every Thread with something in flight gets the recovery command, whatever its mode.
    recover: Effect.gen(function* () {
      const leases = yield* sql<ReadModel.LeaseRow>`SELECT * FROM leases`;
      const stillHeld = new Set<string>();
      const attachedAlive = new Set<string>();
      for (const lease of leases) {
        if (!isSameProcess(lease.pid, lease.process_start)) continue;
        if (lease.holder_kind === "attached") {
          attachedAlive.add(lease.thread_id);
          continue;
        }
        yield* Effect.logWarning("Stopping a headless process left by the previous daemon", {
          threadId: lease.thread_id,
          pid: lease.pid,
        });
        yield* Effect.sync(() => {
          // A headless process leads its own process group. Its pid is killed too, for one
          // that left the group or never led it.
          for (const target of [-lease.pid, lease.pid]) {
            try {
              process.kill(target, "SIGKILL");
            } catch {
              // Already gone, or not a group leader.
            }
          }
        });
        // Wall time (see ORPHAN_EXIT_WAIT_MS): a TestClock would never let this wait end.
        yield* Effect.gen(function* () {
          const deadline = (yield* Clock.currentTimeMillis) + ORPHAN_EXIT_WAIT_MS;
          while (
            isSameProcess(lease.pid, lease.process_start) &&
            (yield* Clock.currentTimeMillis) < deadline
          ) {
            yield* Effect.sleep("20 millis");
          }
        }).pipe(Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()));
        if (isSameProcess(lease.pid, lease.process_start)) {
          yield* Effect.logError("A headless process left by the previous daemon will not exit", {
            threadId: lease.thread_id,
            pid: lease.pid,
          });
          stillHeld.add(lease.thread_id);
        }
      }
      const inFlight = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM turns WHERE status = 'open'
        UNION SELECT thread_id FROM deliveries WHERE status IN ('scheduled', 'sent')
        UNION SELECT thread_id FROM planned_resumes
      `;
      const attaches = yield* phases.snapshots;
      // In the order the union of both reads gave when it was one query.
      const busy = [
        ...new Set([
          ...inFlight.map((row) => row.thread_id),
          ...attaches.map((s) => Phase.facts(s).threadId),
        ]),
      ].toSorted();
      const threads = new Set(
        [...leases.map((lease) => lease.thread_id), ...busy].filter(
          (threadId) => !stillHeld.has(threadId),
        ),
      );
      // A TUI that closed while the daemon was down lost its `SessionEnd` hook, which would
      // have said whether the user stopped its open turn; its transcript still does.
      const deadTuis: Array<ThreadRow> = [];
      for (const s of attaches.filter(Phase.tuiStarted)) {
        const { threadId } = Phase.facts(s);
        if ((yield* readModel.openTurn(threadId)) === undefined) continue;
        const thread = yield* threadById(threadId);
        if (thread !== undefined) deadTuis.push(thread);
      }
      const humanStopped = new Set<string>();
      for (const row of deadTuis) {
        const transcript = options.harnesses.get(row.harness)?.transcript;
        if (attachedAlive.has(row.thread_id) || row.session_ref === null) continue;
        if (transcript === undefined) continue;
        const env = threadEnv({});
        if (yield* transcript.endedByHuman({ cwd: row.cwd, sessionRef: row.session_ref, env })) {
          humanStopped.add(row.thread_id);
        }
      }
      const bootId = SecureRandom.uuidV4Unsafe();
      for (const threadId of threads) {
        yield* engine
          .dispatch({
            commandId: `recover:${bootId}:${threadId}`,
            type: HEADLESS_RECOVER,
            threadId,
            payload: {
              attachedAlive: attachedAlive.has(threadId),
              ...(humanStopped.has(threadId) ? { humanStopped: true } : {}),
            },
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logError("Recovering a Thread failed", { threadId, cause: String(cause) }),
            ),
          );
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("Headless recovery failed", { cause: String(cause) }),
      ),
    ),
  };
});
