/**
 * A keyset window on Regent's existing projections. As in t3code's ProjectionStore
 * (73c1866, getThreadSnapshotWindow), limit each index walk before merging the sources.
 * The row number breaks ties even for a batch committed in the same millisecond.
 */
import { fingerprint } from "../harness/historyPage.ts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { type ThreadRow } from "../threads/row.ts";
import { qualifiedName } from "../threads/vocabulary.ts";
import { isWaitSender } from "../waits/waits.ts";
import type { ChatEntry, Position, RecordedEvent } from "./operations.ts";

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
  readonly project: string | null;
  readonly name: string | null;
  readonly status: string | null;
  readonly unread: number;
  readonly possible_repeat: number;
  readonly current_session: number;
  readonly paired_at: number | null;
  readonly prompt_id: string | null;
}

const entry = (row: RecordRow): ChatEntry => {
  const body = row.body ?? "";
  const text =
    body.length <= ITEM_CHARS
      ? body
      : body.slice(0, ITEM_CHARS).replace(/[\uD800-\uDBFF]$/, "") + "\n[… truncated]";
  const at = row.at;
  if (row.source === 0) {
    const sender = row.sender!;
    const author =
      row.project !== null && row.name !== null
        ? qualifiedName({ project: row.project, name: row.name })
        : isWaitSender(sender)
          ? "regent"
          : sender;
    return {
      id: "message:" + row.id,
      kind: "message",
      at,
      author,
      ...(row.paired_at === null ? {} : { deliveredAt: row.paired_at }),
      text,
      status: row.possible_repeat ? row.status! + " · possible repeat" : row.status!,
    };
  }
  if (row.source === 1) {
    return {
      id: "turn:" + row.id,
      kind: text ? "assistant" : "notice",
      at,
      text,
      ...(row.current_session
        ? { turnId: row.prompt_id ?? row.id, startedAt: row.paired_at! }
        : {}),
      ...(row.status === "completed" ? {} : { status: row.status! }),
    };
  }
  return {
    id: "reply:" + row.id,
    kind: "reply",
    at,
    text,
    ...(row.unread ? { unread: row.id } : {}),
  };
};

export const recordedPage = Effect.fn("Chat.recordedPage")(function* (
  sql: SqlClient.SqlClient,
  thread: ThreadRow,
  before?: Position,
) {
  const id = thread.thread_id;
  const { at, source, row } = before ?? { at: Number.MAX_SAFE_INTEGER, source: 3, row: 0 };
  // An exact timestamp may straddle a page. Each arm walks (time, rowid) backwards.
  const edge = (kind: number) =>
    kind < source ? Number.MAX_SAFE_INTEGER : kind === source ? row : 0;
  const rows = yield* sql<RecordRow>`
    WITH incoming AS (
      SELECT created_at AS at, 0 AS source, m.rowid AS row, message_id AS id,
        substr(m.body, 1, ${ITEM_CHARS + 1}) AS body, sender, status, 0 AS unread,
        possible_repeat, 0 AS current_session, delivered_at AS paired_at, NULL AS prompt_id
      FROM messages m WHERE m.thread_id = ${id} AND (created_at, m.rowid) < (${at}, ${edge(0)})
      ORDER BY created_at DESC, m.rowid DESC LIMIT ${PAGE_ROWS + 1}
    ), finals AS (
      SELECT ended_at AS at, 1 AS source, rowid AS row, turn_id AS id,
        CASE WHEN unverified_final = 0 THEN substr(final_text, 1, ${ITEM_CHARS + 1}) END AS body,
        NULL AS sender, status,
        0 AS unread, 0 AS possible_repeat, session_ref IS ${thread.session_ref} AS current_session,
        started_at AS paired_at, prompt_id
      FROM turns WHERE thread_id = ${id} AND ended_at IS NOT NULL
        AND (ended_at, rowid) < (${at}, ${edge(1)})
        AND ((unverified_final = 0 AND length(final_text) > 0) OR status <> 'completed')
      ORDER BY ended_at DESC, rowid DESC LIMIT ${PAGE_ROWS + 1}
    ), outgoing AS (
      SELECT created_at AS at, 2 AS source, rowid AS row, message_id AS id,
        substr(body, 1, ${ITEM_CHARS + 1}) AS body, NULL AS sender, NULL AS status,
        read_at IS NULL AS unread, 0 AS possible_repeat, 0 AS current_session, NULL AS paired_at, NULL AS prompt_id
      FROM human_messages WHERE sender_thread_id = ${id} AND (created_at, rowid) < (${at}, ${edge(2)})
      ORDER BY created_at DESC, rowid DESC LIMIT ${PAGE_ROWS + 1}
    ), recent AS (
      SELECT * FROM incoming UNION ALL SELECT * FROM finals UNION ALL SELECT * FROM outgoing
      ORDER BY at DESC, source DESC, row DESC LIMIT ${PAGE_ROWS + 1}
    )
    SELECT r.*, t.name, t.project FROM recent r LEFT JOIN threads t ON t.thread_id = r.sender
    ORDER BY r.at DESC, r.source DESC, r.row DESC
  `;
  const items: ChatEntry[] = [];
  let size = 0;
  for (const result of rows) {
    const item = entry(result);
    size += item.text.length;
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
