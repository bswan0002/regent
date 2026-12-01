/**
 * Attention items and Ben's Inbox (ticket #6): the read models, the notify effect, `ben` as a
 * real recipient, and the queries behind `regent attention` and `regent inbox`.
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
import { AgentCredentials, authenticateAgent } from "../adapters/agentIdentity.ts";
import {
  command,
  CommandRejected,
  DaemonEngine,
  effect,
  type ModuleFactory,
  query,
} from "../engine/Module.ts";
import {
  ATTENTION_NOTIFY_EFFECT,
  ATTENTION_OPENED,
  ATTENTION_RESOLVED,
  type AttentionItemView,
  type AttentionRow,
  combine,
  openAttention,
  openItems,
  resolveAttention,
  toItemView,
} from "./attention.ts";
import { configuredNotifier, type Notifier } from "./notify.ts";

export const BEN_RECEIVE = "ben.receive";
export const BEN_INBOX_READ = "ben.inbox.read";
export const ATTENTION_LIST = "attention.list";
export const BEN_INBOX = "ben.inbox";

/** At Daemon start: the previous run's Daemon-wide effect failures are behind it. */
const ATTENTION_DAEMON_STARTED = "attention.daemon-started";

const BEN_MESSAGE_RECEIVED = "ben.message-received";
const BEN_MESSAGES_READ = "ben.messages-read";

/** The cause key of a Message to `ben`'s Attention item. */
const benMessageCause = (messageId: string) => `message-to-ben:${messageId}`;

const ReceivePayload = Schema.Struct({
  from: AgentCredentials,
  body: Schema.String.check(Schema.isNonEmpty()),
});
const ReadPayload = Schema.Struct({ messageIds: Schema.Array(Schema.String) });

export interface BenMessageView {
  readonly id: string;
  /** The sending Thread as `project/name`. */
  readonly from: string;
  readonly fromThreadId: string;
  readonly body: string;
  readonly createdAt: string;
  readonly readAt: string | null;
}

export interface BenReceiveResult {
  readonly messageId: string;
  /** Always `delivered`: Ben's Inbox takes every Message at once. */
  readonly outcome: "delivered";
}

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
      events: [
        {
          type: BEN_MESSAGE_RECEIVED,
          payload: { messageId, senderThreadId: sender.thread_id, body },
        },
      ],
    },
    raised,
  );
});

export interface AttentionModuleOptions {
  readonly configDir: string;
  /** Defaults to running the configured notify command. */
  readonly notify?: Notifier;
}

export const makeAttentionModule: (options: AttentionModuleOptions) => ModuleFactory = Effect.fn(
  "AttentionModule.makeAttentionModule",
)(function* (options) {
  const sql = yield* SqlClient.SqlClient;
  const engine = yield* DaemonEngine;
  const notify = options.notify ?? configuredNotifier(options.configDir);

  return {
    name: "attention",
    commands: {
      [BEN_RECEIVE]: command(ReceivePayload, ({ commandId, threadId, payload }, { now }) =>
        Effect.gen(function* () {
          if (threadId !== payload.from.threadId) {
            return yield* reject("A Message to ben is addressed from its sending Thread.");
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
            result: { messageId, outcome: "delivered" } satisfies BenReceiveResult,
          };
        }),
      ),
      [ATTENTION_DAEMON_STARTED]: command(Schema.Struct({}), () =>
        resolveAttention(
          sql,
          { threadId: null, kinds: ["effect-failed"] },
          "The Daemon restarted.",
        ).pipe(Effect.map((events) => ({ events }))),
      ),
      [BEN_INBOX_READ]: command(ReadPayload, ({ payload }) =>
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
            "Ben read the Message.",
          );
          return {
            events: [{ type: BEN_MESSAGES_READ, payload: { messageIds: unread } }, ...resolved],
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
      [ATTENTION_OPENED]: (event) => {
        const p = event.payload as {
          itemId: string;
          kind: string;
          threadId: string | null;
          causeKey: string;
          summary: string;
          hint: string;
        };
        return sql`
          INSERT INTO attention_items (item_id, kind, thread_id, cause_key, summary, hint, created_at)
          VALUES (${p.itemId}, ${p.kind}, ${p.threadId}, ${p.causeKey}, ${p.summary}, ${p.hint},
                  ${event.occurredAt})
        `.pipe(Effect.asVoid);
      },
      [ATTENTION_RESOLVED]: (event) => {
        const p = event.payload as { itemId: string; resolution: string };
        return sql`
          UPDATE attention_items SET resolved_at = ${event.occurredAt}, resolution = ${p.resolution}
          WHERE item_id = ${p.itemId} AND resolved_at IS NULL
        `.pipe(Effect.asVoid);
      },
      [BEN_MESSAGE_RECEIVED]: (event) => {
        const p = event.payload as { messageId: string; senderThreadId: string; body: string };
        return sql`
          INSERT INTO ben_messages (message_id, sender_thread_id, body, created_at)
          VALUES (${p.messageId}, ${p.senderThreadId}, ${p.body}, ${event.occurredAt})
        `.pipe(Effect.asVoid);
      },
      [BEN_MESSAGES_READ]: (event) => {
        const p = event.payload as { messageIds: Array<string> };
        return sql`
          UPDATE ben_messages SET read_at = ${event.occurredAt}
          WHERE ${sql.in("message_id", p.messageIds)} AND read_at IS NULL
        `.pipe(Effect.asVoid);
      },
    },
    effects: {
      // Replay-safe: after a crash the command may run twice, which beats never.
      [ATTENTION_NOTIFY_EFFECT]: effect(Schema.Unknown, {
        processBound: false,
        execute: ({ payload }) => notify(payload as AttentionItemView),
      }),
    },
    queries: {
      [ATTENTION_LIST]: query(
        Schema.Struct({ all: Schema.optionalKey(Schema.Boolean) }),
        ({ all }) =>
          all !== true
            ? openItems(sql).pipe(Effect.map((items) => ({ items })))
            : sql<AttentionRow & { readonly project: string | null; readonly name: string | null }>`
                SELECT a.*, t.project, t.name FROM attention_items a
                LEFT JOIN threads t ON t.thread_id = a.thread_id
                ORDER BY a.created_at, a.rowid
              `.pipe(
                Effect.map((rows) => ({
                  items: rows.map((row) =>
                    toItemView(row, row.project === null ? null : `${row.project}/${row.name}`),
                  ),
                })),
              ),
      ),
      [BEN_INBOX]: query(Schema.Struct({ all: Schema.optionalKey(Schema.Boolean) }), ({ all }) =>
        sql<BenMessageRow>`
          SELECT m.*, t.project, t.name FROM ben_messages m
          LEFT JOIN threads t ON t.thread_id = m.sender_thread_id
          WHERE ${all === true ? 1 : 0} = 1 OR m.read_at IS NULL
          ORDER BY m.created_at, m.rowid
        `.pipe(
          Effect.map((rows) => ({
            messages: rows.map((row): BenMessageView => ({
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
