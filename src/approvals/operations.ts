/** The approval operations that clients call (`engine/Operation.ts`). */
import * as Schema from "effect/Schema";
import { AgentCredentials } from "../adapters/agentIdentity.ts";
import { commandOperation, queryOperation } from "../engine/Operation.ts";
import { ApprovalView } from "./approvals.ts";

/**
 * The user answers an approval: `regent approve`, `regent deny`, or `regent tui`'s Inbox. The user or an agent may
 * send it (ADR-0020); a hook may not. It is addressed to the approval's Thread, so it is decided under that Thread's lock, in order with
 * the turn end or exit that would expire it.
 */
export const APPROVAL_ANSWER = "approval.answer";
/** One approval by id, for the CLI to find its Thread. */
export const APPROVAL_GET = "approval.get";

const ApprovalAnswerResult = Schema.Struct({
  approvalId: Schema.String,
  /** The Thread as `project:name`. */
  thread: Schema.String,
  call: Schema.String,
  decision: Schema.Literals(["allow", "deny"]),
});
export type ApprovalAnswerResult = typeof ApprovalAnswerResult.Type;

export const ApprovalAnswer = commandOperation(APPROVAL_ANSWER, {
  payload: Schema.Struct({
    approvalId: Schema.String,
    decision: Schema.Literals(["allow", "deny"]),
    /** For `allow`: `session` allows the same call for the rest of the session. */
    scope: Schema.optionalKey(Schema.Literals(["once", "session"])),
    /** For `deny`: told to the agent. */
    reason: Schema.optionalKey(Schema.String),
    /** An agent's credentials, when an agent answers: the answer records its Thread (#765). */
    from: Schema.optionalKey(AgentCredentials),
  }),
  result: ApprovalAnswerResult,
  hookForbidden: true,
});

export const ApprovalGet = queryOperation(APPROVAL_GET, {
  input: Schema.Struct({ approvalId: Schema.String }),
  result: ApprovalView,
});
