/** The Attention module's operations that clients call (`engine/Operation.ts`). */
import * as Schema from "effect/Schema";
import { AgentCredentials } from "../adapters/agentIdentity.ts";
import { commandOperation, queryOperation } from "../engine/Operation.ts";
import { AttentionItemView } from "./attention.ts";

export const BEN_RECEIVE = "ben.receive";
export const BEN_INBOX_READ = "ben.inbox.read";
export const ATTENTION_LIST = "attention.list";
export const BEN_INBOX = "ben.inbox";

const BenReceiveResult = Schema.Struct({
  messageId: Schema.String,
  /** Always `delivered`: Ben's Inbox takes every Message at once. */
  outcome: Schema.Literal("delivered"),
});
export type BenReceiveResult = typeof BenReceiveResult.Type;

/** An agent's Message to `ben`, from `regent_send`. */
export const BenReceive = commandOperation(BEN_RECEIVE, {
  payload: Schema.Struct({
    from: AgentCredentials,
    body: Schema.String.check(Schema.isNonEmpty()),
  }),
  result: BenReceiveResult,
});

/** `regent inbox` marks what it showed as read. A Hook reads Ben's Inbox without marking it. */
export const BenInboxRead = commandOperation(BEN_INBOX_READ, {
  hookForbidden: true,
  payload: Schema.Struct({ messageIds: Schema.Array(Schema.String) }),
  result: Schema.Struct({ read: Schema.Array(Schema.String) }),
});

export const AttentionList = queryOperation(ATTENTION_LIST, {
  input: Schema.Struct({ all: Schema.optionalKey(Schema.Boolean) }),
  result: Schema.Struct({ items: Schema.Array(AttentionItemView) }),
});

const BenMessageView = Schema.Struct({
  id: Schema.String,
  /** The sending Thread as `project/name`. */
  from: Schema.String,
  fromThreadId: Schema.String,
  body: Schema.String,
  createdAt: Schema.String,
  readAt: Schema.NullOr(Schema.String),
});
export type BenMessageView = typeof BenMessageView.Type;

export const BenInbox = queryOperation(BEN_INBOX, {
  input: Schema.Struct({ all: Schema.optionalKey(Schema.Boolean) }),
  result: Schema.Struct({ messages: Schema.Array(BenMessageView) }),
});
