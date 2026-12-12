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
import { type claudeTranscriptPath, isClaudePrompt, queuedCommandPrompt } from "./transcript.ts";

const delivered = (id: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-/i.test(id);

const items = (row: Row, id: string): ReadonlyArray<NativeHistoryItem> => {
  const at = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
  const turnId = idOf(row.promptId);
  const base = { id, at, ...(turnId === undefined ? {} : { turnId }) };
  if (row.type === "system" && row.subtype === "compact_boundary")
    return [{ ...base, ...compacted }];
  if (row.isMeta === true || row.isCompactSummary === true) return [];
  const message = record(row.message);
  if (row.type === "assistant" && message?.role === "assistant") {
    return assistantItems(base, message.content, "tool_use");
  }
  // A channel push and an SDK prompt (Regent supplies a UUIDv5) already have a Message.
  const queued = queuedCommandPrompt(row);
  if (queued !== undefined) {
    const origin = record(record(row.attachment)?.origin);
    if (origin?.kind !== "human") return [];
    return [{ ...base, kind: "user", text: promptText(queued) }];
  }
  if (
    !isClaudePrompt(row) ||
    message?.role !== "user" ||
    delivered(id) ||
    row.promptSource === "sdk" ||
    (row.turnOrigin !== undefined && row.turnOrigin !== "human")
  )
    return [];
  const text = contentText(message.content);
  if (/^<(?:agent-message|task-notification|system-reminder|local-command-)/.test(text.trimStart()))
    return [];
  if (text.startsWith("[Request interrupted by user"))
    return [{ ...base, kind: "notice", text: "Interrupted" }];
  return [{ ...base, kind: "user", text: promptText(text) }];
};

export const readHistory = (
  spec: TranscriptSpec,
  before: string | undefined,
  transcriptPath: typeof claudeTranscriptPath,
) => {
  if (!idOf(spec.sessionRef)) throw new Error("Invalid session");
  // HOME can differ between the Daemon and a role's launch.
  const env =
    spec.env.HOME && !spec.env.CLAUDE_CONFIG_DIR
      ? { ...spec.env, CLAUDE_CONFIG_DIR: `${spec.env.HOME}/.claude` }
      : spec.env;
  return jsonlPage(transcriptPath(env, spec.cwd, spec.sessionRef), before, {
    entry: (row) => {
      const id = idOf(row.uuid);
      if (!id || row.isSidechain === true || row.parent_tool_use_id != null) return undefined;
      // Metadata rows (last-prompt, file snapshots) do not select a conversation branch.
      if (!("parentUuid" in row) && row.type !== "user" && row.type !== "assistant")
        return undefined;
      if (row.sessionId !== spec.sessionRef) throw new Error("Wrong session");
      const parent = idOf(row.parentUuid) ?? idOf(row.logicalParentUuid);
      return {
        id,
        ...(parent !== undefined ? { parent } : row.parentUuid === null ? { parent: null } : {}),
        items: items(row, id),
      };
    },
  });
};
