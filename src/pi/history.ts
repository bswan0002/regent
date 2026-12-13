/** pi 1.10's SessionManager follows parentId from the last entry. The session
 * ref is the file itself. At a TUI birth its header id differs from the file name. */
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Compare real paths when the TUI used a symlink.
import * as NodeFS from "node:fs";
import type { TranscriptSpec } from "../harness/HarnessDefinition.ts";
import type { NativeHistoryItem } from "../harness/history.ts";
import {
  assistantItems,
  compacted,
  contentText,
  idOf,
  promptText,
  record,
  type Row,
} from "../harness/historyPage.ts";
import { jsonlPage } from "../harness/jsonlHistory.ts";

// pi 1.10 agent-session.js expands /skill:name to a user message containing
// the skill's local path and entire file. Keep the invocation and arguments.
const userText = (content: unknown) => {
  const text = promptText(contentText(content));
  if (!text.startsWith("<skill ")) return text;
  const name = idOf(/^<skill name="([^"]+)" location="/.exec(text)?.[1]);
  const close = "\n</skill>";
  const end = text.lastIndexOf(close);
  if (!name || end === -1) return "";
  const args = text.slice(end + close.length).trim();
  return args ? `/skill:${name} ${args}` : `/skill:${name}`;
};

// pi saves no sender. It creates the prompt that opens a turn, waits while Regent's extension
// reports the turn, then saves it. That took under 100 ms on a real install. A prompt added
// during a turn is created after the turn started.
const OPENS_WITHIN = 2000;

const items = (row: Row, id: string): ReadonlyArray<NativeHistoryItem> => {
  const at = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
  if (row.type === "compaction") return [{ id, at, ...compacted }];
  // Regent deliveries in an attached pi are custom_message records, already in Messages.
  if (row.type !== "message") return [];
  const message = record(row.message);
  if (message?.role === "assistant") {
    // pi RPC's message_end combines text blocks and has no session entry ID.
    // Present the same combined text so the live response can be reconciled.
    const blocks = assistantItems({ id, at }, message.content, "toolCall");
    const first = blocks.find((block) => block.kind === "assistant");
    return blocks
      .filter((block) => block.kind !== "assistant" || block === first)
      .map((block) => (block === first ? { ...block, text: contentText(message.content) } : block));
  }
  if (message?.role !== "user") return [];
  const created = message.timestamp;
  return [
    {
      id,
      at,
      kind: "user",
      text: userText(message.content),
      ...(typeof created === "number" && at - created <= OPENS_WITHIN
        ? { openedTurnBetween: [created, at] as const }
        : {}),
    },
  ];
};

export const readHistory = (spec: TranscriptSpec, before?: string) =>
  jsonlPage(spec.sessionRef, before, {
    header: (row) =>
      row.type === "session" &&
      // SessionManager migrates a missing version as v1, before id/parentId existed.
      (row.version === 2 || row.version === 3) &&
      idOf(row.id) !== undefined &&
      typeof row.cwd === "string" &&
      (row.cwd === spec.cwd || NodeFS.realpathSync(row.cwd) === NodeFS.realpathSync(spec.cwd)),
    entry: (row) => {
      const id = idOf(row.id);
      if (row.type === "session" || id === undefined) return undefined;
      return { id, parent: idOf(row.parentId) ?? null, items: items(row, id) };
    },
  });
