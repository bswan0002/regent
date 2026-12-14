/**
 * A keyset window on Regent's existing projections. As in t3code's ProjectionStore
 * (73c1866, getThreadSnapshotWindow), limit each index walk before merging the sources.
 * The row number breaks ties even for a batch committed in the same millisecond.
 */
import { barePrompt } from "../headless/envelope.ts";
import { storedMentions } from "../headless/mentions.ts";
import { correlationId, fingerprint } from "../harness/historyPage.ts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { type ThreadRow } from "../threads/row.ts";
import { qualifiedName } from "../threads/vocabulary.ts";
import { isWaitSender } from "../waits/waits.ts";
import { ChatReceipts, type ChatEntry, type Position, type RecordedEvent } from "./operations.ts";
import { query } from "../engine/Module.ts";
import { deliveryFields } from "./receipts.ts";

const PAGE_ROWS = 40;
const ITEM_CHARS = 32_768;
const PAGE_CHARS = 96_000;

/** Session references can be absolute paths. They need never leave the Daemon. */
export const sessionKey = (harness: string, ref: string | null) =>
  fingerprint(JSON.stringify([harness, ref]));

interface RecordRow extends Position {
  readonly id: string;
  readonly body: string | null;
  readonly sender: string | null;
  readonly requested_mode: string | null;
  readonly request_part: string | null;
  readonly mentions: string | null;
  readonly project: string | null;
  readonly name: string | null;
  readonly status: string | null;
  readonly unread: number;
  readonly possible_repeat: number;
  readonly paired_at: number | null;
  readonly prompt_id: string | null;
  readonly question: string | null;
  readonly reply_turn_id: string | null;
  readonly reply_text: string | null;
  readonly started_at: number | null;
  readonly final_item_id: string | null;
  readonly input_id: string | null;
}

const entry = (row: RecordRow): ChatEntry => {
  const body = row.reply_text ?? row.body ?? "";
  const text =
    body.length <= ITEM_CHARS
      ? body
      : body.slice(0, ITEM_CHARS).replace(/[\uD800-\uDBFF]$/, "") + "\n[… truncated]";
  const at = row.at;
  const clip = body.length > ITEM_CHARS ? { clipped: true } : {};
  if (row.source === 0) {
    const sender = row.sender!;
    const author =
      row.project !== null && row.name !== null
        ? qualifiedName({ project: row.project, name: row.name })
        : isWaitSender(sender)
          ? "regent"
          : sender;
    // Those past a clipped body would only fill the page.
    const mentions = storedMentions(row.mentions).filter(({ end }) => end <= ITEM_CHARS);
    return {
      ...clip,
      ...(mentions.length ? { mentions } : {}),
      ...(row.question ? { question: row.question } : {}),
      id: "message:" + row.id,
      receiptRow: row.row,
      kind: "message",
      at,
      author,
      text,
      ...deliveryFields(
        {
          status: row.status!,
          repeat: !!row.possible_repeat,
          deliveredAt: row.paired_at,
          ...(row.input_id === null ? {} : { inputId: row.input_id }),
        },
        row.request_part === null &&
          barePrompt({ sender, body, requested_mode: row.requested_mode! }),
      ),
    };
  }
  // Only native ids can be compared across projections. The ledger's own
  // generated turn_id is an anchor, never a provider prompt id.
  const nativeId = correlationId(row.final_item_id);
  const identity = {
    ...(row.started_at === null ? {} : { startedAt: row.started_at }),
    ...(row.prompt_id ? { turnId: row.prompt_id } : {}),
    ...(nativeId ? { nativeId } : {}),
  };
  if (row.source === 1) {
    // A replacement session has no authority over the prior item's
    // visibility. A Reply already delivered to the user has its own row.
    if (row.final_item_id && row.started_at === null)
      return { id: "turn:" + row.id, kind: "notice", at, text: "Assistant message unavailable" };
    return {
      ...clip,
      id: "turn:" + row.id,
      kind: text ? "assistant" : "notice",
      at,
      text,
      ...identity,
      ...(nativeId ? { requiresNative: true } : {}),
      ...(row.status === "completed" ? {} : { status: row.status! }),
    };
  }
  if (row.source === 3) return { id: "approval:" + row.id, kind: "notice", at, text };
  return {
    ...clip,
    id: "reply:" + row.id,
    receiptRow: row.row,
    kind: "reply",
    at,
    text,
    ...(row.unread ? { unread: row.id } : {}),
    ...(row.reply_turn_id === null ? {} : { finalId: "turn:" + row.reply_turn_id }),
    ...identity,
  };
};

export const recordedPage = Effect.fn("Chat.recordedPage")(function* (
  sql: SqlClient.SqlClient,
  thread: ThreadRow,
  before?: Position,
) {
  const id = thread.thread_id;
  const { at, source, row } = before ?? { at: Number.MAX_SAFE_INTEGER, source: 4, row: 0 };
  // An exact timestamp may straddle a page. Each arm walks (time, rowid) backwards.
  const edge = (kind: number) =>
    kind < source ? Number.MAX_SAFE_INTEGER : kind === source ? row : 0;
  const rows = yield* sql<RecordRow>`
    WITH incoming AS (
      SELECT created_at AS at, 0 AS source, m.rowid AS row, message_id AS id,
        substr(m.body, 1, ${ITEM_CHARS + 1}) AS body, sender, status, 0 AS unread,
        possible_repeat, delivered_at AS paired_at,
        CASE WHEN request_part='ending' THEN request_id END AS question_id
      FROM messages m WHERE m.thread_id = ${id} AND (created_at, m.rowid) < (${at}, ${edge(0)})
      ORDER BY created_at DESC, m.rowid DESC LIMIT ${PAGE_ROWS + 1}
    ), finals AS (
      SELECT ended_at AS at, 1 AS source, rowid AS row, turn_id AS id,
        CASE WHEN unverified_final = 0 THEN substr(final_text, 1, ${ITEM_CHARS + 1}) END AS body,
        NULL AS sender, status,
        0 AS unread, 0 AS possible_repeat, NULL AS paired_at, NULL AS question_id
      FROM turns WHERE thread_id = ${id} AND ended_at IS NOT NULL
        AND (ended_at, rowid) < (${at}, ${edge(1)})
        AND ((unverified_final = 0 AND length(final_text) > 0) OR status <> 'completed')
      ORDER BY ended_at DESC, rowid DESC LIMIT ${PAGE_ROWS + 1}
    ), outgoing AS (
      SELECT created_at AS at, 2 AS source, rowid AS row, message_id AS id,
        substr(body, 1, ${ITEM_CHARS + 1}) AS body, NULL AS sender, NULL AS status,
        read_at IS NULL AS unread, 0 AS possible_repeat, NULL AS paired_at, NULL AS question_id
      FROM human_messages WHERE sender_thread_id = ${id} AND (created_at, rowid) < (${at}, ${edge(2)})
      ORDER BY created_at DESC, rowid DESC LIMIT ${PAGE_ROWS + 1}
    ), decisions AS (
      SELECT answered_at AS at, 3 AS source, rowid AS row, approval_id AS id,
        substr(tool,1,128) || CASE WHEN status='denied' THEN ' · denied'
          WHEN scope='session' THEN ' · allowed for session' ELSE ' · allowed once' END AS body,
        NULL AS sender, status, 0 AS unread, 0 AS possible_repeat,
        NULL AS paired_at, NULL AS question_id
      FROM approvals WHERE thread_id = ${id} AND answered_at IS NOT NULL
        AND status IN ('approved','denied') AND (answered_at,rowid) < (${at},${edge(3)})
      ORDER BY answered_at DESC,rowid DESC LIMIT ${PAGE_ROWS + 1}
    ), recent AS (
      SELECT * FROM incoming UNION ALL SELECT * FROM finals UNION ALL SELECT * FROM outgoing
      UNION ALL SELECT * FROM decisions
      ORDER BY at DESC, source DESC, row DESC LIMIT ${PAGE_ROWS + 1}
    )
    SELECT r.*, t.name, t.project, m.requested_mode, m.request_part, m.mentions, d.input_id,
      CASE WHEN r.source=2 THEN final.turn_id END AS reply_turn_id,
      CASE WHEN r.source=2 THEN substr(final.final_text, 1, ${ITEM_CHARS + 1}) END AS reply_text,
      CASE WHEN final.session_ref IS ${thread.session_ref} THEN final.started_at END AS started_at,
      CASE WHEN final.session_ref IS ${thread.session_ref} THEN final.prompt_id END AS prompt_id,
      CASE WHEN r.source=1 OR final.session_ref IS ${thread.session_ref} THEN final.final_item_id END AS final_item_id,
      CASE WHEN length(q.task)>4096 THEN substr(q.task,1,4096) || '…' ELSE q.task END AS question
    FROM recent r LEFT JOIN threads t ON t.thread_id = r.sender
    LEFT JOIN messages m ON r.source=0 AND m.rowid=r.row
    LEFT JOIN deliveries d ON d.delivery_id=m.delivery_id
    LEFT JOIN requests q ON q.request_id=r.question_id AND q.kind='question' AND q.requester=${id}
    -- Only the single Request's own Inbox item names its implicit Reply. Look up the
    -- verified turn by key even if it lands on the next page. Never parse Message text.
    LEFT JOIN requests reply ON r.source=2 AND substr(r.id,1,6)='reply:'
      AND reply.request_id=substr(r.id,7) AND reply.responder=${id}
      AND reply.kind='create' AND reply.state='replied' AND reply.batch_id IS NULL
    LEFT JOIN turns final ON final.turn_id=CASE WHEN r.source=1 THEN r.id ELSE reply.reply_turn_id END
      AND final.thread_id=${id} AND (r.source=1 OR final.status='completed')
      AND final.unverified_final=0 AND final.final_text IS NOT NULL
    ORDER BY r.at DESC, r.source DESC, r.row DESC
  `;
  const items: ChatEntry[] = [];
  let size = 0;
  for (const result of rows) {
    const item = entry(result);
    size += item.text.length + (item.question?.length ?? 0);
    for (const { target, path } of item.mentions ?? []) {
      size += target.length + (path?.length ?? 0);
    }
    if (items.length >= PAGE_ROWS || size > PAGE_CHARS) break;
    items.push(item);
  }
  const previous = yield* sql`SELECT 1 FROM superseded_sessions WHERE thread_id = ${id} LIMIT 1`;
  const last = rows[items.length - 1];
  return {
    type: "recorded",
    session: sessionKey(thread.harness, thread.session_ref),
    items: items.reverse(),
    previousSession: previous.length !== 0,
    ...(last !== undefined && items.length < rows.length
      ? { before: { at: last.at, source: last.source, row: last.row } }
      : {}),
  } satisfies RecordedEvent;
});

/** Drive each lookup by the bounded set of requested keys, even on a very long
 * Thread. No bodies, transcripts or read side effects. Read receipts only advance. */
export const chatReceipts = (sql: SqlClient.SqlClient) =>
  query(ChatReceipts, ({ threadId, keys }) =>
    Effect.gen(function* () {
      const positions = (kind: "message" | "reply") =>
        JSON.stringify(keys.filter((key) => key.kind === kind).map((key) => key.row));
      const rows = yield* sql<{
        readonly row: number;
        readonly status: string | null;
        readonly possible_repeat: number;
        readonly delivered_at: number | null;
        readonly input_id: string | null;
      }>`
        SELECT m.rowid AS row, m.status, m.possible_repeat, m.delivered_at, d.input_id
        FROM json_each(${positions("message")}) AS k
        CROSS JOIN messages m ON m.rowid = k.value
        LEFT JOIN deliveries d ON d.delivery_id = m.delivery_id
        WHERE m.thread_id = ${threadId}
        UNION ALL
        SELECT h.rowid, NULL, 0, NULL, NULL
        FROM json_each(${positions("reply")}) AS k
        CROSS JOIN human_messages h ON h.rowid = k.value
        WHERE h.sender_thread_id = ${threadId} AND h.read_at IS NOT NULL
      `;
      return rows.map(({ row, status, possible_repeat, delivered_at, input_id }) =>
        status === null
          ? { row, read: true as const }
          : {
              row,
              status,
              repeat: !!possible_repeat,
              deliveredAt: delivered_at,
              ...(input_id === null ? {} : { inputId: input_id }),
            },
      );
    }),
  );
