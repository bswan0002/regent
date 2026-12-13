/** Codex rust-v0.177.3 thread-store/src/local/thread_history.rs writes the
 * app-server item projection. Older threads have only an indexed JSONL rollout.
 * Never read raw response_item records, which include private model context. */
// @effect-diagnostics nodeBuiltinImport:off -- Locate the launch's SQLite directory and the one indexed rollout.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { TranscriptSpec } from "../harness/HarnessDefinition.ts";
import type { NativeHistoryItem, NativeHistoryPage } from "../harness/history.ts";
import {
  compacted,
  contentText,
  correlationId,
  fingerprint,
  idOf,
  promptText,
  record,
  type Row,
  SCAN_BYTES,
  SCAN_ROWS,
  tool,
} from "../harness/historyPage.ts";
import { jsonlPage, type JsonlWindow } from "../harness/jsonlHistory.ts";
import { readDatabase, sqlitePage } from "../harness/sqliteHistory.ts";

import { hiddenAgentMessage } from "./agentMessage.ts";

const ITEMS = `
  SELECT rollout_ordinal AS position, created_at_ms AS at, turn_id, item_id,
    CASE WHEN octet_length(item_json) <= 262144 THEN item_json END AS body
  FROM thread_items INDEXED BY idx_thread_items_page
  WHERE thread_id = ? AND rollout_ordinal < ?
  ORDER BY rollout_ordinal DESC LIMIT ?`;

const unavailable = { kind: "notice", text: "Assistant message unavailable" } as const;

// Use the same bounded identity as live activity, even for an opaque provider id.
const itemId = (row: Row, id: unknown) =>
  row.type === "agent_message" || row.type === "agentMessage" || row.type === "AgentMessage"
    ? correlationId(id)
    : idOf(id);

const items = (
  row: Row,
  id: string,
  at: number,
  turnId: string | undefined,
): ReadonlyArray<NativeHistoryItem> => {
  const base = { id, at, ...(turnId === undefined ? {} : { turnId }) };
  const text = () => (typeof row.message === "string" ? row.message : contentText(row.content));
  const call = (name: unknown) => [{ ...base, ...tool(name, id) }];
  switch (row.type) {
    case "user_message":
    case "UserMessage":
    case "userMessage": {
      const client = row.clientId ?? row.client_id;
      if (typeof client === "string" && client.startsWith("regent:")) return [];
      // As in CodexDriver: the TUI gives a person's input its client id, Codex's own has none.
      const author = typeof client === "string" ? ({ author: "human" } as const) : {};
      return [{ ...base, ...author, kind: "user", text: promptText(text()) }];
    }
    case "agent_message":
    case "AgentMessage":
    case "agentMessage": {
      if (hiddenAgentMessage(row)) {
        return [{ ...base, ...unavailable }];
      }
      return [
        { ...base, kind: "assistant", text: typeof row.text === "string" ? row.text : text() },
      ];
    }
    case "context_compacted":
    case "ContextCompaction":
    case "contextCompaction":
      return [{ ...base, ...compacted }];
    case "CommandExecution":
    case "commandExecution":
      return call("command");
    case "FileChange":
    case "fileChange":
      return call("fileChange");
    case "WebSearch":
    case "webSearch":
      return call("webSearch");
    case "McpToolCall":
    case "mcpToolCall":
      return call(`${idOf(row.server) ?? "mcp"}.${idOf(row.tool) ?? "tool"}`);
    case "DynamicToolCall":
    case "dynamicToolCall":
      return call(row.tool);
    default:
      return [];
  }
};

// Codex rollout/src/policy.rs normally writes just one representation. In a mixed
// rollout the completion supplies the turn id, but either copy can forbid display.
const resolve = (newer: NativeHistoryItem, older: NativeHistoryItem): NativeHistoryItem => {
  const item = newer.turnId ? newer : older;
  return newer.kind === "notice" || older.kind === "notice" ? { ...item, ...unavailable } : item;
};

const isAnswer = (item: NativeHistoryItem) =>
  item.kind === "assistant" || (item.kind === "notice" && item.text === unavailable.text);

const rolloutPage = ({ page, rows, until, before }: JsonlWindow) => {
  const entries = new Map<string, { item: NativeHistoryItem; first: number; last: number }>();
  let oldestSpeaker = -1;
  for (const [i, { item }] of rows.entries()) {
    const newer = entries.get(item.id);
    if (newer) {
      newer.item = resolve(newer.item, item);
      newer.last = i;
    } else entries.set(item.id, { item, first: i, last: i });
    if (isAnswer(item) || item.kind === "user") oldestSpeaker = i;
  }

  // When a raw scan fills, keep its older half as lookahead for interleaved
  // representations. A lone answer at the edge needs another scan even if
  // the rest of this one held only tool results or invisible records.
  let pending = rows.length;
  if (before !== undefined) {
    for (const { item, first, last } of entries.values()) {
      if (first !== last || item.unkeyed || !isAnswer(item)) continue;
      const { scanned, end } = rows[first]!;
      if (first === oldestSpeaker || scanned >= SCAN_ROWS / 2 || until - end >= SCAN_BYTES / 2) {
        pending = first;
        break;
      }
    }
  }

  // Never split a known pair while moving the cursor past an intervening item.
  if (pending < rows.length) {
    for (let i = pending - 1; i >= 0; i--) {
      if (entries.get(rows[i]!.item.id)!.last >= pending) pending = i;
    }
    const { end } = rows[pending]!;
    if (end < until) before = end;
    else {
      // A fresh scan cannot verify this edge. Don't expose it or loop.
      for (const entry of entries.values()) {
        if (entry.first === entry.last && entry.item.kind === "assistant" && !entry.item.unkeyed)
          entry.item = { ...entry.item, ...unavailable };
      }
      before = undefined;
      page.warn("Older history unavailable before a large transcript entry");
    }
  }

  // A page may be much smaller than the scan. Seek to the same snapshot end
  // and first omitted item so an older page also sees every display decision.
  let target = page.parent;
  for (const { item, first } of entries.values()) {
    if (before !== undefined && first === pending) break;
    if (target && fingerprint(item.id) !== target) continue;
    target = undefined;
    if (!page.take([item])) return page.done(until, fingerprint(item.id));
  }
  if (target) throw new Error("Stale rollout cursor");
  return page.done(before);
};

const rollout = (root: string, path: string, session: string, before?: string) => {
  const relative = NodePath.relative(NodeFS.realpathSync(root), NodeFS.realpathSync(path));
  if (!/^(?:sessions|archived_sessions)\//.test(relative))
    throw new Error("Unexpected rollout directory");

  return jsonlPage(path, before, {
    header: (row) => row.type === "session_meta" && record(row.payload)?.id === session,
    entry: (row, offset) => {
      if (row.type !== "event_msg") return undefined;
      const event = record(row.payload);
      if (!event || (event.thread_id !== undefined && event.thread_id !== session))
        return undefined;
      const item = event.type === "item_completed" ? record(event.item) : event;
      if (!item) return undefined;
      const at = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
      // Legacy agent_message carries its link to the app-server item on
      // the display decision. A restriction must also withdraw live text.
      const key =
        (item.type === "agent_message"
          ? correlationId(record(item.moderation)?.item_id)
          : undefined) ?? itemId(item, item.id);
      const id = key ?? `event:${offset}`;
      if (event.type === "thread_rolled_back") {
        return {
          id,
          parent: null,
          items: [{ id, at, kind: "notice", text: "History before rollback unavailable" }],
        };
      }
      const projected = items(item, id, at, idOf(event.turn_id));
      return {
        id,
        items: key ? projected : projected.map((part) => ({ ...part, unkeyed: true })),
      };
    },
    window: rolloutPage,
  });
};

export const readHistory = async (
  spec: TranscriptSpec,
  before?: string,
): Promise<NativeHistoryPage> => {
  const { cwd, env, sessionRef } = spec;
  const root = NodePath.resolve(
    cwd,
    env.CODEX_HOME || NodePath.join(env.HOME || NodeOS.homedir(), ".codex"),
  );
  const sql = NodePath.resolve(cwd, env.CODEX_SQLITE_HOME || root);
  const file = readDatabase(
    NodePath.join(sql, "state_5.sqlite"),
    (db) =>
      db.prepare("SELECT rollout_path FROM threads WHERE id = ?").get(sessionRef)?.rollout_path,
  );
  if (typeof file !== "string" || !NodePath.isAbsolute(file)) throw new Error("No rollout");

  // rollout/src/rollout_file_name.rs: reverting a thread preserves its old projection.
  // The active file ends in <thread>_<rollout>.jsonl and only the latter ID is current.
  const name = NodePath.basename(file).replace(/\.jsonl(?:\.zst)?$/, "");
  const [thread, replacement] = name.split("_");
  if (
    !thread?.endsWith(`-${sessionRef}`) ||
    (replacement !== undefined && !/^[a-f0-9-]{36}$/i.test(replacement))
  )
    throw new Error("Unexpected rollout name");
  const rolloutId = replacement ?? sessionRef;
  const path = NodePath.join(sql, "thread_history_1.sqlite");
  let history: NativeHistoryPage | undefined;
  if (NodeFS.existsSync(path)) {
    history = readDatabase(path, (db, source) => {
      // A legacy session has no projected items. Its cursor belongs to the file.
      if (
        !db
          .prepare(
            "SELECT 1 FROM thread_items INDEXED BY idx_thread_items_page WHERE thread_id = ? LIMIT 1",
          )
          .get(rolloutId)
      )
        return undefined;
      return sqlitePage(db, source, rolloutId, before, ITEMS, (row, decode) => {
        const item = decode(row.body);
        const id = item && itemId(item, row.item_id);
        return item && id && typeof row.at === "number"
          ? items(item, id, row.at, idOf(row.turn_id))
          : [];
      });
    });
  }
  history ??= await rollout(root, file, sessionRef, before);
  return replacement && !history.before && !history.warning
    ? { ...history, warning: "History before revert unavailable" }
    : history;
};
