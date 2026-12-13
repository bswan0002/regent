/** Walk parentUuid as the Claude Agent SDK's getSessionMessages does, but from
 * a bounded tail instead of loading the whole file. Never follow a subagent. */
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
import { type claudeTranscriptPath, isClaudePrompt } from "./transcript.ts";

const delivered = (id: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-/i.test(id);

// Preserve each visible block's original index for pairing with Driver activity.
const visibleBlocks = (content: unknown, hidden: unknown) => {
  if (!Array.isArray(content) || !Array.isArray(hidden)) return content;
  const ids = new Set<unknown>(hidden);
  return content.map((part: unknown) => {
    const block = record(part);
    return block?.type === "tool_use" && ids.has(block.id) ? null : part;
  });
};

// A channel push and an SDK prompt (Regent supplies a UUIDv5) already have a
// Message. A steer can arrive as an attachment bearing the original source_uuid.
const humanPrompt = (row: Row, id: string, message: Row | undefined) => {
  if (delivered(id) || row.promptSource === "sdk") return undefined;
  const queued = row.type === "attachment" ? record(row.attachment) : undefined;
  if (queued?.type === "queued_command") {
    const source = idOf(queued.source_uuid) ?? id;
    if (
      queued.isMeta ||
      queued.forwardedIntent != null ||
      record(queued.origin)?.kind !== "human" ||
      delivered(source)
    )
      return undefined;
    return { id: source, text: contentText(queued.prompt), author: "human" as const };
  }
  const byHuman = record(row.origin)?.kind === "human";
  if (
    !isClaudePrompt(row) ||
    message?.role !== "user" ||
    (row.origin != null && !byHuman) ||
    (row.turnOrigin !== undefined && row.turnOrigin !== "human")
  )
    return undefined;
  // A person's turn also holds Claude Code's own rows, such as a shell command's output, with
  // neither an origin nor a source.
  const typed = byHuman || (row.turnOrigin === "human" && row.promptSource === "typed");
  return {
    id,
    text: contentText(message.content),
    ...(typed ? { author: "human" as const } : {}),
  };
};

const items = (row: Row, id: string): ReadonlyArray<NativeHistoryItem> => {
  const at = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
  const turnId = idOf(row.promptId);
  const base = { id, at, ...(turnId === undefined ? {} : { turnId }) };
  if (row.type === "system" && row.subtype === "compact_boundary")
    return [{ ...base, ...compacted }];
  if (row.isMeta || row.isCompactSummary || row.isVisibleInTranscriptOnly) return [];
  const message = record(row.message);
  if (row.type === "assistant" && message?.role === "assistant") {
    const content = visibleBlocks(message.content, row.hostHiddenToolUseIds);
    if (
      row.closesQuietTurn === true &&
      Array.isArray(content) &&
      content.length === 1 &&
      contentText(content) === "No response requested."
    )
      return [];
    return assistantItems(base, content, "tool_use");
  }
  const prompt = humanPrompt(row, id, message);
  if (!prompt) return [];
  const { text, ...sent } = prompt;
  if (/^<(?:agent-message|task-notification|system-reminder|local-command-)/.test(text.trimStart()))
    return [];
  if (text.startsWith("[Request interrupted by user"))
    return [{ ...base, kind: "notice", text: "Interrupted" }];
  return [{ ...base, ...sent, kind: "user", text: promptText(text) }];
};

export const readHistory = async (
  spec: TranscriptSpec,
  before: string | undefined,
  transcriptPath: typeof claudeTranscriptPath,
) => {
  if (!idOf(spec.sessionRef)) throw new Error("Invalid session");
  const page = await jsonlPage(transcriptPath(spec.env, spec.cwd, spec.sessionRef), before, {
    entry: (row) => {
      const id = idOf(row.uuid);
      if (!id) return undefined;
      // Metadata rows (last-prompt, file snapshots) do not select a conversation branch.
      if (!("parentUuid" in row) && row.type !== "user" && row.type !== "assistant")
        return undefined;
      if (row.sessionId !== spec.sessionRef) throw new Error("Wrong session");
      const parent = idOf(row.parentUuid) ?? idOf(row.logicalParentUuid);
      // The SDK's getSessionMessages excludes these rows from the main leaves.
      // A later turn can still point through one of them to its previous turn.
      if (
        row.isSidechain ||
        row.teamName ||
        row.parent_tool_use_id != null ||
        row.type === "progress" ||
        (row.type === "attachment" && record(row.attachment)?.type === "fork_briefing")
      ) {
        return { id, parent: parent ?? null, ancestorOnly: true, items: [] };
      }
      if (!parent && row.type !== "user" && row.type !== "assistant") return undefined;
      return { id, parent: parent ?? null, items: items(row, id) };
    },
  });
  // A queued copy and its original share one key across pages. Keep the
  // original when both are on this page, as the SDK does for source_uuid. Either can name the human.
  const typed = new Set(page.items.filter((item) => item.author).map((item) => item.id));
  const seen = new Set<string>();
  const unique = page.items.filter((item) => {
    if (item.kind !== "user") return true;
    if (seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
  return {
    ...page,
    items: unique.map((item) =>
      item.kind === "user" && typed.has(item.id) ? { ...item, author: "human" as const } : item,
    ),
  };
};
