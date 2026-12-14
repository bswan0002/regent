/** Chat reads one Thread without acquiring its Lease. Only the Daemon knows its transcript path. */
import * as Schema from "effect/Schema";
import { queryOperation, streamOperation } from "../engine/Operation.ts";
import { Mentions } from "../headless/mentions.ts";

const Entry = Schema.Struct({
  id: Schema.String,
  at: Schema.Number,
  kind: Schema.Literals(["user", "assistant", "tool", "notice", "message", "reply"]),
  text: Schema.String,
  author: Schema.optionalKey(Schema.String),
  /** What a Message's author selected in its text (#900). */
  mentions: Schema.optionalKey(Mentions),
  /** Only for a Message carrying the answer back to the Thread that asked. */
  question: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.String),
  /** Only a Message to the user can be marked read. */
  unread: Schema.optionalKey(Schema.String),
  /** The recorded final whose implicit Reply reached the user's Inbox. */
  finalId: Schema.optionalKey(Schema.String),
  /** Keys supplied by the harness for reconciling live and recorded activity. */
  toolId: Schema.optionalKey(Schema.String),
  nativeId: Schema.optionalKey(Schema.String),
  /** The harness's id for a prompt: on its native entry, and on the Message regent sent as it. */
  inputId: Schema.optionalKey(Schema.String),
  /** A retained answer subject to a native display decision. Never replay it on its own. */
  requiresNative: Schema.optionalKey(Schema.Boolean),
  turnId: Schema.optionalKey(Schema.String),
  startedAt: Schema.optionalKey(Schema.Number),
  /** Set only for a Message that could have appeared as bare native input. */
  deliveredAt: Schema.optionalKey(Schema.Number),
  /** A bounded receipt lookup uses the same row number as the paging cursor. */
  receiptRow: Schema.optionalKey(Schema.Int),
  /** Retain eligibility for a bare native echo while delivery is still pending. */
  pendingDelivery: Schema.optionalKey(Schema.Literals(["bare", "wrapped"])),
  /** The live row stays at first sight. A transcript can date it when it was saved. */
  completedAt: Schema.optionalKey(Schema.Number),
  clipped: Schema.optionalKey(Schema.Boolean),
});
export type ChatEntry = typeof Entry.Type;

const Position = Schema.Struct({ at: Schema.Int, source: Schema.Int, row: Schema.Int });
export type Position = typeof Position.Type;

/** Pages advance independently: a turn may contain hundreds of native tool calls. */
const PageRequest = Schema.Struct({
  session: Schema.String,
  recorded: Schema.optionalKey(Position),
  native: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4096))),
});
export type PageRequest = typeof PageRequest.Type;

const ChatEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("recorded"),
    session: Schema.String,
    items: Schema.Array(Entry),
    before: Schema.optionalKey(Position),
    previousSession: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("native"),
    session: Schema.String,
    items: Schema.Array(Entry),
    before: Schema.optionalKey(Schema.String),
    warning: Schema.optionalKey(Schema.String),
    source: Schema.optionalKey(Schema.String),
    invalidated: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("live"),
    session: Schema.String,
    items: Schema.Array(Entry),
    clipped: Schema.Boolean,
    driven: Schema.optionalKey(Schema.Boolean),
  }),
]);
export type ChatEvent = typeof ChatEvent.Type;
export type LiveEvent = Extract<ChatEvent, { readonly type: "live" }>;
export type RecordedEvent = Extract<ChatEvent, { readonly type: "recorded" }>;
export type NativeEvent = Extract<ChatEvent, { readonly type: "native" }>;

/** Without a page request, follow the Thread. A page request reads once.
 * Give cursors to go back, or just the current session to refresh its native tail. */
export const ThreadChat = streamOperation("thread.chat", {
  input: Schema.Struct({ threadId: Schema.String, page: Schema.optionalKey(PageRequest) }),
  event: ChatEvent,
});

export const MAX_RECORDED_ROWS = 1024;
const ReceiptKey = Schema.Struct({
  kind: Schema.Literals(["message", "reply"]),
  row: Schema.Int,
});
export type ReceiptKey = typeof ReceiptKey.Type;
const Receipt = Schema.Union([
  Schema.Struct({ row: Schema.Int, read: Schema.Literal(true) }),
  Schema.Struct({
    row: Schema.Int,
    status: Schema.String,
    repeat: Schema.Boolean,
    deliveredAt: Schema.NullOr(Schema.Number),
    inputId: Schema.optionalKey(Schema.String),
  }),
]);
export type Receipt = typeof Receipt.Type;

/** Only the mutable metadata of entries still in the caller's reading window. */
export const ChatReceipts = queryOperation("thread.chat.receipts", {
  input: Schema.Struct({
    threadId: Schema.String,
    keys: Schema.Array(ReceiptKey).check(Schema.isMaxLength(MAX_RECORDED_ROWS)),
  }),
  result: Schema.Array(Receipt),
});
