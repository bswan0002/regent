/** A process's current turn. No event log, tool input, result, thinking or disk writes. */
import { correlationId } from "../harness/historyPage.ts";
import type { DriverEvent } from "../headless/Driver.ts";
import type { ChatEntry, LiveEvent } from "./operations.ts";
import { sessionKey } from "./recorded.ts";

const MAX_ITEMS = 64;
const MAX_TEXT = 32_768;

/**
 * A subscriber can arrive between any two tokens. Publish the latest bounded projection,
 * so merging notifications or skipping over a slow socket cannot lose a delta.
 */
export const turnActivity = (harness: string, ref: string, generation: string, shared = false) => {
  let session = sessionKey(harness, ref);
  let turn = 0;
  let counter = 0;
  let clipped = false;
  let rows: ChatEntry[] = [];
  // Claude completion can replace a provisional id with a different transcript id.
  // Reject late deltas for both complete and retracted rows.
  const textIds = new Map<string, string>();
  const id = () => `live:${generation}:${turn}:${counter++}`;
  const update = (event: DriverEvent, at: number): boolean => {
    switch (event.type) {
      case "turn-started":
      case "session-changed":
        if (event.type === "session-changed") session = sessionKey(harness, event.sessionRef);
        turn++;
        rows = [];
        textIds.clear();
        clipped = false;
        return true;
      case "turn-ended":
        // A shared client may later undo a completed turn without a Driver
        // event. Replaying the warm process must respect that native edit.
        rows = rows.map((row) => ({
          ...row,
          ...(row.status === "running" || row.status === "streaming"
            ? { status: "incomplete" }
            : {}),
          ...(shared && row.kind === "assistant" && row.nativeId ? { requiresNative: true } : {}),
        }));
        return true;
      case "activity":
      case "text-delta": {
        const part =
          event.type === "activity" ? event.activity : { ...event, kind: "delta" as const };
        if (part.kind === "tool-started" || part.kind === "tool-ended") {
          const toolId = correlationId(part.toolId);
          const index = rows.findLastIndex(
            (row) =>
              row.kind === "tool" &&
              (toolId === undefined
                ? row.text === part.tool && row.status === "running"
                : row.toolId === toolId),
          );
          const previous = index < 0 ? undefined : rows[index];
          const status =
            part.kind === "tool-started" ? "running" : part.isError ? "failed" : "done";
          if (previous !== undefined && (part.kind === "tool-ended" || toolId !== undefined)) {
            rows[index] = { ...previous, status };
          } else {
            rows.push({
              id: id(),
              kind: "tool",
              text: part.tool.slice(0, 128),
              at,
              status,
              ...(toolId === undefined ? {} : { toolId }),
            });
          }
          break;
        }
        const nativeId = correlationId(part.nativeId);
        const textId = correlationId(part.textId) ?? nativeId;
        const index = rows.findLastIndex((row) =>
          textId === undefined ? row.status === "streaming" : textIds.get(row.id) === textId,
        );
        const previous = index < 0 ? undefined : rows[index];
        if (previous?.kind === "notice") return false;
        if (previous !== undefined && part.kind === "delta" && previous.status !== "streaming")
          return false;
        const hidden = part.kind === "text" && part.hidden;
        const text = hidden
          ? "Assistant message unavailable"
          : part.kind === "text"
            ? part.text
            : (previous?.text ?? "") + part.text;
        const item: ChatEntry = {
          id: previous?.id ?? id(),
          at: previous?.at ?? at,
          kind: hidden ? "notice" : "assistant",
          text,
          ...(nativeId === undefined ? {} : { nativeId }),
          ...(part.kind === "delta" ? { status: "streaming" } : { completedAt: at }),
        };
        if (textId !== undefined) textIds.set(item.id, textId);
        if (index < 0) rows.push(item);
        else rows[index] = item;
        break;
      }
      default:
        return false;
    }
    let total = 0;
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i]!;
      const left = MAX_TEXT - total;
      if (rows.length - i > MAX_ITEMS || left <= 0) {
        for (const row of rows.slice(0, i + 1)) textIds.delete(row.id);
        rows = rows.slice(i + 1);
        clipped = true;
        break;
      }
      if (row.text.length > left) {
        // Follow the tail while streaming. A complete block keeps its beginning,
        // like both the Regent final and the native page, so they can still be paired.
        const text =
          row.status === "streaming"
            ? row.text.slice(-left).replace(/^[\uDC00-\uDFFF]/, "")
            : row.text.slice(0, left).replace(/[\uD800-\uDBFF]$/, "");
        rows[i] = { ...row, text, clipped: true };
        clipped = true;
      }
      total += row.text.length;
    }
    return true;
  };
  const snapshot = (): LiveEvent => ({
    type: "live",
    session,
    items: rows.slice(),
    clipped,
    driven: true,
  });
  return { update, snapshot };
};
