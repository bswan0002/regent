/**
 * Attached Claude's evidence for settling a delivery its TUI was handed (#414, ADR-0017), from
 * the session's transcript. The channel push carries no id Claude records as its own, so the
 * delivery's stored text is the match. Claude Code writes a channel Message that starts a turn
 * as a `user` row wrapping the text, and one it absorbs mid-turn as a `queued_command`
 * attachment whose `prompt` wraps it. One still queued when the TUI exits leaves at most a
 * `queue-operation` row, which is not a read.
 * - read: such a row after the send holds the delivery's exact text;
 * - unread: none does. Rows Ben typed are expected and say nothing of it;
 * - lost: the transcript is gone.
 */
// @effect-diagnostics nodeBuiltinImport:off -- A synchronous read of a transcript, once per settle.
import * as NodeFS from "node:fs";
import type { DeliveryVerdict, SentDelivery } from "../harness/HarnessDefinition.ts";

interface Prompt {
  readonly at: number;
  readonly text: string;
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const contentText = (content: unknown): string | undefined => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  return content
    .flatMap((part: unknown) => {
      const text = record(part)?.["text"];
      return record(part)?.["type"] === "text" && typeof text === "string" ? [text] : [];
    })
    .join("\n");
};

/** The text of a row that put a prompt in front of the model, if `row` is one. */
const promptText = (row: Record<string, unknown>): string | undefined => {
  if (row["type"] === "user") return contentText(record(row["message"])?.["content"]);
  const attachment = record(row["attachment"]);
  if (row["type"] === "attachment" && attachment?.["type"] === "queued_command") {
    const prompt = attachment["prompt"];
    return typeof prompt === "string" ? prompt : undefined;
  }
  return undefined;
};

/** The transcript's prompts, or why it has none to read. */
const promptsOf = (path: string): ReadonlyArray<Prompt> | "lost" | "unreadable" => {
  let contents: string;
  try {
    contents = NodeFS.readFileSync(path, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "lost" : "unreadable";
  }
  const prompts: Array<Prompt> = [];
  for (const line of contents.split("\n")) {
    if (line.trim() === "") continue;
    let row: Record<string, unknown> | undefined;
    try {
      row = record(JSON.parse(line));
    } catch {
      // A line still being written when the TUI exited.
      continue;
    }
    const text = row === undefined ? undefined : promptText(row);
    if (row === undefined || text === undefined) continue;
    const at = typeof row["timestamp"] === "string" ? Date.parse(row["timestamp"]) : NaN;
    prompts.push({ at: Number.isNaN(at) ? Infinity : at, text });
  }
  return prompts;
};

/** The verdicts, or undefined when the transcript can't be read now, for the settle to retry. */
export const claudeAttachedEvidence = (
  transcript: string,
  deliveries: ReadonlyArray<SentDelivery>,
): Readonly<Record<string, DeliveryVerdict>> | undefined => {
  const prompts = promptsOf(transcript);
  if (prompts === "unreadable") return undefined;
  const verdictOf = (delivery: SentDelivery): DeliveryVerdict => {
    if (prompts === "lost") return "lost";
    const text = delivery.text.trim();
    return prompts.some((prompt) => prompt.at >= delivery.sentAt && prompt.text.includes(text))
      ? "read"
      : "unread";
  };
  return Object.fromEntries(
    deliveries.map((delivery) => [delivery.deliveryId, verdictOf(delivery)]),
  );
};
