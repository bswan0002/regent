/**
 * The Headless module's operations that clients call (`engine/Operation.ts`): sending a Message,
 * resetting a Wake budget, Peek, and an Attached Adapter's reports. The send payload is built
 * here once (`messagePayload`), so the CLI and the agent tools cannot drift.
 */
import * as Schema from "effect/Schema";
import { AgentCredentials } from "../adapters/agentIdentity.ts";
import { Dropped } from "../engine/boundedFeed.ts";
import { commandOperation, NoResult, streamOperation } from "../engine/Operation.ts";

export const MESSAGE_SEND = "message.send";
/** `regent budget --reset`: Ben resets a Thread's Wake budget (ticket #7). */
export const WAKE_BUDGET_RESET = "wake.budget.reset";
export const THREAD_PEEK = "thread.peek";
/** An Attached Thread's Adapter reports what its Harness does (#9). */
export const ADAPTER_EVENT = "adapter.event";

export const DeliveryMode = Schema.Literals(["queue", "steer", "interrupt"]);
export type DeliveryMode = typeof DeliveryMode.Type;

/** `waiting`: idle with open outgoing Requests (Delegates or Questions), whose Replies Wake it. */
export const TurnState = Schema.Literals([
  "idle",
  "waiting",
  "working",
  "cut-off",
  "blocked-on-approval",
]);

const SendOutcome = Schema.Literals([
  "woke",
  "queued",
  "held",
  "steer-requested",
  "interrupt-requested",
]);

const SendPayload = Schema.Struct({
  body: Schema.String.check(Schema.isNonEmpty()),
  deliveryMode: Schema.optionalKey(DeliveryMode),
  /** An agent sender's credentials. Absent, the sender is `ben`. */
  from: Schema.optionalKey(AgentCredentials),
});

/** A send's payload, as the CLI and the agent tools build it. */
export const messagePayload = (input: {
  readonly body: string;
  readonly mode?: DeliveryMode | undefined;
  readonly from?: AgentCredentials | undefined;
}): typeof SendPayload.Encoded => ({
  body: input.body,
  ...(input.mode === undefined ? {} : { deliveryMode: input.mode }),
  ...(input.from === undefined ? {} : { from: input.from }),
});

export const SendResult = Schema.Struct({
  messageId: Schema.String,
  outcome: SendOutcome,
  /** Why the requested Delivery mode fell back to `queue`, when it did (story 73 of #1). */
  fallback: Schema.optionalKey(Schema.String),
});
export type SendResult = typeof SendResult.Type;

export const MessageSend = commandOperation(MESSAGE_SEND, {
  payload: SendPayload,
  result: SendResult,
});

const BudgetResetResult = Schema.Struct({
  /** Wakes left now: the full budget. */
  left: Schema.Number,
  /** How many held Messages the reset released. */
  released: Schema.Number,
});
export type BudgetResetResult = typeof BudgetResetResult.Type;

export const WakeBudgetReset = commandOperation(WAKE_BUDGET_RESET, {
  payload: Schema.Struct({}),
  result: BudgetResetResult,
});

const TurnOutcome = Schema.Literals(["completed", "interrupted", "failed"]);

export const AdapterEventPayload = Schema.Struct({
  from: AgentCredentials,
  event: Schema.Union([
    Schema.Struct({ type: Schema.Literal("input"), source: Schema.String }),
    Schema.Struct({
      type: Schema.Literal("turn-started"),
      turnId: Schema.String,
      /** The delivery whose prompt started it. */
      deliveryId: Schema.optionalKey(Schema.String),
      /** The input's source, when input started it: `interactive` is Ben typing. */
      source: Schema.optionalKey(Schema.String),
    }),
    /** The Harness read a pushed delivery into its context. */
    Schema.Struct({ type: Schema.Literal("delivery-read"), deliveryId: Schema.String }),
    /**
     * The TUI moved to another session (pi `/new`, `/resume`, `/fork`). Sent with the previous
     * session's credentials, which the Thread still knows.
     */
    Schema.Struct({ type: Schema.Literal("session-changed"), sessionRef: Schema.String }),
    Schema.Struct({
      type: Schema.Literal("turn-ended"),
      turnId: Schema.String,
      outcome: TurnOutcome,
      /** Who stopped an interrupted turn: Ben (Esc), or regent for an interrupt-mode Message. */
      abortedBy: Schema.optionalKey(Schema.Literals(["ben", "regent"])),
      finalText: Schema.optionalKey(Schema.String),
      /** Deliveries pushed for the turn that the Harness never read and no longer holds. */
      dropped: Schema.Array(Schema.String),
    }),
  ]),
});
export type AdapterEvent = typeof AdapterEventPayload.Type.event;

export const AdapterEventReport = commandOperation(ADAPTER_EVENT, {
  payload: AdapterEventPayload,
  result: NoResult,
});

const at = { at: Schema.String };
const ids = { ...at, messageIds: Schema.optionalKey(Schema.Array(Schema.String)) };

/**
 * One Peek event: the Thread's snapshot first, then what is recorded for it and its live tool
 * and text activity. Recorded events are built from untyped event payloads, so every field but
 * `type` and `at` is optional: an event an earlier build recorded still shows.
 */
export const PeekEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    /** The Thread as `project/name`. */
    thread: Schema.String,
    turnState: TurnState,
    pid: Schema.NullOr(Schema.Number),
    inbox: Schema.Array(
      Schema.Struct({ messageId: Schema.String, sender: Schema.String, body: Schema.String }),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("message"),
    ...at,
    messageId: Schema.optionalKey(Schema.String),
    sender: Schema.optionalKey(Schema.String),
    body: Schema.optionalKey(Schema.String),
    outcome: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("outcome"),
    ...ids,
    outcome: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literals(["delivering", "steering", "delivered", "held"]),
    ...ids,
  }),
  Schema.Struct({
    type: Schema.Literal("accepted"),
    ...at,
    deliveryId: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("messages-failed"),
    ...ids,
    reason: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("turn-started"),
    ...at,
    turnId: Schema.optionalKey(Schema.String),
    origin: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("turn-ended"),
    ...at,
    turnId: Schema.optionalKey(Schema.String),
    outcome: Schema.optionalKey(Schema.String),
    finalText: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
  Schema.Struct({
    type: Schema.Literal("process-started"),
    ...at,
    pid: Schema.optionalKey(Schema.Number),
  }),
  Schema.Struct({
    type: Schema.Literal("process-exited"),
    ...at,
    detail: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literals(["session-changed", "session-held"]),
    ...at,
    sessionRef: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("session-replaced"),
    ...at,
    previous: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("subagent-started"),
    ...at,
    agentId: Schema.optionalKey(Schema.String),
    agentType: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("subagent-ended"),
    ...at,
    agentId: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("wake-spent"),
    ...at,
    count: Schema.optionalKey(Schema.Number),
  }),
  Schema.Struct({ type: Schema.Literal("wake-reset"), ...at }),
  Schema.Struct({
    type: Schema.Literal("approval-requested"),
    ...at,
    approvalId: Schema.optionalKey(Schema.String),
    tool: Schema.optionalKey(Schema.String),
    input: Schema.optionalKey(Schema.Unknown),
  }),
  Schema.Struct({
    type: Schema.Literal("approval-answered"),
    ...at,
    approvalId: Schema.optionalKey(Schema.String),
    decision: Schema.optionalKey(Schema.Literals(["allow", "deny"])),
  }),
  Schema.Struct({
    type: Schema.Literal("approval-expired"),
    ...at,
    approvalId: Schema.optionalKey(Schema.String),
    reason: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("activity"),
    kind: Schema.Literal("tool-started"),
    tool: Schema.String,
    summary: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("activity"),
    kind: Schema.Literal("tool-ended"),
    tool: Schema.String,
    isError: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("activity"),
    kind: Schema.Literal("text"),
    text: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("activity"),
    kind: Schema.Literal("awaiting-tool-boundary"),
  }),
  Dropped,
]);
export type PeekEvent = typeof PeekEvent.Type;

/** `regent peek`: a Thread's live events. */
export const ThreadPeek = streamOperation(THREAD_PEEK, {
  input: Schema.Struct({ threadId: Schema.String }),
  event: PeekEvent,
});
