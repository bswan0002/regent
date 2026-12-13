/**
 * Attention items and the user's inbox (ticket #6): the read models, `human` as a real recipient, and
 * the queries behind `regent inbox`.
 *
 * `human` is a real sender and recipient (#1, story 61): a Thread's Message to `human` is stored in
 * the user's inbox and opens an attention item at once, so an agent never sees the user as offline (the
 * relay spike's defect). The item resolves when the user reads the Message with `regent inbox`, or
 * when they send that Thread a Message, which answers it, or when their attach opens that Thread's
 * TUI (#784).
 *
 * t3code's nearest counterpart is `send_to_user` (`apps/server/src/mcp/toolkits/message/tools.ts`,
 * commit 73c1866), which shows the user a message in the caller's own thread. regent has no chat
 * UI (ADR-0001), so a Message to the user goes to an inbox they read from any terminal.
 */
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { authenticateAgent } from "../adapters/agentIdentity.ts";
import {
  type Command,
  command,
  CommandRejected,
  DaemonEngine,
  type DecideContext,
  type ModuleFactory,
  projector,
  query,
  stage,
} from "../engine/Module.ts";
import { eventDefinition, newEvent } from "../engine/Event.ts";
import {
  AttentionOpened,
  AttentionResolved,
  AttentionSeen,
  combine,
  type JoinedThreadName,
  openAttention,
  listItems,
  resolveAttention,
} from "./attention.ts";
import { commandOperation, NoResult } from "../engine/Operation.ts";
import type { ThreadRow } from "../threads/row.ts";
import { qualifiedName } from "../threads/vocabulary.ts";
import {
  ATTENTION_LIST,
  ATTENTION_SEE,
  AttentionList,
  AttentionSee,
  HUMAN_INBOX,
  HUMAN_INBOX_READ,
  HUMAN_RECEIVE,
  HumanInbox,
  HumanInboxRead,
  HumanReceive,
  LegacyHumanInbox,
  LegacyHumanInboxRead,
  LegacyHumanReceive,
} from "./operations.ts";

const ATTENTION_DAEMON_STARTED = "attention.daemon-started";
const encodeIds = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

export const HumanMessageReceived = eventDefinition("human.message-received", {
  payload: Schema.Struct({
    messageId: Schema.String,
    senderThreadId: Schema.String,
    body: Schema.String,
  }),
});
export const HumanMessagesRead = eventDefinition("human.messages-read", {
  // The Inbox can read Messages from several Threads in one unaddressed command.
  payload: Schema.Struct({
    messageIds: Schema.Array(Schema.String),
    senderThreadIds: Schema.Array(Schema.String),
  }),
});

/** The cause key of a Message to `human`'s attention item. */
const humanMessageCause = (messageId: string) => `message-to-human:${messageId}`;

/** At daemon start: the previous run's daemon-wide effect failures are behind it. */
const AttentionDaemonStarted = commandOperation(ATTENTION_DAEMON_STARTED, {
  payload: Schema.Struct({}),
  result: NoResult,
});

type HumanMessageRow = {
  readonly message_id: string;
  readonly sender_thread_id: string;
  readonly body: string;
  readonly created_at: number;
  readonly read_at: number | null;
} & JoinedThreadName;

const iso = (millis: number | null) =>
  millis === null ? null : DateTime.formatIso(DateTime.makeUnsafe(millis));

const reject = (reason: string) => Effect.fail(new CommandRejected({ reason }));

/**
 * A Message to the user's inbox from a Thread, with its attention item: what `human.receive` commits,
 * and what a Reply to one of the user's own Requests commits in the deciding command (#48). The
 * caller picks `messageId`, so a replay never stores two.
 */
export const humanReceives = Effect.fn("AttentionModule.humanReceives")(function* (
  sql: SqlClient.SqlClient,
  commandId: string,
  now: number,
  input: {
    readonly messageId: string;
    readonly sender: Pick<ThreadRow, "thread_id" | "project" | "name">;
    readonly body: string;
    /** What the item says the Thread sent. Defaults to "sent you a Message". */
    readonly what?: string;
  },
) {
  const { messageId, sender, body } = input;
  const preview = body.split("\n")[0]!.slice(0, 120);
  const raised = yield* openAttention(sql, commandId, now, {
    kind: "message-to-human",
    threadId: sender.thread_id,
    causeKey: humanMessageCause(messageId),
    summary: `${qualifiedName(sender)} ${input.what ?? "sent you a Message"}: ${preview}`,
    hint: `Read it with \`regent inbox\`, or answer with \`regent send ${qualifiedName(sender)} "..."\`.`,
  });
  return combine(
    {
      events: [
        newEvent(HumanMessageReceived, { messageId, senderThreadId: sender.thread_id, body }),
      ],
    },
    raised,
  );
});

/**
 * Marks read every unread Message `senderThreadId` sent the user, and resolves their items: what
 * an attach the user asked for commits once its TUI has opened (#784), as opening a Thread reads
 * what it sent. Returns the events to stage, none when nothing was unread.
 */
export const readMessagesFrom = Effect.fn("AttentionModule.readMessagesFrom")(function* (
  sql: SqlClient.SqlClient,
  senderThreadId: string,
) {
  const unread = (yield* sql<{ readonly message_id: string }>`
    SELECT message_id FROM human_messages
    WHERE read_at IS NULL AND sender_thread_id = ${senderThreadId}
  `).map((row) => row.message_id);
  if (unread.length === 0) return [];
  const resolved = yield* resolveAttention(
    sql,
    { causeKeys: unread.map(humanMessageCause) },
    "You opened its TUI.",
  );
  return [
    newEvent(HumanMessagesRead, { messageIds: unread, senderThreadIds: [senderThreadId] }),
    ...resolved,
  ];
});

export const attentionModule: ModuleFactory = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const engine = yield* DaemonEngine;

  // Each handler is served under its name and under its name from before #477 (`operations.ts`).
  const receive = Effect.fn("attention.receive")(function* (
    { commandId, threadId, payload }: Command<typeof HumanReceive.payload.Type>,
    { now }: DecideContext,
  ) {
    if (threadId !== payload.from.threadId) {
      return yield* reject("A Message to the human is addressed from its sending Thread.");
    }
    const sender = yield* authenticateAgent(sql, payload.from);
    const messageId = `human:${commandId}`;
    const received = yield* humanReceives(sql, commandId, now, {
      messageId,
      sender,
      body: payload.body,
    });
    yield* stage(received.events);
    return {
      effects: received.effects,
      result: { messageId, outcome: "delivered" as const },
    };
  });
  const inboxRead = Effect.fn("attention.inboxRead")(function* ({
    payload,
  }: Command<typeof HumanInboxRead.payload.Type>) {
    const ids = yield* encodeIds(payload.messageIds).pipe(Effect.orDie);
    const messages = yield* sql<Pick<HumanMessageRow, "message_id" | "sender_thread_id">>`
      SELECT message_id, sender_thread_id FROM human_messages
      WHERE read_at IS NULL AND message_id IN (SELECT value FROM json_each(${ids}))
      ORDER BY rowid
    `;
    if (messages.length === 0) return { result: { read: [] } };
    const unread = messages.map((row) => row.message_id);
    const senderThreadIds = [...new Set(messages.map((row) => row.sender_thread_id))];
    const resolved = yield* resolveAttention(
      sql,
      { causeKeys: unread.map(humanMessageCause) },
      "You read the Message.",
    );
    yield* stage([
      newEvent(HumanMessagesRead, { messageIds: unread, senderThreadIds }),
      ...resolved,
    ]);
    return { result: { read: unread } };
  });
  const see = Effect.fn("attention.see")(function* ({
    payload,
  }: Command<typeof AttentionSee.payload.Type>) {
    const ids = yield* encodeIds(payload.itemIds).pipe(Effect.orDie);
    const seen = (yield* sql<{ readonly item_id: string }>`
      SELECT item_id FROM attention_items
      WHERE resolved_at IS NULL AND seen_at IS NULL AND kind <> 'message-to-human'
        AND item_id IN (SELECT value FROM json_each(${ids}))
      ORDER BY rowid
    `).map((row) => row.item_id);
    if (seen.length > 0) yield* stage([newEvent(AttentionSeen, { itemIds: seen })]);
    return { result: { seen } };
  });
  const inbox = ({ all }: typeof HumanInbox.input.Type) =>
    sql<HumanMessageRow>`
      SELECT m.*, t.project, t.name FROM human_messages m
      LEFT JOIN threads t ON t.thread_id = m.sender_thread_id
      WHERE ${all === true ? 1 : 0} = 1 OR m.read_at IS NULL
      ORDER BY m.created_at, m.rowid
    `.pipe(
      Effect.map((rows) => ({
        messages: rows.map((row) => ({
          id: row.message_id,
          from: row.project === null ? row.sender_thread_id : qualifiedName(row),
          fromThreadId: row.sender_thread_id,
          body: row.body,
          createdAt: iso(row.created_at)!,
          readAt: iso(row.read_at),
        })),
      })),
    );

  return {
    name: "attention",
    commands: {
      [HUMAN_RECEIVE]: command(HumanReceive, receive),
      [LegacyHumanReceive.name]: command(LegacyHumanReceive, receive),
      [ATTENTION_DAEMON_STARTED]: command(AttentionDaemonStarted, () =>
        Effect.gen(function* () {
          yield* stage([
            ...(yield* resolveAttention(
              sql,
              { threadId: null, kinds: ["effect-failed"] },
              "The daemon restarted.",
            )),
            // A hook's item can concern a Thread that will see no more events, such as an
            // archived one, so a restart is its way out.
            ...(yield* resolveAttention(
              sql,
              { kinds: ["hook-failed", "hook-chain"] },
              "The daemon restarted.",
            )),
          ]);
          return {};
        }),
      ),
      [ATTENTION_SEE]: command(AttentionSee, see),
      [HUMAN_INBOX_READ]: command(HumanInboxRead, inboxRead),
      [LegacyHumanInboxRead.name]: command(LegacyHumanInboxRead, inboxRead),
    },
    recover: Effect.suspend(() =>
      engine.dispatch({
        commandId: `attention:daemon-started:${SecureRandom.uuidV4Unsafe()}`,
        type: ATTENTION_DAEMON_STARTED,
        payload: {},
      }),
    ).pipe(
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not clear the previous run's attention items", {
          cause: String(cause),
        }),
      ),
    ),
    projectors: [
      projector(AttentionOpened, (event) => {
        const p = event.payload;
        return sql`
          INSERT INTO attention_items (item_id, kind, thread_id, cause_key, summary, hint, created_at)
          VALUES (${p.itemId}, ${p.kind}, ${p.threadId}, ${p.causeKey}, ${p.summary}, ${p.hint},
                  ${event.occurredAt})
        `.pipe(Effect.asVoid);
      }),
      projector(AttentionResolved, (event) => {
        const p = event.payload;
        return sql`
          UPDATE attention_items SET resolved_at = ${event.occurredAt}, resolution = ${p.resolution}
          WHERE item_id = ${p.itemId} AND resolved_at IS NULL
        `.pipe(Effect.asVoid);
      }),
      projector(AttentionSeen, (event) =>
        sql`
          UPDATE attention_items SET seen_at = ${event.occurredAt}
          WHERE ${sql.in("item_id", event.payload.itemIds)} AND seen_at IS NULL
        `.pipe(Effect.asVoid),
      ),
      projector(HumanMessageReceived, (event) => {
        const p = event.payload;
        return sql`
          INSERT INTO human_messages (message_id, sender_thread_id, body, created_at)
          VALUES (${p.messageId}, ${p.senderThreadId}, ${p.body}, ${event.occurredAt})
        `.pipe(Effect.asVoid);
      }),
      projector(HumanMessagesRead, (event) =>
        sql`
          UPDATE human_messages SET read_at = ${event.occurredAt}
          WHERE ${sql.in("message_id", event.payload.messageIds)} AND read_at IS NULL
        `.pipe(Effect.asVoid),
      ),
    ],
    queries: {
      [ATTENTION_LIST]: query(AttentionList, ({ all }) =>
        listItems(sql, all === true).pipe(Effect.map((items) => ({ items }))),
      ),
      [HUMAN_INBOX]: query(HumanInbox, inbox),
      [LegacyHumanInbox.name]: query(LegacyHumanInbox, inbox),
    },
  };
});
