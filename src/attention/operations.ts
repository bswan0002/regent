/** The attention module's operations that clients call (`engine/Operation.ts`). */
import * as Schema from "effect/Schema";
import { AgentCredentials } from "../adapters/agentIdentity.ts";
import { commandOperation, queryOperation } from "../engine/Operation.ts";
import { AttentionItemView } from "./attention.ts";

export const HUMAN_RECEIVE = "human.receive";
export const HUMAN_INBOX_READ = "human.inbox.read";
export const ATTENTION_SEE = "attention.see";
export const ATTENTION_LIST = "attention.list";
export const HUMAN_INBOX = "human.inbox";

const HumanReceiveResult = Schema.Struct({
  messageId: Schema.String,
  /** Always `delivered`: the user's inbox takes every Message at once. */
  outcome: Schema.Literal("delivered"),
});
export type HumanReceiveResult = typeof HumanReceiveResult.Type;

/** An agent's Message to `human`, from `regent_send`. */
export const HumanReceive = commandOperation(HUMAN_RECEIVE, {
  payload: Schema.Struct({
    from: AgentCredentials,
    body: Schema.String.check(Schema.isNonEmpty()),
  }),
  result: HumanReceiveResult,
});

/** `regent inbox` marks what it showed as read. A hook reads the user's inbox without marking it. */
export const HumanInboxRead = commandOperation(HUMAN_INBOX_READ, {
  hookForbidden: true,
  payload: Schema.Struct({ messageIds: Schema.Array(Schema.String) }),
  result: Schema.Struct({ read: Schema.Array(Schema.String) }),
});

/**
 * The user looked at these items in the TUI (#869), which clears their newness and resolves
 * nothing. Only a client showing them to the user sends it. A Message has its own receipt,
 * `HumanInboxRead`, so its item is left as it is.
 */
export const AttentionSee = commandOperation(ATTENTION_SEE, {
  hookForbidden: true,
  payload: Schema.Struct({ itemIds: Schema.Array(Schema.String) }),
  result: Schema.Struct({ seen: Schema.Array(Schema.String) }),
});

export const AttentionList = queryOperation(ATTENTION_LIST, {
  input: Schema.Struct({ all: Schema.optionalKey(Schema.Boolean) }),
  result: Schema.Struct({ items: Schema.Array(AttentionItemView) }),
});

const HumanMessageView = Schema.Struct({
  id: Schema.String,
  /** The sending Thread as `project:name`. */
  from: Schema.String,
  fromThreadId: Schema.String,
  body: Schema.String,
  createdAt: Schema.String,
  readAt: Schema.NullOr(Schema.String),
});
export type HumanMessageView = typeof HumanMessageView.Type;

export const HumanInbox = queryOperation(HUMAN_INBOX, {
  input: Schema.Struct({ all: Schema.optionalKey(Schema.Boolean) }),
  result: Schema.Struct({ messages: Schema.Array(HumanMessageView) }),
});

/**
 * The same operations under their names from before #477. An adapter of another build works
 * while the protocol matches, and an older CLI works against a newer daemon, so they still send
 * these.
 */
export const LegacyHumanReceive = commandOperation("ben.receive", {
  payload: HumanReceive.payload,
  result: HumanReceive.result,
});
export const LegacyHumanInboxRead = commandOperation("ben.inbox.read", {
  hookForbidden: true,
  payload: HumanInboxRead.payload,
  result: HumanInboxRead.result,
});
export const LegacyHumanInbox = queryOperation("ben.inbox", {
  input: HumanInbox.input,
  result: HumanInbox.result,
});
