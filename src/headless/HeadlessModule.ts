/**
 * Headless Threads and Messages that wake (ticket #4): the Inbox, deliveries, the Lease, and the
 * Turn ledger, decided as engine commands, with the Supervisor running the processes.
 *
 * A Message sent to an idle Thread Wakes it: the send schedules a delivery, and the deliver
 * effect starts or reuses the Thread's Headless process and prompts it. A Message to a busy
 * Thread waits in the Inbox; when the turn ends, every waiting Message goes out together as one
 * prompt, in arrival order (story 76). The process stays warm for the idle timeout, then
 * exits; its exit releases the Lease.
 *
 * Prior art, t3code at commit 73c1866:
 * - `sendToThread` (`apps/server/src/orchestration-v2/ThreadManagementService.ts:905-1039`):
 *   refuse archived Threads, and return the outcome as recorded in the command's own events.
 *   The outcome is the initial one (amendment 3 of #1): `woke` or `queued`. Later changes are
 *   recorded on the Message and shown by `show` and `peek`.
 * - Effect ids derive from the command, and a deliver effect that finds its delivery already
 *   handled does nothing, so a re-run never prompts twice.
 * - Archive cancels the Thread's unsettled effects (amendment 2) and stops its process.
 *   `thread.archive`'s decider calls `archiveContribution` and commits its events and effects
 *   in the archive's own transaction, as t3code's `dispatchThreadMutation` calls per-concern
 *   helpers (`Orchestrator.ts:5904-6075`).
 * Deviations:
 * - t3code queues each Message as its own run (`O2/QueuedRunOrder.ts:13-51`); regent batches
 *   (story 76).
 * - t3code cancels undelivered Messages silently on archive (`Orchestrator.ts:5910-5931`);
 *   regent fails them and returns them in the archive result, which tells `ben`. Telling
 *   agent senders needs a Message from regent itself, which no ticket has built yet; an agent
 *   sees the failure in `regent_threads` no longer listing the Thread.
 * - Turn origin is `regent` for a turn started by a delivery and `harness` for one pi started
 *   by itself. `ben` arrives with Attach, where Ben types (#9, #10).
 *
 * The Turn ledger (`TurnLedger.ts`) decides what each turn's start and end mean. A Headless
 * process's Driver events are translated here; every other source of turns (Claude's hooks and
 * SDK result, the Attached pi Adapter) is a translator the Daemon composition hands in
 * (`turnTranslators`), so this module knows no Harness's reports.
 *
 * Delivery modes `steer` and `interrupt` (ticket #8) act on a busy Thread's running turn; an idle
 * Thread Wakes whatever the mode (`routeSend`). A steer is a delivery of kind `steer`: the
 * Harness holds it for the running turn, and it counts as `steered` only when the Harness reads
 * it. One the Harness drops goes back to the Inbox; one still unread at the turn's end runs as
 * the next prompt. Both become `queued` (amendment 3). An interrupt leaves its Message in the
 * Inbox and stops the turn; the turn's end delivers the Inbox in arrival order. A Harness that
 * never acknowledges is killed, and its exit does the same (amendment 14). Prior art, t3code:
 * steer outcomes `steer.updated {pending|completed|cancelled}` and the requeue of unread steers
 * (`O2/Orchestrator.ts:3653-3790`, `O2/EffectWorker.ts:399-480`). Deviations:
 * - t3code re-dispatches a declined steer as a new queued run with a derived command id; regent
 *   puts its Messages back in the Inbox, where batching sends them with the next delivery.
 * - An interrupt-mode send does not cancel the Thread's unsettled effects (amendment 2). The
 *   worker runs a Thread's effects in order, so a steer or delivery ahead of the interrupt
 *   runs first, and the interrupt's `clear_queue` (pi) or the turn's end (Claude) settles it.
 *   Cancelling a running deliver effect could requeue Messages the Harness already accepted.
 *
 * Agent senders (ticket #6): a Message carries the sending Thread's credentials when an agent
 * sent it through its Adapter (`agentIdentity.ts`), and is stored by the sender's id; without
 * them the sender is `ben`. The prompt names each sender in an envelope (`envelope.ts`). A
 * delivery that fails for good raises an Attention item, which the next delivery to reach the
 * Thread clears.
 *
 * The Wake budget (ticket #7, `wakeBudget.ts`): a send from another Thread to one whose budget is
 * spent is held, whatever the Thread is doing. Every prompt delivery runs through
 * `deliverWaiting`, which pays one Wake for a prompt carrying unsolicited Messages and holds
 * them when no Wake is left (#35). A `ben` Message, a turn Ben typed, and `wake.budget.reset`
 * reset it and release what it held.
 *
 * Session changes and lost sessions (ticket #14). A Thread follows its Harness session: pi's
 * session switch and the Claude Driver's `init` come as `session-changed` from the Driver, and a
 * Claude `/clear` comes as hooks. `/clear` fires `SessionEnd{reason:"clear"}` on the old session,
 * then `SessionStart{source:"clear"}` with a new id (observed on Claude Code 2.1.333;
 * `/compact` keeps the id). The Thread follows the new id only when its own session ended that
 * way under the same Lease generation, so a nested `claude` that inherited the token cannot move
 * it. A session that cannot be resumed (`SessionLost`) is replaced by a new one whose first
 * prompt opens with a summary of the Thread's Messages and turn finals, and Ben hears of it,
 * unless the old one may still be live: then the Thread is held, and Ben's next Message tells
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
 * Crash recovery and restart (ticket #13). At Daemon start the process-bound effects are
 * cancelled, `recover` checks every Lease by pid and start time and dispatches `headless.recover`
 * for each Thread with something in flight, and only then are the replay-safe effects requeued
 * (amendment 1 of #1). The recovery command releases a dead holder's Lease, expires its
 * Approvals, puts unfinished deliveries back in the Inbox, and runs the holder kind's transition:
 * an Attached TUI still running stays Attached; one that died, or an Attach that never opened,
 * Detaches (`../attach/detach.ts`); a Headless Thread cut mid-turn gets a Continuation, and one
 * whose delivery the crash cut gets it again. A Headless process that dies mid-turn by itself is
 * continued the same way (story 38). Automatic Continuations are capped at 3 within 5 minutes
 * (amendment 10, `decisions.resumeAfterLoss`). `regent daemon stop` interrupts running turns,
 * records them cut off, and marks them for the next start, which continues them free: neither
 * the cap nor the Wake budget counts a planned restart. Every resume reads the transcript's tip
 * first, and an entry newer than regent's last release of the session raises an Attention item
 * (amendment 5). Prior art, t3code at commit 73c1866: `EffectOutbox.reconcileAfterProcessLoss`
 * (`O2/EffectOutbox.ts:150-172,556-588`) after `ProviderRuntimeRecoveryService`
 * (`:1130-1191`), the Continuation and its chain cap (`O2/RestartContinuation.ts:39-139,292-315`),
 * and `processLossCount` that planned restarts do not spend (`:1014-1047`). Deviations:
 * - t3code marks a cut run `cancelled` and holds the queue; regent records the turn
 *   `interrupted` (its cut-off state) and resends deliveries the crash cut, under the cap.
 * - t3code anchors its divergence check on message uuids a warm process emitted; regent checks
 *   time against its last release of the Lease, before every resume (`transcriptTip.ts`).
 */
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import {
  command,
  type CommandHandler,
  CommandRejected,
  DaemonEngine,
  DaemonSocketPath,
  type Decision,
  effect,
  type ModuleFactory,
  type NewEffect,
  type NewEvent,
  type StoredEvent,
  stream,
} from "../engine/Module.ts";
import { commandOperation, NoResult } from "../engine/Operation.ts";
import { MAX_EFFECT_ATTEMPTS } from "../engine/Worker.ts";
import { authenticateAgent } from "../adapters/agentIdentity.ts";
import type * as AdapterHub from "../adapters/AdapterHub.ts";
import { combine, openAttention, resolveAttention } from "../attention/attention.ts";
import {
  acknowledgeExpired,
  APPROVAL_ANSWERED,
  APPROVAL_EXPIRED,
  APPROVAL_OPENED,
  approvalProjectors,
  cancelApprovals,
  expireApprovals,
  pendingApprovals,
} from "../approvals/approvals.ts";
import { makeApprovalCommands } from "../approvals/ApprovalCommands.ts";
import { scrubbedEnv } from "../env.ts";
import { PermissionMode } from "../threads/vocabulary.ts";
import type { HarnessName } from "../harness/HarnessDefinition.ts";
import type { HarnessRegistry } from "../harness/HarnessRegistry.ts";
import { BIRTH_EXITED, BIRTH_FELL_BACK, BIRTH_STARTED } from "../birth/Birth.ts";
import { ATTACH_ADAPTER, ATTACH_ENDED, detach } from "../attach/detach.ts";
import { roleBlock } from "../roles/Roles.ts";
import type { HiddenTui } from "../birth/HiddenTui.ts";
import { lostReport } from "./Driver.ts";
import { isSameProcess } from "./processIdentity.ts";
import * as Decisions from "./decisions.ts";
import * as Requests from "../requests/requests.ts";
import { contextReminder } from "../requests/reminder.ts";
import {
  CONTINUATION_COUNTED,
  DELIVERY_CANCELLED,
  DELIVERY_FAILED_EVENT,
  DELIVERY_SCHEDULED,
  DELIVERY_SENT_EVENT,
  HEADLESS_DELIVER_EFFECT,
  HEADLESS_STEER_EFFECT,
  INBOX_HELD,
  INBOX_RELEASED,
  LEASE_ACQUIRED,
  LEASE_RELEASED,
  MESSAGE_FAILED,
  MESSAGE_OUTCOME,
  MESSAGE_QUEUED,
  RESUME_PLANNED,
  RESUME_TAKEN,
  type SendOutcome,
  SESSION_CHANGED,
  SESSION_ENDING,
  SUBAGENT_ENDED,
  SUBAGENT_STARTED,
  type ThreadRow,
  TURN_CHECKED,
} from "./decisions.ts";
import * as ReadModel from "./readModel.ts";
import {
  type DeliveryKind,
  TURN_ENDED_EVENT,
  TURN_ORIGIN_CORRECTED,
  TURN_STARTED_EVENT,
} from "./readModel.ts";

export type { MessageOutcome, SendOutcome } from "./decisions.ts";
import * as Supervisor from "./Supervisor.ts";
import {
  type DeliveryMode,
  MESSAGE_SEND,
  MessageSend,
  type PeekEvent,
  THREAD_PEEK,
  ThreadPeek,
  WAKE_BUDGET_RESET,
  WakeBudgetReset,
} from "./operations.ts";
import * as TurnLedger from "./TurnLedger.ts";
import { cutOpenTurn, type TurnSource } from "./TurnLedger.ts";
import * as WakeBudget from "./wakeBudget.ts";

/** A session file written this recently may have a live writer, so it is never replaced (#14). */
const RECENT_SESSION_WRITE_MS = 5 * 60_000;
/** The seed's record of the Thread: at most this many entries, newest kept. */
const SEED_ENTRIES = 40;
const SEED_ENTRY_CHARS = 2_000;
/**
 * After a crash, how long past the old Daemon's last record of a Thread its Lease holder may
 * still have written a prompt row of its own: a Harness writes a turn's prompt a few
 * milliseconds after regent records the turn's start (pi after `agent_start`, Claude after
 * `UserPromptSubmit`), and a dying process may be mid-write. A prompt later than this, while no
 * Daemon ran, was written by something else (#13, the transcript-tip check).
 */
const CRASHED_HOLDER_WRITE_GRACE_MS = 5_000;
/** Wall time, not the Daemon clock: the OS reaps the process on its own schedule. */
const ORPHAN_EXIT_WAIT_MS = 5_000;

// Commands the deliver effect reports with.
const DELIVERY_CONFIRM = "delivery.confirm";
const DELIVERY_FAIL = "delivery.fail";
const HEADLESS_RECOVER = "headless.recover";
const INTERRUPT_SETTLED = "interrupt.settled";
const HEADLESS_INTERRUPT_EFFECT = "headless.interrupt";
const HEADLESS_STOP_EFFECT = "headless.stop";
const HEADLESS_APPLY_SETTINGS_EFFECT = "headless.apply-settings";
/** A delivery's start found the Thread's session lost (#14). */
const SESSION_LOST = "session.lost";
/**
 * Hands the Thread over for an Attach: interrupts a running turn at its next tool boundary,
 * then stops the process and waits for its exit, and reports `attach.handed-off` (#9).
 */
export const HEADLESS_YIELD_EFFECT = "headless.yield";
/** A birth ended before Claude started the session: the Thread has no session yet. */
const SESSION_UNBORN = "session.unborn";
/** Claude's trust dialog blocked a hidden-TUI birth, so the Thread is born Headless. */
const THREAD_BORN_HEADLESS = "thread.born-headless";
/** The Thread's session is lost but may be live, so the Thread waits for Ben. */
const SESSION_HELD = "session.held";
/** Ben told regent to replace the held session. */
const SESSION_RELEASED = "session.released";
/** The lost session is superseded; the next start opens a new one, seeded. */
const SESSION_REPLACED = "session.replaced";
/**
 * The Harness compacted its context, and its Driver puts regent's back (the registry's `driver`
 * method, Codex): the next prompt opens with the context reminder.
 */
const CONTEXT_OWED = "context.owed";

/**
 * A Headless process's Driver events (pi, Codex). An idle pi holds no prompt it accepted, and
 * Codex withdraws its own pending Approvals at a turn's end while pi raises none.
 */
const DRIVER_EVENTS: TurnSource = {
  idleHoldsNothing: true,
  settlesApprovals: true,
  confirmsBenAtEnd: false,
  endCheckedLater: false,
};

export interface FailedMessage {
  readonly messageId: string;
  readonly sender: string;
  readonly body: string;
}

const TurnOutcome = Schema.Literals(["completed", "interrupted", "failed"]);

const StartedPayload = Schema.Struct({
  generation: Schema.String,
  pid: Schema.Number,
  processStart: Schema.String,
  sessionRef: Schema.String,
  tokenHash: Schema.optionalKey(Schema.String),
  /** When the resumed session's transcript last had an entry, read before the process began. */
  tipAt: Schema.optionalKey(Schema.Number),
});
const BirthExitedPayload = Schema.Struct({
  generation: Schema.String,
  detail: Schema.String,
  /** Whether the session's first turn started, which makes it born. */
  turnStarted: Schema.Boolean,
});
const BirthFellBackPayload = Schema.Struct({
  cwd: Schema.String,
  /** Why: Claude's trust dialog, or no terminal (Rex missing or down). */
  cause: Schema.Literals(["trust-dialog", "no-terminal"]),
  detail: Schema.optionalKey(Schema.String),
});
const LostReport = Schema.Struct({
  sessionRef: Schema.String,
  detail: Schema.String,
  modifiedAt: Schema.optionalKey(Schema.Number),
});
type LostReport = typeof LostReport.Type;
const ExitedPayload = Schema.Struct({
  generation: Schema.String,
  code: Schema.optionalKey(Schema.Number),
  detail: Schema.String,
  /** The process could not resume its session after all. */
  resumeFailed: Schema.optionalKey(LostReport),
  /** regent stopped it: for a reason of its own, or because the Daemon is stopping. */
  stoppedBy: Schema.optionalKey(Schema.Literals(["regent", "daemon"])),
});
const RecoverPayload = Schema.Struct({
  /** The Thread's Attached TUI is still running, so it stays Attached. */
  attachedAlive: Schema.Boolean,
  /** The dead TUI's transcript ends in Ben's stop of its open turn. */
  benStopped: Schema.optionalKey(Schema.Boolean),
});
const SessionLostPayload = Schema.Struct({
  deliveryId: Schema.String,
  lost: LostReport,
  /** Whether a process holding the Thread's Lease may still be running. */
  holderAlive: Schema.Boolean,
});
const SessionChangedPayload = Schema.Struct({
  generation: Schema.String,
  sessionRef: Schema.String,
});
const TurnStartedPayload = Schema.Struct({
  turnId: Schema.String,
  deliveryId: Schema.optionalKey(Schema.String),
  /** Ben typed it, in a TUI that shares the Headless process (Codex, ADR-0012). */
  byBen: Schema.optionalKey(Schema.Boolean),
});
const TurnEndedPayload = Schema.Struct({
  turnId: Schema.String,
  outcome: TurnOutcome,
  finalText: Schema.optionalKey(Schema.String),
  /** Ben stopped it in a TUI that shares the process (Codex, #60). */
  byBen: Schema.optionalKey(Schema.Boolean),
});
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
const ServePayload = Schema.Struct({ attachId: Schema.String });
const DeliveryFailedPayload = Schema.Struct({
  deliveryId: Schema.String,
  error: Schema.String,
});
const DialogCancelledPayload = Schema.Struct({
  method: Schema.String,
  title: Schema.String,
  detail: Schema.optionalKey(Schema.String),
});

/** How Ben reads what a Harness asked him, by the request's method. */
const dialogText = (payload: typeof DialogCancelledPayload.Type): string => {
  const title = payload.title === "" ? "" : `: ${payload.title}`;
  const detail =
    payload.detail === undefined || payload.detail === payload.title ? "" : `\n${payload.detail}`;
  switch (payload.method) {
    case "AskUserQuestion":
      return `asked you a question${title}${detail}\nregent told it no one could answer now.`;
    case "ExitPlanMode":
      return `proposed a plan and waits for your go-ahead${detail}`;
    case "MCP elicitation":
      return `had an MCP server ask for your input${title}${detail}\nregent cancelled the request.`;
    default:
      return `asked for a person (a ${payload.method} dialog${title}), and regent cancelled it because the Thread runs Headless.`;
  }
};
const DeliverEffectPayload = Schema.Struct({ deliveryId: Schema.String });

// The commands the Headless module's effects, the Supervisor, and hooks report with.
const DeliveryConfirm = commandOperation(DELIVERY_CONFIRM, {
  payload: DeliverySentPayload,
  result: NoResult,
});
const DeliveryFail = commandOperation(DELIVERY_FAIL, {
  payload: DeliveryFailedPayload,
  result: NoResult,
});
const SteerRead = commandOperation(Supervisor.STEER_READ, {
  payload: DeliverEffectPayload,
  result: NoResult,
});
const SteerLate = commandOperation(Supervisor.STEER_LATE, {
  payload: DeliverEffectPayload,
  result: NoResult,
});
const InputDropped = commandOperation(Supervisor.INPUT_DROPPED, {
  payload: DeliverEffectPayload,
  result: NoResult,
});
const InterruptSettled = commandOperation(INTERRUPT_SETTLED, {
  payload: InterruptSettledPayload,
  result: NoResult,
});
const HeadlessStarted = commandOperation(Supervisor.HEADLESS_STARTED, {
  payload: StartedPayload,
  result: NoResult,
});
const BirthStarted = commandOperation(BIRTH_STARTED, { payload: StartedPayload, result: NoResult });
const HeadlessSessionChanged = commandOperation(Supervisor.HEADLESS_SESSION_CHANGED, {
  payload: SessionChangedPayload,
  result: NoResult,
});
const HeadlessContextCompacted = commandOperation(Supervisor.HEADLESS_CONTEXT_COMPACTED, {
  payload: Schema.Struct({}),
  result: NoResult,
});
const HeadlessDialogCancelled = commandOperation(Supervisor.HEADLESS_DIALOG_CANCELLED, {
  payload: DialogCancelledPayload,
  result: NoResult,
});
const HeadlessExited = commandOperation(Supervisor.HEADLESS_EXITED, {
  payload: ExitedPayload,
  result: NoResult,
});
const SessionLost = commandOperation(SESSION_LOST, {
  payload: SessionLostPayload,
  result: NoResult,
});
const BirthExited = commandOperation(BIRTH_EXITED, {
  payload: BirthExitedPayload,
  result: NoResult,
});
const BirthFellBack = commandOperation(BIRTH_FELL_BACK, {
  payload: BirthFellBackPayload,
  result: NoResult,
});
const TurnStarted = commandOperation(Supervisor.TURN_STARTED, {
  payload: TurnStartedPayload,
  result: NoResult,
});
const TurnEnded = commandOperation(Supervisor.TURN_ENDED, {
  payload: TurnEndedPayload,
  result: NoResult,
});
const HeadlessStopping = commandOperation(Supervisor.HEADLESS_STOPPING, {
  payload: Schema.Struct({}),
  result: NoResult,
});
const HeadlessRecover = commandOperation(HEADLESS_RECOVER, {
  payload: RecoverPayload,
  result: NoResult,
});

const reject = (reason: string) => Effect.fail(new CommandRejected({ reason }));

/** What Peek shows for a committed event, or undefined for events it does not show. */
const peekEvent = (event: StoredEvent): Record<string, unknown> | undefined => {
  const payload = event.payload as Record<string, unknown>;
  const at = DateTime.formatIso(DateTime.makeUnsafe(event.occurredAt));
  switch (event.type) {
    case MESSAGE_QUEUED:
      return {
        type: "message",
        at,
        messageId: payload["messageId"],
        sender: payload["senderName"] ?? payload["sender"],
        body: payload["body"],
        outcome: payload["outcome"],
      };
    case MESSAGE_OUTCOME:
      return {
        type: "outcome",
        at,
        messageIds: payload["messageIds"],
        outcome: payload["outcome"],
      };
    case DELIVERY_SCHEDULED:
      return {
        type: payload["kind"] === "steer" ? "steering" : "delivering",
        at,
        messageIds: payload["messageIds"],
      };
    case DELIVERY_SENT_EVENT:
      return payload["done"] === true
        ? { type: "delivered", at, messageIds: payload["messageIds"] }
        : { type: "accepted", at, deliveryId: payload["deliveryId"] };
    case MESSAGE_FAILED:
      return {
        type: "messages-failed",
        at,
        messageIds: payload["messageIds"],
        reason: payload["reason"],
      };
    case TURN_STARTED_EVENT:
      return { type: "turn-started", at, turnId: payload["turnId"], origin: payload["origin"] };
    case TURN_ENDED_EVENT:
      return {
        type: "turn-ended",
        at,
        turnId: payload["turnId"],
        outcome: payload["outcome"],
        finalText: payload["finalText"],
      };
    case LEASE_ACQUIRED:
      return { type: "process-started", at, pid: payload["pid"] };
    case LEASE_RELEASED:
      return { type: "process-exited", at, detail: payload["detail"] };
    case SESSION_CHANGED:
      return { type: "session-changed", at, sessionRef: payload["sessionRef"] };
    case SESSION_REPLACED:
      return { type: "session-replaced", at, previous: payload["previous"] };
    case SESSION_HELD:
      return { type: "session-held", at, sessionRef: payload["sessionRef"] };
    case SUBAGENT_STARTED:
      return {
        type: "subagent-started",
        at,
        agentId: payload["agentId"],
        agentType: payload["agentType"],
      };
    case SUBAGENT_ENDED:
      return { type: "subagent-ended", at, agentId: payload["agentId"] };
    case WakeBudget.MESSAGES_HELD:
      return { type: "held", at, messageIds: payload["messageIds"] };
    case WakeBudget.WAKE_SPENT:
      return { type: "wake-spent", at, count: payload["count"] };
    case WakeBudget.WAKE_RESET:
      return { type: "wake-reset", at };
    case APPROVAL_OPENED:
      return {
        type: "approval-requested",
        at,
        approvalId: payload["approvalId"],
        tool: payload["tool"],
        input: payload["input"],
      };
    case APPROVAL_ANSWERED:
      return {
        type: "approval-answered",
        at,
        approvalId: payload["approvalId"],
        decision: payload["decision"],
      };
    case APPROVAL_EXPIRED:
      return {
        type: "approval-expired",
        at,
        approvalId: payload["approvalId"],
        reason: payload["reason"],
      };
    default:
      return undefined;
  }
};

interface ArchiveContribution {
  readonly events: ReadonlyArray<NewEvent>;
  readonly effects: ReadonlyArray<NewEffect>;
  readonly failedMessages: ReadonlyArray<FailedMessage>;
}

/**
 * Headless's part of archiving a Thread, for `thread.archive`'s decider to commit in its own
 * transaction: cancel unfinished deliveries, fail the Inbox, cancel pending Approvals, and stop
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
  const deliveries = yield* readModel.unfinishedDeliveries(threadId);
  const events: Array<NewEvent> = deliveries.map((delivery) => ({
    type: DELIVERY_CANCELLED,
    payload: { deliveryId: delivery.delivery_id, requeue: [] },
  }));
  if (failedMessages.length > 0) {
    events.push({
      type: MESSAGE_FAILED,
      payload: {
        messageIds: failedMessages.map((message) => message.messageId),
        reason: "The Thread was archived before the Message was delivered.",
      },
    });
  }
  // Its Approvals go with it, before the stop withdraws their calls.
  events.push(...(yield* cancelApprovals(sql, threadId, "The Thread was archived.")));
  const effects: ReadonlyArray<NewEffect> = [
    { id: `effect:stop:${effectKey}`, type: HEADLESS_STOP_EFFECT, payload: {} },
  ];
  return { events, effects, failedMessages } satisfies ArchiveContribution;
});

/** A note for whatever next Wakes the Thread: its next delivered prompt opens with it (#50). */
const THREAD_NOTED = "thread.noted";

/**
 * Headless's part of stopping a Thread (#50), for the stop cascade to commit in its own
 * transaction. The Thread stays live and becomes idle:
 * - its Inbox is held until Ben next speaks to it, so the stopped turn's end delivers nothing;
 * - the queued Messages of the Requests it no longer serves (`withdrawn`) leave its Inbox;
 * - each delivery not yet claimed is cancelled with its effect (the caller cancels the Thread's
 *   pending delivery effects), and its other Messages go back to the Inbox;
 * - its pending Approvals are cancelled, before the interrupt withdraws their calls;
 * - a running turn, or a delivery already under way, is interrupted (the existing interrupt path,
 *   which kills a Harness that never acknowledges);
 * - `note`, if any, waits for its next delivered prompt. Nothing Wakes it to deliver the note.
 * A delivery already claimed is left to finish, as an interrupt-mode send leaves it: cancelling it
 * could requeue Messages the Harness already took. Its turn is then the one interrupted. The worker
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
    events.push({
      type: INBOX_HELD,
      payload: { reason: "stopped" satisfies Decisions.InboxHoldReason },
    });
  }
  const withdrawn = new Set(input.withdrawn);
  const cancelledRequests = new Set(input.cancelledRequests);
  const unclaimed = yield* sql<{ readonly delivery_id: string }>`
    SELECT d.delivery_id FROM deliveries d
    JOIN effect_outbox e ON e.effect_id = 'effect:' || d.delivery_id
    WHERE d.thread_id = ${threadId} AND d.status = 'scheduled' AND e.status = 'pending'
    ORDER BY d.rowid
  `;
  for (const { delivery_id } of unclaimed) {
    const carried = yield* sql<{
      readonly message_id: string;
      readonly request_id: string | null;
      readonly request_part: string | null;
    }>`
      SELECT message_id, request_id, request_part FROM messages
      WHERE delivery_id = ${delivery_id} AND status = 'delivering'
    `;
    for (const row of carried) {
      if (row.request_part === "request" && cancelledRequests.has(row.request_id ?? "")) {
        withdrawn.add(row.message_id);
      }
    }
    const requeue = carried.map((row) => row.message_id).filter((id) => !withdrawn.has(id));
    events.push({
      type: DELIVERY_CANCELLED,
      payload: { deliveryId: delivery_id, requeue, unclaimedOnly: true },
    });
    if (requeue.length > 0) {
      events.push({ type: MESSAGE_OUTCOME, payload: { messageIds: requeue, outcome: "queued" } });
    }
  }
  if (withdrawn.size > 0) {
    events.push({
      type: MESSAGE_FAILED,
      payload: { messageIds: [...withdrawn], reason: input.withdrawReason },
    });
  }
  events.push(...(yield* cancelApprovals(sql, threadId, "The Thread was stopped.")));
  if (input.note !== undefined) events.push({ type: THREAD_NOTED, payload: { note: input.note } });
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

const ApplySettingsPayload = Schema.Struct({
  model: Schema.optionalKey(Schema.String),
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
  /** The Harnesses it runs, with their Drivers. */
  readonly harnesses: HarnessRegistry;
  /** The live Adapters of Attached Threads, which deliveries to them go through (#9). */
  readonly adapters: AdapterHub.AdapterHub;
  /** Where Claude Threads born `tui` run their first turn (#11). */
  readonly hiddenTui: HiddenTui;
  /**
   * The sources of turns other than a Headless process's Driver events: each Harness's reports
   * that are not Driver events, translated for the Turn ledger (`TurnLedger.ts`).
   */
  readonly turnTranslators: ReadonlyArray<TurnLedger.TurnTranslator>;
}

export const makeHeadlessModule: (options: HeadlessModuleOptions) => ModuleFactory = Effect.fn(
  "HeadlessModule.makeHeadlessModule",
)(function* (options) {
  const sql = yield* SqlClient.SqlClient;
  const engine = yield* DaemonEngine;
  const decisions = Decisions.make(sql, options.configDir);
  const {
    readModel,
    threadById,
    promptFor,
    outcomeChange,
    steerRequeued,
    deliverWaiting,
    scheduleDelivery,
    isUnfinished,
    deliveringOf,
    deliveryById,
    deliverWhenIdle,
  } = decisions;
  const { adapters } = options;
  const supervisor = yield* Supervisor.make({
    sql,
    engine,
    harnesses: options.harnesses,
    hiddenTui: options.hiddenTui,
    configDir: options.configDir,
    socketPath: yield* DaemonSocketPath,
  });

  const approvals = makeApprovalCommands({ sql, supervisor });
  const ledger = TurnLedger.make(sql, decisions);
  const translated: Record<string, CommandHandler> = {};
  for (const translate of options.turnTranslators) {
    const commands = translate({ sql, decisions, ledger, harnesses: options.harnesses });
    for (const [type, handler] of Object.entries(commands)) {
      // Two sources claiming one command would silently drop one's reports.
      if (type in translated) throw new Error(`Two turn translators handle ${type}.`);
      translated[type] = handler;
    }
  }

  const describe = (row: ThreadRow) => `${row.project}/${row.name}`;

  const budgetSize = () => WakeBudget.budgetSize(options.configDir);

  /**
   * How a new Message goes out (#1, "Messages, Inbox, Wake"). An idle Thread Wakes, whatever the
   * mode. A busy one gets the requested mode where it applies, else falls back to `queue`:
   * - `steer` and `interrupt` need a running turn in a Headless process. A Thread that is busy
   *   only with a prompt on its way has no turn to act on yet, so the Message queues. t3code
   *   parks a steer into a starting turn instead (`Orchestrator.ts:8149-8181`).
   * - Order is per sender, across modes (amendment 14). A steer takes the sender's earlier
   *   waiting Messages with it, in order. If one of them is already in a prompt queued behind
   *   the turn, the steer would overtake it, so it queues instead.
   * - `interrupt` leaves the Message in the Inbox and stops the turn; the turn's end delivers
   *   the whole Inbox in arrival order, so it keeps its slot.
   */
  interface RoutedSend {
    readonly outcome: SendOutcome;
    readonly events: ReadonlyArray<NewEvent>;
    readonly effects: ReadonlyArray<NewEffect>;
    readonly fallback?: string;
  }

  const routeSend = Effect.fn("HeadlessModule.routeSend")(function* (input: {
    readonly commandId: string;
    readonly threadId: string;
    readonly messageId: string;
    readonly sender: string;
    readonly deliveryMode: DeliveryMode;
    /** Ben spoke to the Thread in this same command, so its Wake budget is full again. */
    readonly reset: boolean;
    /** Held Messages this same command releases. */
    readonly released: ReadonlySet<string>;
    /** Ben released the Thread's held session in this same command (#14). */
    readonly sessionReleased: boolean;
    readonly harness: HarnessName;
  }): Effect.fn.Return<RoutedSend, SqlError> {
    const { commandId, threadId, messageId, sender, deliveryMode } = input;
    const queued = (fallback?: string): RoutedSend => ({
      outcome: "queued",
      events: [],
      effects: [],
      ...(fallback === undefined ? {} : { fallback }),
    });
    // A spent budget holds an unsolicited Message whatever the Thread is doing (#1, "Delivery
    // decision per Message").
    const size = budgetSize();
    if (
      sender !== "ben" &&
      !input.reset &&
      (yield* WakeBudget.remaining(sql, threadId, size)) === 0
    ) {
      const held = yield* WakeBudget.hold(sql, commandId, threadId, [messageId], size);
      return { outcome: "held", ...held } satisfies RoutedSend;
    }
    // Ben's own Message releases the hold his stop put on the Inbox, in this same command.
    const hold = input.reset ? undefined : yield* decisions.inboxHold(threadId);
    if (hold !== undefined) {
      return queued(
        hold === "crash-loop"
          ? "the Thread kept losing its process, so regent stopped it, and Messages wait until Ben next speaks to it"
          : hold === "stopped"
            ? "the Thread was stopped, so Messages wait until Ben next speaks to it"
            : "Ben stopped the Thread's last turn, so Messages wait until he next speaks to it",
      );
    }
    const attached = yield* decisions.attachment(threadId);
    if (attached !== undefined && (attached.status !== "running" || attached.adapter === null)) {
      return queued(
        "the Thread is being Attached, so it gets the Message through its TUI once that is up",
      );
    }
    const open = yield* readModel.openTurn(threadId);
    const unfinished = yield* readModel.unfinishedDeliveries(threadId);
    if (open === undefined && unfinished.length === 0) {
      const scheduled = yield* deliverWaiting(commandId, threadId, new Set(), {
        fullBudget: input.reset,
        released: input.released,
        extra: { message_id: messageId, sender, budget_spent: 0 },
        sessionReleased: input.sessionReleased,
      });
      const outcome = scheduled.held.includes(messageId) ? "held" : "woke";
      return { outcome, events: scheduled.events, effects: scheduled.effects } satisfies RoutedSend;
    }
    if (deliveryMode === "queue") return queued();
    if (open === undefined) {
      return queued(`no turn is running yet to ${deliveryMode}, so it waits for the next one`);
    }
    const holder = (yield* readModel.lease(threadId))?.holder_kind;
    // Some Harnesses steer and stop turns while Attached (pi through its Adapter: #1, 71-72).
    const reachable = yield* decisions.steerReachable(
      threadId,
      options.harnesses.get(input.harness)?.steersWhileAttached === true,
    );
    if (!reachable) {
      return queued(
        holder === "attached"
          ? `regent cannot ${deliveryMode} an Attached ${input.harness} TUI`
          : `the Thread is not running Headless, so regent cannot ${deliveryMode} it`,
      );
    }
    if (deliveryMode === "interrupt") {
      // Interrupting withdraws a held call, which would answer Ben's Approval for him. Only Ben
      // may: his interrupt cancels the Approval, as his acting on it.
      const waiting = (yield* pendingApprovals(sql, threadId)).length > 0;
      if (waiting && sender !== "ben") {
        return queued("the Thread waits for Ben's Approval, which only Ben may interrupt");
      }
      return {
        outcome: "interrupt-requested",
        events: waiting
          ? yield* cancelApprovals(sql, threadId, "Ben interrupted the turn that asked.")
          : [],
        effects: [
          {
            id: `effect:interrupt:${commandId}`,
            type: HEADLESS_INTERRUPT_EFFECT,
            payload: { messageId },
          },
        ],
      } satisfies RoutedSend;
    }
    for (const delivery of unfinished) {
      const inFlight = yield* deliveringOf(delivery.delivery_id);
      // An unread steer is ahead in the Harness's steering queue, so a later steer cannot pass
      // it. A late one now waits behind the turn like any prompt, so it could.
      const unreadSteer =
        delivery.kind === "steer" &&
        inFlight.every((message) => message.outcome === "steer-requested");
      if (!unreadSteer && inFlight.some((message) => message.sender === sender)) {
        return queued(
          `an earlier Message from ${sender} is queued behind the turn and would be overtaken`,
        );
      }
    }
    const earlier = (yield* readModel.inbox(threadId)).filter(
      (message) => message.status === "pending" && message.sender === sender,
    );
    const delivery = scheduleDelivery(
      commandId,
      [...earlier.map((message) => message.message_id), messageId],
      "steer",
    );
    return {
      outcome: "steer-requested",
      events: [...outcomeChange(earlier, "steer-requested"), ...delivery.events],
      effects: delivery.effects,
    } satisfies RoutedSend;
  });

  /**
   * A steer that missed its turn runs as the next prompt: one Wake, if it carries unsolicited
   * Messages.
   */
  const spendLate = (messages: ReadonlyArray<ReadModel.MessageRow>) =>
    WakeBudget.spend({
      messageIds: messages.filter(WakeBudget.paysForWake).map((message) => message.message_id),
    });

  /**
   * The summary a replacement session's first prompt opens with: the Thread's Messages and the
   * final text of each turn, oldest first, as regent recorded them (#1, "Session changes").
   */
  const seedFor = Effect.fn("HeadlessModule.seedFor")(function* (
    thread: ThreadRow,
    lost: LostReport,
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
      (sender) => sender !== "ben",
    );
    const names = new Map(
      (senderIds.length === 0
        ? []
        : yield* sql<{
            readonly thread_id: string;
            readonly project: string;
            readonly name: string;
          }>`
            SELECT thread_id, project, name FROM threads WHERE ${sql.in("thread_id", senderIds)}
          `
      ).map((row) => [row.thread_id, `${row.project}/${row.name}`] as const),
    );
    const clip = (text: string) =>
      text.length > SEED_ENTRY_CHARS ? `${text.slice(0, SEED_ENTRY_CHARS)} […]` : text;
    const when = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));
    const entries = [
      ...messages.map((message) => ({
        at: message.delivered_at ?? message.created_at,
        text: `${when(message.delivered_at ?? message.created_at)} Message from ${
          message.sender === "ben" ? "ben" : (names.get(message.sender) ?? message.sender)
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
    // The Request it serves, Role instructions included, survives the lost session too (#44).
    const reminder = yield* contextReminder(sql, options.harnesses, {
      threadId: thread.thread_id,
      kind: "reseed",
    });
    return [
      `[regent] Your previous session (${lost.sessionRef}) could not be resumed: ${lost.detail}. This is a new session for the same Thread, ${describe(thread)}. Below is regent's record of the Thread so far, oldest first: the Messages you received and the final reply of each of your turns${entries.length === SEED_ENTRIES ? `, the last ${SEED_ENTRIES} of them` : ""}. Your tool results and working notes are not in it. Pick up from where it ends.`,
      "<regent-record>",
      entries.length === 0 ? "(nothing recorded yet)" : entries.map((e) => e.text).join("\n\n"),
      "</regent-record>",
      ...(reminder === undefined ? [] : ["", reminder]),
    ].join("\n");
  });

  /**
   * A start found the Thread's session lost (#14). Unless it may still be live, the session is
   * replaced: the next start opens a new one whose first prompt carries the seed. A session that
   * may be live holds the Thread until Ben messages it, which tells regent to replace it.
   * `requeued` are Messages this same command puts back in the Inbox, and `closing` the
   * deliveries it ends, as `deliverWhenIdle` takes them.
   */
  const decideLost = Effect.fn("HeadlessModule.decideLost")(function* (
    commandId: string,
    threadId: string,
    now: number,
    report: {
      readonly lost: LostReport;
      readonly holderAlive: boolean;
      readonly requeued: ReadonlySet<string>;
      readonly closing: number;
    },
  ) {
    const { lost, requeued, closing } = report;
    const thread = yield* threadById(threadId);
    if (thread === undefined || thread.archived_at !== null) return { events: [], effects: [] };
    // The Thread moved on from that session meanwhile: try again on the one it has now.
    if (thread.session_ref !== lost.sessionRef) {
      return yield* deliverWhenIdle(commandId, threadId, closing, requeued);
    }
    const recent = lost.modifiedAt !== undefined && now - lost.modifiedAt < RECENT_SESSION_WRITE_MS;
    if (thread.session_released !== lost.sessionRef && (report.holderAlive || recent)) {
      const waiting = (yield* readModel.inbox(threadId)).filter(
        (row) => row.status === "pending" || requeued.has(row.message_id),
      );
      const seconds = Math.max(0, Math.round((now - (lost.modifiedAt ?? now)) / 1000));
      const why = report.holderAlive
        ? "a process holding its Lease may still be running"
        : `its session file changed ${seconds} second${seconds === 1 ? "" : "s"} ago`;
      // regent cannot re-seed it on its own, so the Requests it serves end now (#44, story 35):
      // Ben's word replaces the session later, but the requester should not wait for that.
      const failed = yield* Requests.failServedRequests(
        sql,
        commandId,
        now,
        threadId,
        `${describe(thread)} lost its session (${lost.detail}), and regent cannot give it a new one by itself because ${why}, so it is on hold until Ben replaces the session.`,
      );
      return combine(
        {
          events: [
            { type: SESSION_HELD, payload: { sessionRef: lost.sessionRef, detail: lost.detail } },
            ...outcomeChange(waiting, "held"),
          ],
        },
        failed,
        yield* openAttention(sql, commandId, now, {
          kind: "session-held",
          threadId,
          causeKey: `session-held:${threadId}`,
          summary: `${describe(thread)} could not resume its session ${lost.sessionRef} (${lost.detail}), but ${why}, so a new session could fork it. The Thread is held, and its Messages wait in its Inbox.`,
          hint: `Make sure nothing else is using that session (an open \`claude --resume\` or \`pi --session\`), then send the Thread a Message (\`regent send ${describe(thread)} "..."\`): regent then gives it a new session seeded with a summary of its record.`,
        }),
      );
    }
    const seed = yield* seedFor(thread, lost);
    return combine(
      {
        events: [
          {
            type: SESSION_REPLACED,
            payload: { previous: lost.sessionRef, detail: lost.detail, seed },
          },
          ...(yield* resolveAttention(
            sql,
            { threadId, kinds: ["session-held"] },
            "regent gave the Thread a new session.",
          )),
        ],
      },
      yield* openAttention(sql, commandId, now, {
        kind: "lost-session",
        threadId,
        causeKey: `lost-session:${threadId}`,
        summary: `${describe(thread)} could not resume its session ${lost.sessionRef} (${lost.detail}), so regent gave it a new session, seeded with a summary of its Messages and turn finals. Its tool results and working notes from the old session are gone.`,
        hint: `Check that it picked up where it left off with \`regent show ${describe(thread)}\` or \`regent peek ${describe(thread)}\`. Messaging the Thread clears this.`,
      }),
      yield* deliverWhenIdle(commandId, threadId, closing, requeued),
    );
  });

  /** A Headless process or a birth's hidden TUI started: it takes the Lease. */
  const decideStarted: (
    commandId: string,
    threadId: string | undefined,
    payload: typeof StartedPayload.Type,
    holderKind: "headless" | "birth",
    now: number,
  ) => Effect.Effect<Decision, CommandRejected | SqlError> = Effect.fn(
    "HeadlessModule.decideStarted",
  )(function* (commandId, threadId, payload, holderKind, now) {
    if (threadId === undefined) return yield* reject("A process report needs a Thread.");
    const thread = yield* threadById(threadId);
    if (thread === undefined) return yield* reject(`No Thread has id ${threadId}.`);
    if (thread.archived_at !== null) {
      return yield* reject(`Thread ${describe(thread)} is archived.`);
    }
    if ((yield* decisions.attachment(threadId)) !== undefined) {
      return yield* reject(`Thread ${describe(thread)} is Attached, or being Attached.`);
    }
    const held = yield* readModel.lease(threadId);
    if (held !== undefined && held.generation !== payload.generation) {
      return yield* reject(
        `Thread ${describe(thread)}'s Lease is held by a ${held.holder_kind} process (pid ${held.pid}).`,
      );
    }
    const events: Array<NewEvent> = [
      {
        type: LEASE_ACQUIRED,
        payload: {
          holderKind,
          generation: payload.generation,
          pid: payload.pid,
          processStart: payload.processStart,
          tokenHash: payload.tokenHash ?? null,
        },
      },
    ];
    const effects: Array<NewEffect> = [];
    if (thread.session_ref !== payload.sessionRef) {
      events.push({
        type: SESSION_CHANGED,
        payload: { sessionRef: payload.sessionRef, previous: thread.session_ref },
      });
    }
    // A held session that a process could open after all was not lost (#14).
    if (thread.session_held !== null) {
      events.push(
        { type: SESSION_RELEASED, payload: { sessionRef: thread.session_held } },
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
        summary: `${describe(thread)}'s session ${payload.sessionRef} has an entry from ${at(payload.tipAt)}, after regent last ran it (until ${at(thread.session_left_at)}). Something regent did not start wrote to it, such as a \`claude --resume\` or \`pi --session\` in a terminal, so the Thread and that process may have forked the conversation. regent resumed it anyway.`,
        hint: `Close any other process using that session, then check \`regent show ${describe(thread)}\`. Messaging the Thread clears this.`,
      });
      events.push(...raised.events);
      effects.push(...raised.effects);
    }
    // A fresh process for the Thread is up, so an effect that failed for good on the last
    // one (a stop that never finished) no longer matters.
    if (holderKind === "headless") {
      events.push(
        ...(yield* resolveAttention(
          sql,
          { threadId, kinds: ["effect-failed"] },
          "A new Headless process for the Thread started.",
        )),
      );
    }
    return { events, effects };
  });

  /**
   * A Headless process or a birth's hidden TUI exited: release the Lease, cut its open turn, and
   * deliver what waited. Accepted for archived Threads too: an exit must always release it.
   */
  const decideExited: (
    commandId: string,
    threadId: string | undefined,
    payload: typeof ExitedPayload.Type,
    now: number,
  ) => Effect.Effect<Decision, SqlError> = Effect.fn("HeadlessModule.decideExited")(
    function* (commandId, threadId, payload, now) {
      if (threadId === undefined) return {};
      const held = yield* readModel.lease(threadId);
      if (held === undefined || held.generation !== payload.generation) return {};
      // The process's calls died with it, so its Approvals can never be answered.
      const orphaned = yield* expireApprovals(sql, commandId, now, {
        threadId,
        generation: payload.generation,
        reason: `its Headless process exited (${payload.detail})`,
      });
      const open = yield* readModel.openTurn(threadId);
      const events: Array<NewEvent> = [
        {
          type: LEASE_RELEASED,
          payload: { generation: payload.generation, detail: payload.detail },
        },
        ...(yield* cutOpenTurn(readModel, threadId, payload.detail)),
        ...orphaned.events,
      ];
      // A TUI that shared the process (Codex, #60) lost it: its Attach ends with it, and a
      // later process serves no TUI.
      if ((yield* decisions.anyAttachment(threadId))?.shared === 1) {
        events.push({
          type: ATTACH_ENDED,
          payload: { detail: `the Headless process the TUI shared exited (${payload.detail})` },
        });
      }
      const effects: Array<NewEffect> = [...orphaned.effects];
      const unfinished = yield* readModel.unfinishedDeliveries(threadId);
      const requeued = new Set<string>();
      // A prompt pi accepted but never started a turn for was never read: its Messages go
      // back to the Inbox. They are not redelivered at once, so a pi that dies on every
      // prompt cannot loop; the next send or turn end takes them.
      for (const delivery of unfinished) {
        if (delivery.status !== "sent") continue;
        const requeue = yield* deliveringOf(delivery.delivery_id);
        for (const message of requeue) requeued.add(message.message_id);
        events.push(
          {
            type: DELIVERY_CANCELLED,
            payload: {
              deliveryId: delivery.delivery_id,
              requeue: requeue.map((message) => message.message_id),
            },
          },
          ...steerRequeued(requeue),
        );
      }
      // The process could not resume its session after all: recover, then deliver (#14). A
      // replacement session cannot be lost, so this cannot loop.
      if (payload.resumeFailed !== undefined) {
        return combine(
          { events },
          yield* decideLost(commandId, threadId, now, {
            lost: payload.resumeFailed,
            holderAlive: false,
            requeued,
            closing: unfinished.filter((delivery) => delivery.status === "sent").length,
          }),
        );
      }
      // The Daemon is stopping: the next start continues what this cut (#13).
      if (payload.stoppedBy === "daemon") return { events, effects };
      // The process died mid-turn by itself: regent continues the turn in a new one, up to the
      // crash-loop cap (story 38, amendment 10 of #1).
      if (payload.stoppedBy === undefined && open !== undefined) {
        const resumed = yield* decisions.resumeAfterLoss(commandId, threadId, now, {
          cause: "process-exit",
          turnId: open.turn_id,
          why: `Your Headless process exited unexpectedly (${payload.detail}), so regent started a new one.`,
          requeued: new Set(),
          approvalsExpired: orphaned.events.length > 0,
        });
        if (resumed.effects.length > 0 || resumed.events.length > 0) {
          return combine({ events, effects }, resumed);
        }
      }
      // A scheduled delivery starts a new process itself.
      if (unfinished.some((delivery) => delivery.status === "scheduled")) {
        return { events, effects };
      }
      const next = yield* deliverWaiting(commandId, threadId);
      return combine({ events, effects }, next);
    },
  );

  /**
   * Hands a scheduled delivery to its Thread's process: as a prompt after the running turn, or
   * steered into it. Idempotent: a delivery already handled by an earlier run, or cancelled,
   * is never prompted twice.
   */
  const deliveryEffect = (kind: DeliveryKind) =>
    effect(DeliverEffectPayload, {
      processBound: true,
      execute: Effect.fn("HeadlessModule.executeDelivery")(function* ({
        threadId,
        payload,
        attempt,
      }) {
        if (threadId === undefined) return;
        const delivery = yield* deliveryById(payload.deliveryId);
        if (delivery === undefined || delivery.status !== "scheduled") return;
        const messages = yield* deliveringOf(payload.deliveryId);
        if (messages.length === 0) return;
        // A replacement session's first prompt opens with its seed (#14), and the first prompt
        // after a Driver-reported compaction with the context reminder (`CONTEXT_OWED`).
        const thread = yield* threadById(threadId);
        const seed = thread?.session_seed ?? null;
        // A stopped Thread hears why with whatever next Wakes it (#50).
        const note = thread?.pending_note ?? null;
        const messagesPrompt = yield* promptFor(threadId, messages);
        const noted = note === null ? messagesPrompt : `${note}\n\n${messagesPrompt}`;
        const seeded = seed === null ? noted : `${seed}\n\n${noted}`;
        // The Thread's first Message opens with its Role's instructions (#44, story 87).
        const role = thread?.role ?? null;
        const instructions = thread?.role_instructions ?? null;
        const prompt =
          role !== null && instructions !== null && !(yield* decisions.anyDelivered(threadId))
            ? `${roleBlock(role, instructions)}\n\n${seeded}`
            : seeded;
        if ((yield* decisions.attachment(threadId)) !== undefined) {
          // Attached: through the TUI's Adapter. If it has none, the Messages go back to the
          // Inbox, and the next Adapter's registration delivers them.
          const pushed = yield* adapters.push(threadId, {
            type: "deliver",
            deliveryId: payload.deliveryId,
            prompt,
            deliverAs: kind === "steer" ? "steer" : "followUp",
          });
          return pushed
            ? {
                type: DELIVERY_CONFIRM,
                threadId,
                payload: { deliveryId: payload.deliveryId, disposition: "queued" },
              }
            : {
                type: Supervisor.INPUT_DROPPED,
                threadId,
                payload: { deliveryId: payload.deliveryId },
              };
        }
        const sent = yield* Effect.result(
          kind === "steer"
            ? supervisor.steer(threadId, payload.deliveryId, prompt)
            : supervisor.deliver(threadId, payload.deliveryId, prompt),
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
        // Retried with backoff; the last attempt fails the Messages rather than the effect,
        // so they leave the Inbox with a reason.
        if (attempt < MAX_EFFECT_ATTEMPTS) return yield* sent.failure;
        return {
          type: DELIVERY_FAIL,
          threadId,
          payload: { deliveryId: payload.deliveryId, error: sent.failure.message },
        };
      }),
    });

  return {
    name: "headless",
    commands: {
      ...approvals.commands,
      [MESSAGE_SEND]: command(MessageSend, ({ commandId, threadId, payload }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return yield* reject("A Message needs a Thread.");
          // An agent proves which Thread it speaks for; anything else is Ben.
          const sender =
            payload.from === undefined ? undefined : yield* authenticateAgent(sql, payload.from);
          if (sender?.thread_id === threadId) {
            return yield* reject("A Thread cannot send a Message to itself.");
          }
          const thread = yield* threadById(threadId);
          if (thread === undefined) return yield* reject(`No Thread has id ${threadId}.`);
          if (thread.archived_at !== null) {
            return yield* reject(
              `Thread ${describe(thread)} is archived, so a Message to it would never be delivered.`,
            );
          }
          const deliveryMode = payload.deliveryMode ?? "queue";
          if (options.harnesses.driver(thread.harness) === undefined) {
            return yield* reject(
              `regent cannot run ${thread.harness} Threads Headless yet, so ${describe(thread)} cannot receive Messages.`,
            );
          }
          const messageId = SecureRandom.uuidV4Unsafe();
          const senderId = sender?.thread_id ?? "ben";
          // Ben speaking resets the Wake budget and releases what it held (#7).
          const spoke =
            sender === undefined
              ? yield* WakeBudget.benSpokeTo(sql, threadId, "Ben sent the Thread a Message.")
              : { events: [], released: [], effects: [] };
          // Ben messaging a Thread held for a lost session tells regent to replace it (#14).
          const sessionReleased = sender === undefined && thread.session_held !== null;
          const routed = yield* routeSend({
            commandId,
            threadId,
            messageId,
            sender: senderId,
            deliveryMode,
            reset: sender === undefined,
            released: new Set(spoke.released),
            sessionReleased,
            harness: thread.harness,
          });
          // Ben speaking to the Thread releases the hold his stop put on its Inbox.
          const releasedHold: Array<NewEvent> =
            sender === undefined && (yield* decisions.inboxHeld(threadId))
              ? [{ type: INBOX_RELEASED, payload: {} }]
              : [];
          // Ben speaking to the Thread answers the dialogs it could not ask him. Its Messages to
          // him stay open until he reads them, so `attention` and `inbox` always agree.
          const answered =
            sender === undefined
              ? [
                  ...(yield* resolveAttention(
                    sql,
                    {
                      threadId,
                      kinds: [
                        "dialog-cancelled",
                        "birth-fallback",
                        "lost-session",
                        "session-held",
                        "crash-loop",
                        "session-diverged",
                      ],
                    },
                    "Ben sent the Thread a Message.",
                  )),
                  // Ben has seen the expired Approval, so Continuation may run again.
                  ...(yield* acknowledgeExpired(sql, threadId, "Ben sent the Thread a Message.")),
                ]
              : [];
          return {
            events: [
              ...spoke.events,
              ...(sessionReleased
                ? [{ type: SESSION_RELEASED, payload: { sessionRef: thread.session_held } }]
                : []),
              ...releasedHold,
              {
                type: MESSAGE_QUEUED,
                payload: {
                  messageId,
                  sender: senderId,
                  senderName: sender === undefined ? "ben" : `${sender.project}/${sender.name}`,
                  body: payload.body,
                  deliveryMode,
                  outcome: routed.outcome,
                },
              },
              ...routed.events,
              ...answered,
            ],
            effects: [...routed.effects, ...spoke.effects],
            result: {
              messageId,
              outcome: routed.outcome,
              ...(routed.fallback === undefined ? {} : { fallback: routed.fallback }),
            },
          };
        }),
      ),
      [DELIVERY_CONFIRM]: command(DeliveryConfirm, ({ commandId, threadId, payload }) =>
        Effect.gen(function* () {
          const delivery = yield* deliveryById(payload.deliveryId);
          const delivering = yield* deliveringOf(payload.deliveryId);
          const messageIds = delivering.map((message) => message.message_id);
          const events: Array<NewEvent> =
            payload.late === true && delivery?.status === "scheduled"
              ? [...steerRequeued(delivering), ...spendLate(delivering)]
              : [];
          if (delivery?.status === "scheduled") {
            const handled = payload.disposition === "handled";
            events.push({
              type: DELIVERY_SENT_EVENT,
              payload: {
                deliveryId: payload.deliveryId,
                // Accepted is not yet delivered: the Messages count as delivered when their turn
                // starts, or when pi is idle again having read them. A prompt pi consumed
                // starts no turn, so it is delivered and done now.
                messageIds: handled ? messageIds : [],
                done: handled,
              },
            });
          }
          if (threadId === undefined) return { events };
          // A delivery reached the Harness, so an earlier failed one no longer blocks the Thread.
          events.push(
            ...(yield* resolveAttention(
              sql,
              { threadId, kinds: ["headless-failure"] },
              "A later delivery reached the Thread.",
            )),
          );
          if (payload.disposition !== "handled") return { events };
          if ((yield* readModel.openTurn(threadId)) !== undefined) return { events };
          const next = yield* deliverWaiting(commandId, threadId);
          return { events: [...events, ...next.events], effects: next.effects };
        }),
      ),
      [DELIVERY_FAIL]: command(DeliveryFail, ({ commandId, threadId, payload }, { now }) =>
        Effect.gen(function* () {
          const delivery = yield* deliveryById(payload.deliveryId);
          if (delivery === undefined || delivery.status !== "scheduled") return {};
          const messageIds = (yield* deliveringOf(payload.deliveryId)).map(
            (message) => message.message_id,
          );
          const failed: NewEvent = {
            type: DELIVERY_FAILED_EVENT,
            payload: { deliveryId: payload.deliveryId, messageIds, error: payload.error },
          };
          if (threadId === undefined) return { events: [failed] };
          const thread = yield* threadById(threadId);
          const raised = yield* openAttention(sql, commandId, now, {
            kind: "headless-failure",
            threadId,
            causeKey: `headless-failure:${threadId}`,
            summary: `regent could not deliver ${messageIds.length} Message(s) to ${thread === undefined ? threadId : describe(thread)} after ${MAX_EFFECT_ATTEMPTS} attempts: ${payload.error}`,
            hint: "The Messages failed and were not delivered. Check `regent show` and the Daemon log, fix the cause, then send again. This clears when a delivery reaches the Thread.",
          });
          // Messages that queued behind the failed delivery get their own attempt.
          if ((yield* readModel.openTurn(threadId)) !== undefined) {
            return combine({ events: [failed] }, raised);
          }
          return combine({ events: [failed] }, raised, yield* deliverWaiting(commandId, threadId));
        }),
      ),
      // The Harness read a steer into its running turn: its Messages are delivered.
      [Supervisor.STEER_READ]: command(SteerRead, ({ payload }) =>
        Effect.gen(function* () {
          const delivery = yield* deliveryById(payload.deliveryId);
          if (!isUnfinished(delivery)) return {};
          const delivering = yield* deliveringOf(payload.deliveryId);
          return {
            events: [
              ...outcomeChange(delivering, "steered"),
              {
                type: DELIVERY_SENT_EVENT,
                payload: {
                  deliveryId: payload.deliveryId,
                  messageIds: delivering.map((message) => message.message_id),
                  done: true,
                },
              },
            ],
          };
        }),
      ),
      // The turn ended before the Harness read the steer, so it runs as the next prompt: the
      // delivery stays accepted, and its turn's start delivers it.
      [Supervisor.STEER_LATE]: command(SteerLate, ({ payload }) =>
        Effect.gen(function* () {
          const delivery = yield* deliveryById(payload.deliveryId);
          if (delivery?.status !== "sent") return {};
          const delivering = yield* deliveringOf(payload.deliveryId);
          return { events: [...steerRequeued(delivering), ...spendLate(delivering)] };
        }),
      ),
      // The Harness dropped the prompt unread: its Messages go back to the Inbox, in their
      // arrival slots, and go out with the next delivery.
      [Supervisor.INPUT_DROPPED]: command(InputDropped, ({ commandId, threadId, payload }) =>
        Effect.gen(function* () {
          const delivery = yield* deliveryById(payload.deliveryId);
          if (!isUnfinished(delivery)) return {};
          const delivering = yield* deliveringOf(payload.deliveryId);
          const events: Array<NewEvent> = [
            {
              type: DELIVERY_CANCELLED,
              payload: {
                deliveryId: payload.deliveryId,
                requeue: delivering.map((message) => message.message_id),
              },
            },
            ...steerRequeued(delivering),
          ];
          if (threadId === undefined || (yield* readModel.openTurn(threadId)) !== undefined) {
            return { events };
          }
          const requeued = new Set(delivering.map((message) => message.message_id));
          const next = yield* deliverWhenIdle(commandId, threadId, 1, requeued);
          return { events: [...events, ...next.events], effects: next.effects };
        }),
      ),
      // The running turn stopped for an interrupt-mode Message, or ended first. The turn's end
      // delivers the Inbox; this records how, and delivers if nothing else will.
      [INTERRUPT_SETTLED]: command(InterruptSettled, ({ commandId, threadId, payload }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          const message = (yield* sql<ReadModel.MessageRow>`
            SELECT * FROM messages WHERE message_id = ${payload.messageId}
          `)[0];
          if (message === undefined || message.status === "failed") return {};
          const events = outcomeChange(
            [message],
            payload.result === "idle" ? "queued" : "interrupted",
          );
          if (message.status !== "pending" || (yield* readModel.openTurn(threadId)) !== undefined) {
            return { events };
          }
          const next = yield* deliverWhenIdle(commandId, threadId, 0);
          return { events: [...events, ...next.events], effects: next.effects };
        }),
      ),
      [Supervisor.HEADLESS_STARTED]: command(
        HeadlessStarted,
        ({ commandId, threadId, payload }, { now }) =>
          decideStarted(commandId, threadId, payload, "headless", now),
      ),
      [BIRTH_STARTED]: command(BirthStarted, ({ commandId, threadId, payload }, { now }) =>
        decideStarted(commandId, threadId, payload, "birth", now),
      ),
      [Supervisor.HEADLESS_SESSION_CHANGED]: command(
        HeadlessSessionChanged,
        ({ commandId, threadId, payload }, { now }) =>
          threadId === undefined
            ? Effect.succeed({})
            : ledger.record(commandId, threadId, now, DRIVER_EVENTS, {
                type: "session-changed",
                sessionRef: payload.sessionRef,
              }),
      ),
      [Supervisor.HEADLESS_CONTEXT_COMPACTED]: command(HeadlessContextCompacted, ({ threadId }) =>
        Effect.gen(function* () {
          const thread = threadId === undefined ? undefined : yield* threadById(threadId);
          if (thread === undefined || thread.archived_at !== null) return {};
          if (options.harnesses.get(thread.harness)?.contextReinjection !== "driver") return {};
          const reminder = yield* contextReminder(sql, options.harnesses, {
            threadId: thread.thread_id,
            kind: "compact",
          });
          if (reminder === undefined) return {};
          return { events: [{ type: CONTEXT_OWED, payload: { text: reminder } }] };
        }),
      ),
      [Supervisor.HEADLESS_DIALOG_CANCELLED]: command(
        HeadlessDialogCancelled,
        ({ commandId, threadId, payload }, { now }) =>
          Effect.gen(function* () {
            if (threadId === undefined) return {};
            const thread = yield* threadById(threadId);
            if (thread === undefined || thread.archived_at !== null) return {};
            return yield* openAttention(sql, commandId, now, {
              kind: "dialog-cancelled",
              threadId,
              causeKey: `dialog-cancelled:${threadId}`,
              summary: `${describe(thread)} ${dialogText(payload)}`,
              hint:
                payload.method === "ExitPlanMode"
                  ? `Answer with \`regent send ${describe(thread)} "..."\`, which clears this. To let it implement the plan, first change its Permission mode with \`regent set ${describe(thread)} --permission-mode <mode>\`.`
                  : `Tell the agent what it needs with \`regent send ${describe(thread)} "..."\`, which clears this.`,
            });
          }),
      ),
      [Supervisor.HEADLESS_EXITED]: command(
        HeadlessExited,
        ({ commandId, threadId, payload }, { now }) =>
          decideExited(commandId, threadId, payload, now),
      ),
      // A delivery's start found the session lost. Its Messages go back to the Inbox, and the
      // Thread recovers in a new session or waits for Ben (#14).
      [SESSION_LOST]: command(SessionLost, ({ commandId, threadId, payload }, { now }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          const delivery = yield* deliveryById(payload.deliveryId);
          if (!isUnfinished(delivery)) return {};
          const requeue = yield* deliveringOf(payload.deliveryId);
          return combine(
            {
              events: [
                {
                  type: DELIVERY_CANCELLED,
                  payload: {
                    deliveryId: payload.deliveryId,
                    requeue: requeue.map((message) => message.message_id),
                  },
                },
                ...steerRequeued(requeue),
              ],
            },
            yield* decideLost(commandId, threadId, now, {
              lost: payload.lost,
              holderAlive: payload.holderAlive,
              requeued: new Set(requeue.map((message) => message.message_id)),
              closing: 1,
            }),
          );
        }),
      ),
      // A birth that ended before its first turn started leaves the Thread unborn, so the next
      // delivery births it again, in a new session, and the session never makes its first model
      // request outside the TUI.
      [BIRTH_EXITED]: command(BirthExited, ({ commandId, threadId, payload }, { now }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          const releases = (yield* readModel.lease(threadId))?.generation === payload.generation;
          const exited = yield* decideExited(
            commandId,
            threadId,
            { generation: payload.generation, detail: payload.detail },
            now,
          );
          if (!releases || payload.turnStarted) return exited;
          return combine(exited, { events: [{ type: SESSION_UNBORN, payload: {} }] });
        }),
      ),
      // The delivery that ran the birth now starts the Thread Headless, so Ben hears why. regent
      // never edits Claude's trust records (story 30).
      [BIRTH_FELL_BACK]: command(BirthFellBack, ({ commandId, threadId, payload }, { now }) =>
        Effect.gen(function* () {
          const thread = threadId === undefined ? undefined : yield* threadById(threadId);
          if (thread === undefined || thread.born === "headless") return {};
          const raised = yield* openAttention(sql, commandId, now, {
            kind: "birth-fallback",
            threadId: thread.thread_id,
            causeKey: `birth-fallback:${thread.thread_id}`,
            summary: `${describe(thread)} was born Headless, not in a hidden TUI: ${
              payload.cause === "trust-dialog"
                ? `Claude's trust dialog blocked it in ${payload.cwd}`
                : `Rex could not open a terminal (${payload.detail ?? "unknown"})`
            }. Born Headless, its session lacks Claude Code's interactive tools (such as Artifact and SendFeedback).`,
            hint:
              payload.cause === "trust-dialog"
                ? `Open \`claude\` in ${payload.cwd} once and trust the folder, so later Claude Threads there are born in a TUI, or keep Workspaces under a folder Claude already trusts. regent never edits Claude's trust records. Messaging the Thread clears this.`
                : "Install Rex or start its server (`regent doctor` checks), so later Claude Threads are born in a TUI. Messaging the Thread clears this.",
          });
          return combine(
            { events: [{ type: THREAD_BORN_HEADLESS, payload: { cause: payload.cause } }] },
            raised,
          );
        }),
      ),
      // Driver events pass straight to the Turn ledger: the Supervisor already named the turn
      // and the delivery that started it.
      [Supervisor.TURN_STARTED]: command(TurnStarted, ({ commandId, threadId, payload }, { now }) =>
        threadId === undefined
          ? Effect.succeed({})
          : ledger.record(commandId, threadId, now, DRIVER_EVENTS, {
              type: "turn-started",
              turnId: payload.turnId,
              ...(payload.deliveryId === undefined ? {} : { deliveryId: payload.deliveryId }),
              byBen: payload.byBen === true,
            }),
      ),
      [Supervisor.TURN_ENDED]: command(TurnEnded, ({ commandId, threadId, payload }, { now }) =>
        threadId === undefined
          ? Effect.succeed({})
          : ledger.record(commandId, threadId, now, DRIVER_EVENTS, {
              type: "turn-ended",
              turnId: payload.turnId,
              outcome: payload.outcome,
              ...(payload.finalText === undefined ? {} : { finalText: payload.finalText }),
              benStopped: payload.byBen === true && payload.outcome === "interrupted",
              dropped: [],
            }),
      ),
      // Ben resets the Wake budget by hand; what it held goes out if the Thread is idle.
      [WAKE_BUDGET_RESET]: command(WakeBudgetReset, ({ commandId, threadId }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return yield* reject("A budget reset needs a Thread.");
          const thread = yield* threadById(threadId);
          if (thread === undefined) return yield* reject(`No Thread has id ${threadId}.`);
          if (thread.archived_at !== null) {
            return yield* reject(`Thread ${describe(thread)} is archived.`);
          }
          const spoke = yield* WakeBudget.benSpokeTo(sql, threadId, "Ben reset the Wake budget.");
          const busy =
            (yield* readModel.openTurn(threadId)) !== undefined ||
            (yield* readModel.unfinishedDeliveries(threadId)).length > 0;
          const next = busy
            ? { events: [], effects: [] }
            : yield* deliverWaiting(commandId, threadId, new Set(), {
                fullBudget: true,
                released: new Set(spoke.released),
              });
          return {
            events: [...spoke.events, ...next.events],
            effects: [...spoke.effects, ...next.effects],
            result: {
              left: budgetSize(),
              released: spoke.released.length,
            },
          };
        }),
      ),
      ...translated,
      // The Daemon is stopping as planned (`regent daemon stop`, or a signal): the turn it is
      // about to cut is continued by the next start, free (#13).
      [Supervisor.HEADLESS_STOPPING]: command(HeadlessStopping, ({ threadId }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          const open = yield* readModel.openTurn(threadId);
          const delivering = (yield* readModel.unfinishedDeliveries(threadId)).length > 0;
          if (open === undefined && !delivering) return {};
          return {
            events: [{ type: RESUME_PLANNED, payload: { turnId: open?.turn_id ?? null } }],
          };
        }),
      ),
      // Crash recovery for one Thread (#13), at Daemon start after the process-bound effects
      // were cancelled and before the worker runs (amendment 1 of #1). Its Lease holder was
      // checked by pid and start time: a Headless process or a birth's TUI is gone (recovery
      // killed any survivor), and an Attached TUI may still run.
      // - An Attached TUI still running stays Attached. Its Adapter reconnects and gets what
      //   waited, including deliveries the cancelled effects never made.
      // - Otherwise the Lease is released, the Approvals of the lost process expire, unfinished
      //   deliveries go back to the Inbox, and the holder kind's transition runs: an Attach whose
      //   TUI died or never opened Detaches; a Headless Thread cut mid-turn is continued, and
      //   one whose delivery the crash cut gets it again, under the crash-loop cap. A turn a
      //   planned stop cut is continued free.
      [HEADLESS_RECOVER]: command(HeadlessRecover, ({ commandId, threadId, payload }, { now }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return {};
          const events: Array<NewEvent> = [];
          const planned = (yield* sql<{ readonly turn_id: string | null }>`
            SELECT turn_id FROM planned_resumes WHERE thread_id = ${threadId}
          `)[0];
          if (planned !== undefined) events.push({ type: RESUME_TAKEN, payload: {} });
          const lease = yield* readModel.lease(threadId);
          const attached = yield* decisions.attachment(threadId);
          // A TUI that shared the lost Headless process lost it too (Codex, #60): the Thread
          // recovers as Headless.
          if ((yield* decisions.anyAttachment(threadId))?.shared === 1) {
            events.push({
              type: ATTACH_ENDED,
              payload: { detail: "the Daemon ended, and the Headless process the TUI shared" },
            });
          }
          if (attached?.status === "running" && payload.attachedAlive) {
            events.push(...(yield* decisions.requeueUnfinished(threadId, "scheduled")).events);
            if (attached.adapter !== null) {
              events.push({ type: ATTACH_ADAPTER, payload: { connection: null } });
            }
            return { events };
          }
          // The process that asked is gone, so its Approvals expire and hold Continuation
          // until Ben speaks to the Thread (amendment 9 of #1).
          const orphaned = yield* expireApprovals(sql, commandId, now, {
            threadId,
            reason: "the Daemon restarted",
            afterCrash: true,
          });
          if (attached !== undefined && attached.status !== "handoff") {
            const detached = yield* detach(
              decisions,
              commandId,
              now,
              attached,
              attached.status === "running"
                ? "the TUI exited while the Daemon was down"
                : "the Daemon stopped before the TUI started",
              { afterCrash: true, benStopped: payload.benStopped === true },
            );
            return combine({ events }, orphaned, detached);
          }
          // An Attach that was still stopping the Headless process: it never began.
          if (attached !== undefined) {
            events.push({ type: ATTACH_ENDED, payload: { detail: "the Daemon stopped first" } });
          }
          if (lease !== undefined && lease.holder_kind !== "attached") {
            // regent last knew the session when the last Daemon last recorded something for the
            // Thread, give or take its holder's own last writes: a prompt written later, while
            // no Daemon ran, was not its process's.
            const lastSeen = (yield* sql<{ readonly occurred_at: number }>`
              SELECT occurred_at FROM events WHERE thread_id = ${threadId}
              ORDER BY sequence DESC LIMIT 1
            `)[0]?.occurred_at;
            const leftAt =
              lastSeen === undefined
                ? undefined
                : Math.min(now, lastSeen + CRASHED_HOLDER_WRITE_GRACE_MS);
            events.push({
              type: LEASE_RELEASED,
              payload: {
                generation: lease.generation,
                detail: "the previous Daemon ended",
                ...(leftAt === undefined ? {} : { leftAt }),
              },
            });
          }
          // A birth cut off before its first turn started leaves the Thread unborn. Its first
          // prompt goes again with the next Message, which births it anew.
          const unborn =
            lease?.holder_kind === "birth" &&
            (yield* readModel.recentTurns(threadId, 1)).length === 0;
          if (unborn) events.push({ type: SESSION_UNBORN, payload: {} });
          const open = yield* readModel.openTurn(threadId);
          events.push(...(yield* cutOpenTurn(readModel, threadId, "the previous Daemon ended")));
          const requeued = yield* decisions.requeueUnfinished(threadId);
          events.push(...requeued.events);
          if (unborn) return combine({ events }, orphaned);
          const resumed = yield* decisions.resumeAfterLoss(commandId, threadId, now, {
            cause: planned !== undefined ? "daemon-stop" : "daemon-crash",
            turnId: open?.turn_id ?? planned?.turn_id ?? undefined,
            why:
              planned !== undefined
                ? "regent was restarted (`regent daemon stop`), which stopped your turn."
                : "the regent Daemon ended unexpectedly, and your Headless process with it.",
            requeued: requeued.requeued,
            approvalsExpired: orphaned.events.length > 0,
          });
          return combine({ events }, orphaned, resumed);
        }),
      ),
    },
    projectors: {
      ...WakeBudget.projectors(sql),
      ...approvalProjectors(sql),
      [THREAD_NOTED]: (event) => {
        const p = event.payload as { note: string };
        return sql`
          UPDATE threads
          SET pending_note = CASE WHEN pending_note IS NULL THEN ${p.note}
            ELSE pending_note || char(10) || char(10) || ${p.note} END
          WHERE thread_id = ${event.threadId!}
        `.pipe(Effect.asVoid);
      },
      [INBOX_HELD]: (event) => {
        const p = event.payload as { reason?: Decisions.InboxHoldReason };
        return sql`
          INSERT INTO inbox_holds (thread_id, held_at, reason)
          VALUES (${event.threadId!}, ${event.occurredAt}, ${p.reason ?? "ben-stopped"})
          ON CONFLICT (thread_id) DO NOTHING
        `.pipe(Effect.asVoid);
      },
      [CONTINUATION_COUNTED]: (event) => {
        const p = event.payload as { cause: string };
        return sql`
          INSERT INTO automatic_continuations (thread_id, cause, created_at)
          VALUES (${event.threadId!}, ${p.cause}, ${event.occurredAt})
        `.pipe(Effect.asVoid);
      },
      [RESUME_PLANNED]: (event) => {
        const p = event.payload as { turnId: string | null };
        return sql`
          INSERT INTO planned_resumes (thread_id, turn_id, created_at)
          VALUES (${event.threadId!}, ${p.turnId}, ${event.occurredAt})
          ON CONFLICT (thread_id) DO UPDATE SET
            turn_id = excluded.turn_id, created_at = excluded.created_at
        `.pipe(Effect.asVoid);
      },
      [RESUME_TAKEN]: (event) =>
        sql`DELETE FROM planned_resumes WHERE thread_id = ${event.threadId!}`.pipe(Effect.asVoid),
      [INBOX_RELEASED]: (event) =>
        sql`DELETE FROM inbox_holds WHERE thread_id = ${event.threadId!}`.pipe(Effect.asVoid),
      [MESSAGE_QUEUED]: (event) => {
        const p = event.payload as {
          messageId: string;
          sender: string;
          body: string;
          deliveryMode: string;
          outcome: string;
          /** Spends no Wake: a planned restart's Continuation, or a Request's ending. */
          free?: boolean;
          /** The Request it carries (#48). */
          requestId?: string;
          requestPart?: string;
        };
        return sql`
            INSERT INTO messages (
              message_id, thread_id, sender, body, requested_mode, outcome, status, created_at,
              budget_spent, request_id, request_part
            ) VALUES (
              ${p.messageId}, ${event.threadId!}, ${p.sender}, ${p.body}, ${p.deliveryMode}, ${p.outcome},
              'pending', ${event.occurredAt}, ${p.free === true ? 1 : 0}, ${p.requestId ?? null},
              ${p.requestPart ?? null}
            )
          `.pipe(Effect.asVoid);
      },
      [DELIVERY_SCHEDULED]: Effect.fn("HeadlessModule.projectDeliveryScheduled")(function* (event) {
        const p = event.payload as {
          deliveryId: string;
          messageIds: Array<string>;
          kind?: DeliveryKind;
        };
        yield* sql`
              INSERT INTO deliveries (delivery_id, thread_id, status, kind, created_at, updated_at)
              VALUES (
                ${p.deliveryId}, ${event.threadId!}, 'scheduled', ${p.kind ?? "prompt"},
                ${event.occurredAt}, ${event.occurredAt}
              )
            `;
        yield* sql`
              UPDATE messages SET status = 'delivering', delivery_id = ${p.deliveryId}
              WHERE ${sql.in("message_id", p.messageIds)}
            `;
      }),
      [DELIVERY_SENT_EVENT]: Effect.fn("HeadlessModule.projectDeliverySent")(function* (event) {
        const p = event.payload as {
          deliveryId: string;
          messageIds: Array<string>;
          done: boolean;
        };
        yield* sql`
              UPDATE deliveries SET status = ${p.done ? "done" : "sent"}, updated_at = ${event.occurredAt}
              WHERE delivery_id = ${p.deliveryId} AND status IN ('scheduled', 'sent')
            `;
        if (p.messageIds.length > 0) {
          yield* sql`
                UPDATE messages SET status = 'delivered', delivered_at = ${event.occurredAt}
                WHERE ${sql.in("message_id", p.messageIds)}
              `;
        }
      }),
      [DELIVERY_FAILED_EVENT]: Effect.fn("HeadlessModule.projectDeliveryFailed")(function* (event) {
        const p = event.payload as {
          deliveryId: string;
          messageIds: Array<string>;
          error: string;
        };
        yield* sql`
              UPDATE deliveries SET status = 'failed', updated_at = ${event.occurredAt}
              WHERE delivery_id = ${p.deliveryId}
            `;
        if (p.messageIds.length > 0) {
          yield* sql`
                UPDATE messages SET status = 'failed', failure = ${p.error}
                WHERE ${sql.in("message_id", p.messageIds)}
              `;
        }
      }),
      [DELIVERY_CANCELLED]: Effect.fn("HeadlessModule.projectDeliveryCancelled")(function* (event) {
        const p = event.payload as {
          deliveryId: string;
          requeue: Array<string>;
          /** A stop's (#50): only if its effect is still unclaimed, checked in the transaction. */
          unclaimedOnly?: boolean;
        };
        if (p.unclaimedOnly === true) {
          const pending = yield* sql`
            SELECT 1 FROM effect_outbox
            WHERE effect_id = ${`effect:${p.deliveryId}`} AND status = 'pending'
          `;
          if (pending.length === 0) return;
        }
        yield* sql`
              UPDATE deliveries SET status = 'cancelled', updated_at = ${event.occurredAt}
              WHERE delivery_id = ${p.deliveryId}
            `;
        if (p.requeue.length > 0) {
          yield* sql`
                UPDATE messages SET status = 'pending', delivery_id = NULL
                WHERE ${sql.in("message_id", p.requeue)}
              `;
        }
      }),
      [MESSAGE_OUTCOME]: (event) => {
        const p = event.payload as { messageIds: Array<string>; outcome: string };
        return sql`
            UPDATE messages SET outcome = ${p.outcome} WHERE ${sql.in("message_id", p.messageIds)}
          `.pipe(Effect.asVoid);
      },
      [MESSAGE_FAILED]: Effect.fn("HeadlessModule.projectMessageFailed")(function* (event) {
        const p = event.payload as { messageIds: Array<string>; reason: string };
        yield* sql`
              UPDATE messages SET status = 'failed', failure = ${p.reason}
              WHERE ${sql.in("message_id", p.messageIds)}
            `;
      }),
      [LEASE_ACQUIRED]: (event) => {
        const p = event.payload as {
          holderKind: string;
          generation: string;
          pid: number;
          processStart: string;
          tokenHash?: string | null;
        };
        return sql`
            INSERT INTO leases (
              thread_id, holder_kind, generation, pid, process_start, acquired_at, token_hash
            ) VALUES (
              ${event.threadId!}, ${p.holderKind}, ${p.generation}, ${p.pid}, ${p.processStart},
              ${event.occurredAt}, ${p.tokenHash ?? null}
            )
            ON CONFLICT (thread_id) DO UPDATE SET
              holder_kind = excluded.holder_kind, generation = excluded.generation, pid = excluded.pid,
              process_start = excluded.process_start, acquired_at = excluded.acquired_at,
              token_hash = excluded.token_hash
          `.pipe(Effect.asVoid);
      },
      [LEASE_RELEASED]: Effect.fn("HeadlessModule.projectLeaseReleased")(function* (event) {
        const p = event.payload as { generation: string; leftAt?: number };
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
      [SESSION_CHANGED]: Effect.fn("HeadlessModule.projectSessionChanged")(function* (event) {
        const p = event.payload as { sessionRef: string; previous: string | null };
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
      [SESSION_ENDING]: (event) => {
        const p = event.payload as { sessionRef: string; generation: string };
        return sql`
            UPDATE threads SET session_ending = ${p.sessionRef}, session_ending_generation = ${p.generation}
            WHERE thread_id = ${event.threadId!}
          `.pipe(Effect.asVoid);
      },
      [SESSION_HELD]: (event) => {
        const p = event.payload as { sessionRef: string };
        return sql`
            UPDATE threads SET session_held = ${p.sessionRef} WHERE thread_id = ${event.threadId!}
          `.pipe(Effect.asVoid);
      },
      [SESSION_RELEASED]: (event) => {
        const p = event.payload as { sessionRef: string };
        return sql`
            UPDATE threads SET session_held = NULL, session_released = ${p.sessionRef}
            WHERE thread_id = ${event.threadId!}
          `.pipe(Effect.asVoid);
      },
      [SESSION_REPLACED]: Effect.fn("HeadlessModule.projectSessionReplaced")(function* (event) {
        const p = event.payload as { previous: string; seed: string };
        yield* sql`
              INSERT INTO superseded_sessions (thread_id, session_ref, superseded_at)
              VALUES (${event.threadId!}, ${p.previous}, ${event.occurredAt})
            `;
        yield* sql`
              UPDATE threads SET session_ref = NULL, session_seed = ${p.seed}, session_ending = NULL,
                session_ending_generation = NULL, session_held = NULL, session_released = NULL,
                session_left_at = NULL
              WHERE thread_id = ${event.threadId!}
            `;
      }),
      // The next prompt opens with it, as with a replacement session's seed, and the turn it
      // starts clears it. A second compaction before then replaces the first's reminder; a
      // replacement session's seed, which carries its own, stays.
      [CONTEXT_OWED]: (event) =>
        sql`
          UPDATE threads SET session_seed = ${(event.payload as { text: string }).text}
          WHERE thread_id = ${event.threadId!}
            AND (session_seed IS NULL OR session_seed LIKE '<regent-context>%')
        `.pipe(Effect.asVoid),
      [SESSION_UNBORN]: (event) =>
        sql`
          UPDATE threads SET session_ref = NULL, session_left_at = NULL
          WHERE thread_id = ${event.threadId!}
        `.pipe(Effect.asVoid),
      [THREAD_BORN_HEADLESS]: (event) =>
        sql`UPDATE threads SET born = 'headless' WHERE thread_id = ${event.threadId!}`.pipe(
          Effect.asVoid,
        ),
      [TURN_STARTED_EVENT]: Effect.fn("HeadlessModule.projectTurnStarted")(function* (event) {
        const p = event.payload as {
          turnId: string;
          origin: string;
          deliveryId: string | null;
          promptId?: string;
        };
        yield* sql`
              INSERT INTO turns (
                turn_id, thread_id, origin, delivery_id, status, started_at, prompt_id, session_ref
              )
              VALUES (
                ${p.turnId}, ${event.threadId!}, ${p.origin}, ${p.deliveryId}, 'open',
                ${event.occurredAt}, ${p.promptId ?? null},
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
        yield* sql`
              UPDATE deliveries SET status = 'done', updated_at = ${event.occurredAt}
              WHERE delivery_id = ${p.deliveryId}
            `;
        yield* sql`
              UPDATE messages SET status = 'delivered', delivered_at = ${event.occurredAt}
              WHERE delivery_id = ${p.deliveryId} AND status = 'delivering'
            `;
      }),
      [TURN_ORIGIN_CORRECTED]: (event) => {
        const p = event.payload as { turnId: string; origin: ReadModel.TurnRow["origin"] };
        return sql`UPDATE turns SET origin = ${p.origin} WHERE turn_id = ${p.turnId}`.pipe(
          Effect.asVoid,
        );
      },
      // A later end (the result marking a completed turn failed) keeps the first end time and
      // final text.
      [TURN_ENDED_EVENT]: (event) => {
        const p = event.payload as {
          turnId: string;
          outcome: string;
          finalText?: string | null;
          /** A Claude Stop hook listed background work that holds a Reply (#48). */
          backgroundPending?: boolean;
        };
        return sql`
            UPDATE turns SET status = ${p.outcome}, ended_at = COALESCE(ended_at, ${event.occurredAt}),
              final_text = COALESCE(final_text, ${p.finalText ?? null}),
              background_pending = ${
                p.backgroundPending === undefined
                  ? sql`background_pending`
                  : p.backgroundPending
                    ? 1
                    : 0
              }
            WHERE turn_id = ${p.turnId}
          `.pipe(Effect.asVoid);
      },
      [TURN_CHECKED]: (event) => {
        const p = event.payload as { turnId: string };
        return sql`UPDATE turns SET result_checked = 1 WHERE turn_id = ${p.turnId}`.pipe(
          Effect.asVoid,
        );
      },
      [SUBAGENT_STARTED]: (event) => {
        const p = event.payload as { agentId: string; agentType: string };
        return sql`
            INSERT INTO subagents (thread_id, agent_id, agent_type, started_at)
            VALUES (${event.threadId!}, ${p.agentId}, ${p.agentType}, ${event.occurredAt})
          `.pipe(Effect.asVoid);
      },
      [SUBAGENT_ENDED]: (event) => {
        const p = event.payload as { agentId: string };
        return sql`
            UPDATE subagents SET ended_at = ${event.occurredAt}
            WHERE thread_id = ${event.threadId!} AND agent_id = ${p.agentId}
          `.pipe(Effect.asVoid);
      },
    },
    effects: {
      ...approvals.effects,
      [HEADLESS_DELIVER_EFFECT]: deliveryEffect("prompt"),
      [HEADLESS_STEER_EFFECT]: deliveryEffect("steer"),
      // Stops the running turn for an interrupt-mode Message, then reports how it went. A
      // Harness that never acknowledges is killed (amendment 14 of #1).
      [HEADLESS_INTERRUPT_EFFECT]: effect(InterruptEffectPayload, {
        processBound: true,
        execute: Effect.fn("HeadlessModule.executeInterrupt")(function* ({ threadId, payload }) {
          if (threadId === undefined) return;
          if ((yield* decisions.attachment(threadId)) !== undefined) {
            // Attached pi: the Adapter aborts the turn, and the turn's end delivers the Inbox.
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
      // Process-bound: after a crash the process is gone, and the next launch reads the Thread.
      [HEADLESS_APPLY_SETTINGS_EFFECT]: effect(ApplySettingsPayload, {
        processBound: true,
        execute: ({ threadId, payload }) =>
          threadId === undefined ? Effect.void : supervisor.applySettings(threadId, payload),
      }),
      [HEADLESS_YIELD_EFFECT]: effect(YieldPayload, {
        processBound: true,
        execute: Effect.fn("HeadlessModule.executeYield")(function* ({ threadId, payload }) {
          if (threadId === undefined) return;
          // Without a running turn this returns `idle` at once.
          const interrupted = yield* supervisor.interrupt(
            threadId,
            payload.atToolBoundary ? { atToolBoundary: true } : {},
          );
          yield* supervisor.stop(threadId);
          return {
            type: Decisions.ATTACH_HANDED_OFF,
            threadId,
            payload: { attachId: payload.attachId, interrupted },
          };
        }),
      }),
      // A shared Attach (Codex, #60): the TUI joins the running process, started if need be.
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
                  reason: `the Headless process could not serve the TUI: ${served.failure.message}`,
                },
              };
        }),
      }),
      [Decisions.HEADLESS_TUI_LEFT_EFFECT]: effect(Schema.Struct({}), {
        processBound: true,
        execute: ({ threadId }) =>
          threadId === undefined ? Effect.void : supervisor.tuiLeft(threadId),
      }),
      // What Ben speaking released in a descendant goes out under the descendant's lock.
      [WakeBudget.WAKE_RELEASE_EFFECT]: effect(Schema.Struct({ threadId: Schema.String }), {
        processBound: false,
        execute: ({ payload }) =>
          Effect.succeed({ type: WAKE_BUDGET_RESET, threadId: payload.threadId, payload: {} }),
      }),
      [HEADLESS_STOP_EFFECT]: effect(Schema.Struct({}), {
        processBound: true,
        execute: ({ threadId }) =>
          threadId === undefined ? Effect.void : supervisor.stop(threadId),
      }),
    },
    queries: approvals.queries,
    streams: {
      [THREAD_PEEK]: stream(ThreadPeek, ({ threadId }) =>
        Effect.gen(function* () {
          const thread = yield* threadById(threadId);
          if (thread === undefined) return yield* reject(`No Thread has id ${threadId}.`);
          // Subscribe before reading the snapshot, so nothing falls between them.
          const committed = yield* engine.subscribe;
          const activity = yield* supervisor.activity(threadId);
          const snapshot: PeekEvent = {
            type: "snapshot",
            thread: describe(thread),
            turnState: yield* readModel.turnState(threadId),
            pid: supervisor.pid(threadId) ?? null,
            inbox: (yield* readModel.inbox(threadId)).map((message) => ({
              messageId: message.message_id,
              sender: message.sender,
              body: message.body,
            })),
          };
          const recorded = committed.pipe(
            Stream.filter((event) => event.threadId === threadId),
            // Built from recorded payloads, which are untyped; the client checks each one.
            Stream.map((event) => peekEvent(event) as PeekEvent | undefined),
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
    // Crash recovery (#13). Every Lease is checked against its holder's pid and start time
    // (amendment 5 of #1). A Headless process or a birth's hidden TUI left by the last Daemon is
    // stopped: its pipe watchdog should have, but make sure, and release its Lease only once it
    // is seen gone, so two writers never share the session. One that will not die keeps its
    // Lease, and its Thread is left alone. An Attached TUI still running stays Attached. Then
    // every Thread with something in flight gets the recovery command, whatever its Mode.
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
        yield* Effect.logWarning("Stopping a Headless process left by the previous Daemon", {
          threadId: lease.thread_id,
          pid: lease.pid,
        });
        yield* Effect.sync(() => {
          // A Headless process leads its own process group; a hidden TUI may not.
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
          yield* Effect.logError("A Headless process left by the previous Daemon will not exit", {
            threadId: lease.thread_id,
            pid: lease.pid,
          });
          stillHeld.add(lease.thread_id);
        }
      }
      const inFlight = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM turns WHERE status = 'open'
        UNION SELECT thread_id FROM deliveries WHERE status IN ('scheduled', 'sent')
        UNION SELECT thread_id FROM attachments
        UNION SELECT thread_id FROM planned_resumes
      `;
      const threads = new Set(
        [...leases.map((lease) => lease.thread_id), ...inFlight.map((row) => row.thread_id)].filter(
          (threadId) => !stillHeld.has(threadId),
        ),
      );
      // A TUI that closed while the Daemon was down lost its `SessionEnd` hook, which would
      // have said whether Ben stopped its open turn; its transcript still does.
      const deadTuis = yield* sql<{
        readonly thread_id: string;
        readonly harness: HarnessName;
        readonly cwd: string;
        readonly session_ref: string | null;
      }>`
        SELECT t.thread_id, t.harness, t.cwd, t.session_ref FROM attachments a
        JOIN threads t ON t.thread_id = a.thread_id
        WHERE a.status = 'running'
          AND EXISTS (SELECT 1 FROM turns WHERE thread_id = a.thread_id AND status = 'open')
      `;
      const benStopped = new Set<string>();
      for (const row of deadTuis) {
        const transcript = options.harnesses.get(row.harness)?.transcript;
        if (attachedAlive.has(row.thread_id) || row.session_ref === null) continue;
        if (transcript === undefined) continue;
        const env = scrubbedEnv(process.env, {});
        if (yield* transcript.endedByBen({ cwd: row.cwd, sessionRef: row.session_ref, env })) {
          benStopped.add(row.thread_id);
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
              ...(benStopped.has(threadId) ? { benStopped: true } : {}),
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
