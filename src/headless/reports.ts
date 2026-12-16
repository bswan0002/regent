/**
 * The commands a headless process's reports reach the engine as. The Supervisor builds each
 * report against its operation, so a payload is checked where it is made; the headless module,
 * the approval commands, and Claude's turns register the handlers. A leaf module, so that both
 * sides import it without a cycle.
 */
import * as Schema from "effect/Schema";
import {
  type CommandOperation,
  commandOperation,
  NoResult,
  type PayloadOf,
} from "../engine/Operation.ts";
import { TurnFailure } from "./turnFailure.ts";

export const HEADLESS_STARTED = "headless.started";
export const HEADLESS_EXITED = "headless.exited";
export const HEADLESS_SESSION_CHANGED = "headless.session-changed";
/** The model the harness runs, which a Thread with none records (#245). */
export const HEADLESS_MODEL_REPORTED = "headless.model-reported";
/** The harness compacted its context: regent's context goes back with the next prompt. */
export const HEADLESS_CONTEXT_COMPACTED = "headless.context-compacted";
export const HEADLESS_DIALOG_CANCELLED = "headless.dialog-cancelled";
/** The daemon is stopping as planned: the Thread's running turn is about to be cut (#13). */
export const HEADLESS_STOPPING = "headless.stopping";
/** The process went quiet: its idle timer starts, as an outbox timer (#343). */
export const HEADLESS_IDLE_ARMED = "headless.idle-armed";
/**
 * A watched turn's silence clock starts again (#385): at the turn's start, or at the first event
 * after a `turn-silent` item, which it resolves. Its watch is an outbox timer.
 */
export const TURN_WATCH_ARMED = "turn.watch-armed";
/** A watched turn has been silent past its threshold: opens its `turn-silent` item. */
export const TURN_SILENT = "turn.silent";
/** The turn whose silence opened an item ended, or its process: resolves the item. */
export const TURN_SILENCE_OVER = "turn.silence-over";
/** A tool call waits for the user's answer (#12). */
export const APPROVAL_REQUEST = "approval.request";
/** The harness withdrew a pending approval's request. */
export const APPROVAL_WITHDRAWN = "approval.withdrawn";
export const TURN_STARTED = "turn.started";
export const TURN_ENDED = "turn.ended";
/** A driver's own turn end, for a Thread whose ledger comes from hooks: the cross-check. */
export const TURN_RESULT = "turn.result";
/** The harness read a steered delivery into the running turn. */
export const STEER_READ = "steer.read";
/** A steered delivery was still unread when its turn ended: it runs as the next prompt. */
export const STEER_LATE = "steer.late";
/** The harness dropped a delivery's prompt or steer unread: its Messages go back to the inbox. */
export const INPUT_DROPPED = "input.dropped";
/**
 * The send (#412, ADR-0017): a driver, or the attached path, is about to write a delivery's
 * prompt to the process that holds the lease as `generation`. From its commit the delivery is
 * sent.
 */
export const DELIVERY_SEND = "delivery.send";
/**
 * What the harness showed about a delivery's prompt (#900): its id in the harness's history, and
 * the skill it loaded. It moves no status, so a delivery without it is no worse off.
 */
export const DELIVERY_EVIDENCE = "delivery.evidence";

const TurnOutcome = Schema.Literals(["completed", "interrupted", "failed"]);

export const LostReport = Schema.Struct({
  sessionRef: Schema.String,
  detail: Schema.String,
  modifiedAt: Schema.optionalKey(Schema.Number),
});
export type LostReport = typeof LostReport.Type;

export const StartedPayload = Schema.Struct({
  generation: Schema.String,
  pid: Schema.Number,
  processStart: Schema.String,
  sessionRef: Schema.String,
  tokenHash: Schema.optionalKey(Schema.String),
  /** When the resumed session's transcript last had an entry, read before the process began. */
  tipAt: Schema.optionalKey(Schema.Number),
  /** The `<regent-role>` block the process put in its session's instructions (#849). */
  sessionRole: Schema.optionalKey(Schema.String),
});
export const ExitedPayload = Schema.Struct({
  generation: Schema.String,
  code: Schema.optionalKey(Schema.Number),
  detail: Schema.String,
  /** The process could not resume its session after all. */
  resumeFailed: Schema.optionalKey(LostReport),
  /** regent stopped it: for a reason of its own, or because the daemon is stopping. */
  stoppedBy: Schema.optionalKey(Schema.Literals(["regent", "daemon"])),
});
export const DialogCancelledPayload = Schema.Struct({
  method: Schema.String,
  title: Schema.String,
  detail: Schema.optionalKey(Schema.String),
});
export const TurnResultPayload = Schema.Struct({
  generation: Schema.String,
  outcome: TurnOutcome,
  deliveryIds: Schema.Array(Schema.String),
  finalText: Schema.optionalKey(Schema.String),
  detail: Schema.optionalKey(Schema.String),
  failure: Schema.optionalKey(TurnFailure),
});
const DeliveryPayload = Schema.Struct({ deliveryId: Schema.String });
export const DeliveryEvidencePayload = Schema.Struct({
  deliveryId: Schema.String,
  inputId: Schema.optionalKey(Schema.String),
  skillLoaded: Schema.optionalKey(Schema.String),
});

export const DeliveryEvidence = commandOperation(DELIVERY_EVIDENCE, {
  payload: DeliveryEvidencePayload,
  result: NoResult,
});

export const HeadlessStarted = commandOperation(HEADLESS_STARTED, {
  payload: StartedPayload,
  result: NoResult,
});
export const HeadlessExited = commandOperation(HEADLESS_EXITED, {
  payload: ExitedPayload,
  result: NoResult,
});
export const HeadlessSessionChanged = commandOperation(HEADLESS_SESSION_CHANGED, {
  payload: Schema.Struct({ generation: Schema.String, sessionRef: Schema.String }),
  result: NoResult,
});
export const HeadlessModelReported = commandOperation(HEADLESS_MODEL_REPORTED, {
  payload: Schema.Struct({ model: Schema.String }),
  result: NoResult,
});
export const HeadlessContextCompacted = commandOperation(HEADLESS_CONTEXT_COMPACTED, {
  payload: Schema.Struct({}),
  result: NoResult,
});
export const HeadlessDialogCancelled = commandOperation(HEADLESS_DIALOG_CANCELLED, {
  payload: DialogCancelledPayload,
  result: NoResult,
});
export const HeadlessStopping = commandOperation(HEADLESS_STOPPING, {
  payload: Schema.Struct({}),
  result: NoResult,
});
/** `arm` counts the process's idle timers: only the latest one may stop it. */
export const IdleArmedPayload = Schema.Struct({ generation: Schema.String, arm: Schema.Number });
export type IdleArmedPayload = typeof IdleArmedPayload.Type;
export const HeadlessIdleArmed = commandOperation(HEADLESS_IDLE_ARMED, {
  payload: IdleArmedPayload,
  result: NoResult,
});
/** `watch` numbers the process's silence watches: only a turn's latest one may open its item. */
export const TurnWatchPayload = Schema.Struct({
  generation: Schema.String,
  turnId: Schema.String,
  watch: Schema.Number,
  /** When the watch is next due: its delay, then when the silence would reach its threshold. */
  dueAt: Schema.Number,
});
export type TurnWatchPayload = typeof TurnWatchPayload.Type;
export const TurnWatchArmed = commandOperation(TURN_WATCH_ARMED, {
  payload: TurnWatchPayload,
  result: NoResult,
});
export const TurnSilent = commandOperation(TURN_SILENT, {
  payload: Schema.Struct({
    silentForMs: Schema.Number,
    /** The tool running, if one is. */
    tool: Schema.optionalKey(Schema.String),
  }),
  result: NoResult,
});
export const TurnSilenceOver = commandOperation(TURN_SILENCE_OVER, {
  payload: Schema.Struct({ resolution: Schema.String }),
  result: NoResult,
});
/** The Supervisor records a held tool call. */
export const ApprovalRequest = commandOperation(APPROVAL_REQUEST, {
  payload: Schema.Struct({
    generation: Schema.String,
    requestId: Schema.String,
    tool: Schema.String,
    input: Schema.Unknown,
    suggestions: Schema.Array(Schema.Unknown),
    title: Schema.optionalKey(Schema.String),
    reason: Schema.optionalKey(Schema.String),
    blockedPath: Schema.optionalKey(Schema.String),
  }),
  result: Schema.Struct({ approvalId: Schema.String }),
});
export const ApprovalWithdrawn = commandOperation(APPROVAL_WITHDRAWN, {
  payload: Schema.Struct({ generation: Schema.String, requestId: Schema.String }),
  result: NoResult,
});
export const TurnStarted = commandOperation(TURN_STARTED, {
  payload: Schema.Struct({
    turnId: Schema.String,
    deliveryId: Schema.optionalKey(Schema.String),
    /** The user typed it, in a TUI that shares the headless process (Codex, ADR-0012). */
    byHuman: Schema.optionalKey(Schema.Boolean),
  }),
  result: NoResult,
});
export const TurnEnded = commandOperation(TURN_ENDED, {
  payload: Schema.Struct({
    turnId: Schema.String,
    outcome: TurnOutcome,
    finalText: Schema.optionalKey(Schema.String),
    finalItemId: Schema.optionalKey(Schema.String),
    /** The user stopped it in a TUI that shares the process (Codex, #60). */
    byHuman: Schema.optionalKey(Schema.Boolean),
    failure: Schema.optionalKey(TurnFailure),
  }),
  result: NoResult,
});
export const TurnResult = commandOperation(TURN_RESULT, {
  payload: TurnResultPayload,
  result: NoResult,
});
export const SteerRead = commandOperation(STEER_READ, {
  payload: DeliveryPayload,
  result: NoResult,
});
export const SteerLate = commandOperation(STEER_LATE, {
  payload: DeliveryPayload,
  result: NoResult,
});
export const InputDropped = commandOperation(INPUT_DROPPED, {
  payload: DeliveryPayload,
  result: NoResult,
});
export const SendPayload = Schema.Struct({
  deliveryId: Schema.String,
  /** The exact prompt text the process is given. */
  text: Schema.String,
  /** The lease generation of the process about to receive it. */
  generation: Schema.String,
  /** Where the harness's record stood just before the send (#909). */
  checkpoint: Schema.optionalKey(Schema.String),
});
export const DeliverySend = commandOperation(DELIVERY_SEND, {
  payload: SendPayload,
  result: NoResult,
});

/** A report for the engine, its payload checked against its operation where it is built. */
export interface Report {
  readonly type: "report";
  readonly operation: CommandOperation;
  readonly commandId: string;
  readonly payload: unknown;
}

export const report = <Op extends CommandOperation>(
  operation: Op,
  commandId: string,
  payload: PayloadOf<Op>,
): Report => ({ type: "report", operation, commandId, payload });
