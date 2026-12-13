/** OpenCode v2.4.6 packages/core/src/session/{sql,projector}.ts. An assistant
 * has either inline content or ordered session_part rows. Both occur in one DB. */
// @effect-diagnostics nodeBuiltinImport:off -- Resolve the same data directory as opencode debug paths.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { TranscriptSpec } from "../harness/HarnessDefinition.ts";
import type { NativeHistoryItem, NativeHistoryPage } from "../harness/history.ts";
import { assistantItems, compacted, idOf, promptText, record } from "../harness/historyPage.ts";
import { readDatabase, sqlitePage } from "../harness/sqliteHistory.ts";

const MESSAGES = `
  SELECT seq AS position, time_created AS at, id, type,
    CASE WHEN type NOT IN ('user', 'assistant', 'compaction') THEN '{}'
         WHEN octet_length(data) <= 262144 THEN data END AS body
  FROM session_message INDEXED BY session_message_session_seq_idx
  WHERE session_id = ? AND seq < ?
  ORDER BY seq DESC LIMIT ?`;

const PARTS = `
  SELECT type, CASE WHEN type NOT IN ('text', 'tool') THEN '{}'
              WHEN octet_length(data) <= 262144 THEN data END AS body
  FROM session_part INDEXED BY session_part_session_message_idx
  WHERE session_id = ? AND message_id = ?
  ORDER BY ordinal`;

export const readHistory = (spec: TranscriptSpec, before?: string): NativeHistoryPage => {
  const { env, cwd, sessionRef } = spec;
  const root = env.XDG_DATA_HOME || NodePath.join(env.HOME || NodeOS.homedir(), ".local/share");
  if (env.OPENCODE_DB === ":memory:") throw new Error("No persistent session");
  const path = NodePath.resolve(cwd, root, "opencode", env.OPENCODE_DB || "opencode.db");
  return readDatabase(path, (db, source) => {
    // A staged undo keeps the discarded tail until the next prompt commits it.
    const session = db
      .prepare("SELECT revert IS NOT NULL AS undo FROM session_v2 WHERE id = ?")
      .get(sessionRef);
    if (!session || session.undo) throw new Error("No stable session");
    const parts = db.prepare(PARTS);
    const page = sqlitePage(db, source, sessionRef, before, MESSAGES, (row, decode) => {
      const data = decode(row.body);
      const id = idOf(row.id);
      const at = row.at;
      if (!data || !id || typeof at !== "number") return [];
      if (row.type === "compaction" && data.status === "completed")
        return [{ id, at, ...compacted }];
      if (
        row.type === "user" &&
        typeof data.text === "string" &&
        record(data.metadata)?.regent === undefined
      ) {
        return [{ id, at, kind: "user", text: promptText(data.text) }];
      }
      if (row.type !== "assistant") return [];

      const content: Array<unknown> = Array.isArray(data.content) ? data.content : [];
      if (content.length === 0) {
        for (const part of parts.iterate(sessionRef, id)) {
          const block = decode(part.body);
          if (block === false) break;
          // Keep the ordinal, even when a single oversized text block was unavailable.
          content.push(block ?? { type: part.type === "text" ? "text" : "omitted", text: "" });
        }
      }
      // session.text.* ordinals count text fragments separately from reasoning and tools.
      const items = assistantItems({ id, at }, content, "tool");
      // A very large message can retain only its tail. Count even omitted text
      // parts so saved fragments still line up with their live counterparts.
      const texts = content.reduce<number>((n, value) => {
        const block = record(value);
        return block?.type === "text" && typeof block.text === "string" ? n + 1 : n;
      }, 0);
      let ordinal = texts - items.filter((item) => item.kind === "assistant").length;
      return items.map((item): NativeHistoryItem =>
        item.kind === "assistant"
          ? { ...item, id: `${id}:${ordinal++}` }
          : { ...item, id: `tool:${item.id}` },
      );
    });
    return page ?? { items: [] };
  });
};
