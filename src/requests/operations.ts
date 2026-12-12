/** The Requests module's operations that clients call (`engine/Operation.ts`). */
import * as Schema from "effect/Schema";
import { AgentCredentials } from "../adapters/agentIdentity.ts";
import { Dropped } from "../engine/boundedFeed.ts";
import { commandOperation, queryOperation, streamOperation } from "../engine/Operation.ts";
import { WakePolicy } from "../threads/operations.ts";
import type { HarnessReminderKind } from "./reminder.ts";

/** `regent_ask`: a Thread asks its parent, or the user without one, a question (#51). */
export const QUESTION_ASK = "question.ask";
/** `regent_answer` and `regent answer`: the parent or the user answers a question; the first wins. */
export const QUESTION_ANSWER = "question.answer";
/** Stops a Thread and everything below it (#50): `regent stop` and `regent_stop`. */
export const THREAD_STOP = "thread.stop";
/**
 * Cancels a Request its requester no longer needs, stopping its responder (#50), or every Request
 * still open in a batch (#148).
 */
export const REQUEST_CANCEL = "request.cancel";
/** `regent_fail` (#389): a responder that can't do its task ends the Request it serves as failed. */
export const REQUEST_FAIL = "request.fail";
/**
 * Sets a Request's summary, once (#854): `regent summarize`. The first wins, and a later one is
 * told what it is rather than refused, so a hook that runs twice has not failed. The user, a hook, or any agent may, whatever
 * the Request's state, so a hook that finishes after the Request ended has not failed.
 */
export const REQUEST_SUMMARIZE = "request.summarize";
/** One Request's full state, or one batch's with every Request in it (#148). */
export const REQUEST_GET = "request.get";
/** `regent wait`: the endings of one Request, or of every Request in one batch (#387). */
export const REQUEST_WAIT = "request.wait";
/** Open Requests: an agent's outgoing ones, or the fleet's for the user. */
export const REQUEST_LIST = "request.list";
/**
 * The context reminder an adapter injects after its harness compacts or starts a new session
 * (`reminder.ts`): pi's extension asks for it. `text` is null when there is nothing to keep.
 */
export const REQUEST_CONTEXT = "request.context";

export const RequestKind = Schema.Literals(["create", "question"]);
export type RequestKind = typeof RequestKind.Type;
const RequestState = Schema.Literals(["open", "replied", "failed", "cancelled"]);

export const StoppedThread = Schema.Struct({
  id: Schema.String,
  /** `project:name`. */
  thread: Schema.String,
});
export type StoppedThread = typeof StoppedThread.Type;

const StopResult = Schema.Struct({
  /** Every Thread stopped, each child before its parent, the target last. */
  stopped: Schema.Array(StoppedThread),
  /** Every Request cancelled. */
  cancelled: Schema.Array(Schema.String),
});
export type StopResult = typeof StopResult.Type;

export const ThreadStop = commandOperation(THREAD_STOP, {
  payload: Schema.Struct({
    reason: Schema.optionalKey(Schema.String),
    /** An agent stopping a Thread below it. Absent: the user. */
    from: Schema.optionalKey(AgentCredentials),
  }),
  result: StopResult,
});

const CancelStatus = Schema.Struct({
  /** `cancelled`, or how the Request had already ended, with its outcome. */
  status: Schema.Literals(["cancelled", "already replied", "already failed", "already cancelled"]),
  requestId: Schema.String,
  outcome: Schema.NullOr(Schema.String),
});

const CancelResult = Schema.Struct({
  ...CancelStatus.fields,
  stopped: Schema.Array(StoppedThread),
});

/** A batch's cancel: each of its Requests' status, in the order they were sent. */
const BatchCancelResult = Schema.Struct({
  batchId: Schema.String,
  requests: Schema.Array(CancelStatus),
  stopped: Schema.Array(StoppedThread),
});
export type BatchCancelResult = typeof BatchCancelResult.Type;

export const RequestCancel = commandOperation(REQUEST_CANCEL, {
  payload: Schema.Struct({
    /** A Request id, or a batch id. */
    requestId: Schema.String,
    reason: Schema.optionalKey(Schema.String),
    from: AgentCredentials,
  }),
  result: Schema.Union([CancelResult, BatchCancelResult]),
});

export const RequestFail = commandOperation(REQUEST_FAIL, {
  payload: Schema.Struct({
    /** Why it can't do the task: the Request's outcome. */
    reason: Schema.String,
    from: AgentCredentials,
  }),
  result: Schema.Struct({ requestId: Schema.String }),
});

export const RequestSummarize = commandOperation(REQUEST_SUMMARIZE, {
  payload: Schema.Struct({
    requestId: Schema.String,
    summary: Schema.String,
    /** An agent's credentials, when an agent asks. */
    from: Schema.optionalKey(AgentCredentials),
  }),
  result: Schema.Struct({
    requestId: Schema.String,
    /** The summary as kept: one line, bounded. With `already set`, the one it had. */
    summary: Schema.String,
    status: Schema.Literals(["set", "already set"]),
  }),
});

/** What `regent_ask` returns at once. */
const AskResult = Schema.Struct({
  questionId: Schema.String,
  /** Who was asked: the parent as `project:name`, or `human`. */
  to: Schema.String,
  next: Schema.String,
});
export type AskResult = typeof AskResult.Type;

export const QuestionAsk = commandOperation(QUESTION_ASK, {
  payload: Schema.Struct({ question: Schema.String, from: AgentCredentials }),
  result: AskResult,
});

/** What answering a question returns. */
const AnswerResult = Schema.Struct({
  questionId: Schema.String,
  /** The Thread that asked, as `project:name`. */
  child: Schema.String,
});
export type AnswerResult = typeof AnswerResult.Type;

export const QuestionAnswer = commandOperation(QUESTION_ANSWER, {
  payload: Schema.Struct({
    questionId: Schema.String,
    answer: Schema.String,
    /** The parent answering. Absent: the user. */
    from: Schema.optionalKey(AgentCredentials),
  }),
  result: AnswerResult,
  hookForbidden: true,
});

export const RequestView = Schema.Struct({
  id: Schema.String,
  kind: RequestKind,
  /** `human`, or the requesting Thread as `project:name`. */
  requester: Schema.String,
  requesterId: Schema.NullOr(Schema.String),
  responder: Schema.String,
  responderId: Schema.String,
  /** Who receives its ending (#771): `human` and Threads as `project:name`, possibly none. */
  recipients: Schema.Array(Schema.String),
  task: Schema.String,
  firstLine: Schema.String,
  /**
   * What it asks, in one line (#854), or null when nobody has said. Optional only because a busy
   * older Daemon, which a newer CLI keeps using (#210), leaves it out.
   */
  summary: Schema.optionalKey(Schema.NullOr(Schema.String)),
  batchId: Schema.NullOr(Schema.String),
  state: RequestState,
  /** The Reply, or why it failed or was cancelled, once it ended. */
  outcome: Schema.NullOr(Schema.String),
  endedBy: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  endedAt: Schema.NullOr(Schema.String),
  /** Seconds since it opened, to its end if it ended. */
  ageSeconds: Schema.Number,
});
export type RequestView = typeof RequestView.Type;

export const BatchView = Schema.Struct({
  batchId: Schema.String,
  /** `human`, or the requesting Thread as `project:name`. */
  requester: Schema.String,
  requesterId: Schema.NullOr(Schema.String),
  wake: WakePolicy,
  complete: Schema.Boolean,
  createdAt: Schema.String,
  /** Every Request in it, in the order they were sent. */
  requests: Schema.Array(RequestView),
});
export type BatchView = typeof BatchView.Type;

export const RequestGet = queryOperation(REQUEST_GET, {
  input: Schema.Struct({
    /** A Request id, or a batch id. */
    requestId: Schema.String,
    /** An agent asking, which sees every Request and batch, as the user does. Absent: the user. */
    from: Schema.optionalKey(AgentCredentials),
  }),
  result: Schema.Union([RequestView, BatchView]),
});

export const RequestList = queryOperation(REQUEST_LIST, {
  input: Schema.Struct({
    from: Schema.optionalKey(AgentCredentials),
    /** Ended Requests too. */
    all: Schema.optionalKey(Schema.Boolean),
  }),
  result: Schema.Struct({ requests: Schema.Array(RequestView) }),
});

export const RequestContext = queryOperation(REQUEST_CONTEXT, {
  input: Schema.Struct({
    from: AgentCredentials,
    kind: Schema.Literals(["compact", "clear"]) satisfies Schema.Codec<HarnessReminderKind>,
  }),
  result: Schema.Struct({ text: Schema.NullOr(Schema.String) }),
});

/**
 * One `regent wait` event: every Request waited on as it stands, then each ending after it. The
 * stream ends once every Request has ended. `dropped` is the engine's marker for a reader that
 * fell behind: read a fresh snapshot.
 */
export const WaitEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("snapshot"), requests: Schema.Array(RequestView) }),
  Schema.Struct({ type: Schema.Literal("ended"), request: RequestView }),
  Dropped,
]);
export type WaitEvent = typeof WaitEvent.Type;

export const RequestWait = streamOperation(REQUEST_WAIT, {
  input: Schema.Struct({
    /** A Request id, or a batch id. */
    requestId: Schema.String,
  }),
  event: WaitEvent,
});
