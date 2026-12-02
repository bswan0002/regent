/**
 * Attention items and Ben's Inbox (ticket #6): the read models, `ben` as a real recipient, and
 * the queries behind `regent attention` and `regent inbox`.
 *
 * `ben` is a real sender and recipient (#1, story 61): a Thread's Message to `ben` is stored in
 * Ben's Inbox and opens an Attention item at once, so an agent never sees Ben as offline (the
 * relay spike's defect). The item resolves when Ben reads the Message with `regent inbox`, or
 * when he sends that Thread a Message, which answers it.
 *
 * t3code's nearest counterpart is `send_to_user` (`apps/server/src/mcp/toolkits/message/tools.ts`,
 * commit 73c1866), which shows the user a message in the caller's own thread. regent has no chat
 * UI (ADR-0001), so a Message to Ben goes to an Inbox he reads from any terminal.
 */
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { authenticateAgent } from "../adapters/agentIdentity.ts";
import {
  command,
  CommandRejected,
  DaemonEngine,
  type ModuleFactory,
  projector,
  query,
} from "../engine/Module.ts";
import { eventDefinition, newEvent } from "../engine/Event.ts";
import {
  AttentionOpened,
  AttentionResolved,
  combine,
  openAttention,
  listItems,
  resolveAttention,
} from "./attention.ts";
import { commandOperation, NoResult } from "../engine/Operation.ts";
import {
  ATTENTION_LIST,
  AttentionList,
  BEN_INBOX,
  BEN_INBOX_READ,
  BEN_RECEIVE,
  BenInbox,
  BenInboxRead,
  BenReceive,
} from "./operations.ts";

const ATTENTION_DAEMON_STARTED = "attention.daemon-started";

const BenMessageReceived = eventDefinition("ben.message-received", {
  payload: Schema.Struct({
    messageId: Schema.String,
    senderThreadId: Schema.String,
    body: Schema.String,
  }),
});
const BenMessagesRead = eventDefinition("ben.messages-read", {
  payload: Schema.Struct({ messageIds: Schema.Array(Schema.String) }),
});

/** The cause key of a Message to `ben`'s Attention item. */
const benMessageCause = (messageId: string) => `message-to-ben:${messageId}`;

/** At Daemon start: the previous run's Daemon-wide effect failures are behind it. */
const AttentionDaemonStarted = commandOperation(ATTENTION_DAEMON_STARTED, {
  payload: Schema.Struct({}),
  result: NoResult,
});

interface BenMessageRow {
  readonly message_id: string;
  readonly sender_thread_id: string;
  readonly body: string;
  readonly created_at: number;
  readonly read_at: number | null;
  readonly project: string | null;
  readonly name: string | null;
}

const iso = (millis: number | null) =>
  millis === null ? null : DateTime.formatIso(DateTime.makeUnsafe(millis));

const reject = (reason: string) => Effect.fail(new CommandRejected({ reason }));

/**
 * A Message to Ben's Inbox from a Thread, with its Attention item: what `ben.receive` commits,
 * and what a Reply to one of Ben's own Requests commits in the deciding command (#48). The
 * caller picks `messageId`, so a replay never stores two.
 */
export const benReceives = Effect.fn("AttentionModule.benReceives")(function* (
  sql: SqlClient.SqlClient,
  commandId: string,
  now: number,
  input: {
    readonly messageId: string;
    readonly sender: {
      readonly thread_id: string;
      readonly project: string;
      readonly name: string;
    };
    readonly body: string;
    /** What the item says the Thread sent. Defaults to "sent you a Message". */
    readonly what?: string;
  },
) {
  const { messageId, sender, body } = input;
  const preview = body.split("\n")[0]!.slice(0, 120);
  const raised = yield* openAttention(sql, commandId, now, {
    kind: "message-to-ben",
    threadId: sender.thread_id,
    causeKey: benMessageCause(messageId),
    summary: `${sender.project}/${sender.name} ${input.what ?? "sent you a Message"}: ${preview}`,
    hint: `Read it with \`regent inbox\`, or answer with \`regent send ${sender.project}/${sender.name} "..."\`.`,
  });
  return combine(
    {
      events: [newEvent(BenMessageReceived, { messageId, senderThreadId: sender.thread_id, body })],
    },
    raised,
  );
});

export const attentionModule: ModuleFactory = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const engine = yield* DaemonEngine;

  return {
    name: "attention",
    commands: {
      [BEN_RECEIVE]: command(BenReceive, ({ commandId, threadId, payload }, { now }) =>
        Effect.gen(function* () {
          if (threadId !== payload.from.threadId) {
            return yield* reject("A Message to the human is addressed from its sending Thread.");
          }
          const sender = yield* authenticateAgent(sql, payload.from);
          const messageId = `ben:${commandId}`;
          const received = yield* benReceives(sql, commandId, now, {
            messageId,
            sender,
            body: payload.body,
          });
          return {
            ...received,
            result: { messageId, outcome: "delivered" as const },
          };
        }),
      ),
      [ATTENTION_DAEMON_STARTED]: command(AttentionDaemonStarted, () =>
        Effect.gen(function* () {
          const events = [
            ...(yield* resolveAttention(
              sql,
              { threadId: null, kinds: ["effect-failed"] },
              "The Daemon restarted.",
            )),
            // A Hook's item can concern a Thread that will see no more events, such as an
            // archived one, so a restart is its way out.
            ...(yield* resolveAttention(
              sql,
              { kinds: ["hook-failed", "hook-chain"] },
              "The Daemon restarted.",
            )),
          ];
          return { events };
        }),
      ),
      [BEN_INBOX_READ]: command(BenInboxRead, ({ payload }) =>
        Effect.gen(function* () {
          const unread = (yield* sql<{ readonly message_id: string }>`
            SELECT message_id FROM ben_messages WHERE read_at IS NULL
          `)
            .map((row) => row.message_id)
            .filter((id) => payload.messageIds.includes(id));
          if (unread.length === 0) return { result: { read: [] } };
          const resolved = yield* resolveAttention(
            sql,
            { causeKeys: unread.map(benMessageCause) },
            "You read the Message.",
          );
          return {
            events: [newEvent(BenMessagesRead, { messageIds: unread }), ...resolved],
            result: { read: unread },
          };
        }),
      ),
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
        Effect.logWarning("Could not clear the previous run's Attention items", {
          cause: String(cause),
        }),
      ),
    ),
    projectors: {
      [AttentionOpened.name]: projector(AttentionOpened, (event) => {
        const p = event.payload;
        return sql`
          INSERT INTO attention_items (item_id, kind, thread_id, cause_key, summary, hint, created_at)
          VALUES (${p.itemId}, ${p.kind}, ${p.threadId}, ${p.causeKey}, ${p.summary}, ${p.hint},
                  ${event.occurredAt})
        `.pipe(Effect.asVoid);
      }),
      [AttentionResolved.name]: projector(AttentionResolved, (event) => {
        const p = event.payload;
        return sql`
          UPDATE attention_items SET resolved_at = ${event.occurredAt}, resolution = ${p.resolution}
          WHERE item_id = ${p.itemId} AND resolved_at IS NULL
        `.pipe(Effect.asVoid);
      }),
      [BenMessageReceived.name]: projector(BenMessageReceived, (event) => {
        const p = event.payload;
        return sql`
          INSERT INTO ben_messages (message_id, sender_thread_id, body, created_at)
          VALUES (${p.messageId}, ${p.senderThreadId}, ${p.body}, ${event.occurredAt})
        `.pipe(Effect.asVoid);
      }),
      [BenMessagesRead.name]: projector(BenMessagesRead, (event) =>
        sql`
          UPDATE ben_messages SET read_at = ${event.occurredAt}
          WHERE ${sql.in("message_id", event.payload.messageIds)} AND read_at IS NULL
        `.pipe(Effect.asVoid),
      ),
    },
    queries: {
      [ATTENTION_LIST]: query(AttentionList, ({ all }) =>
        listItems(sql, all === true).pipe(Effect.map((items) => ({ items }))),
      ),
      [BEN_INBOX]: query(BenInbox, ({ all }) =>
        sql<BenMessageRow>`
          SELECT m.*, t.project, t.name FROM ben_messages m
          LEFT JOIN threads t ON t.thread_id = m.sender_thread_id
          WHERE ${all === true ? 1 : 0} = 1 OR m.read_at IS NULL
          ORDER BY m.created_at, m.rowid
        `.pipe(
          Effect.map((rows) => ({
            messages: rows.map((row) => ({
              id: row.message_id,
              from: row.project === null ? row.sender_thread_id : `${row.project}/${row.name}`,
              fromThreadId: row.sender_thread_id,
              body: row.body,
              createdAt: iso(row.created_at)!,
              readAt: iso(row.read_at),
            })),
          })),
        ),
      ),
    },
  };
});
