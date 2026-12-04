/**
 * Attached Claude's evidence for settling what its TUI was handed (#414, ADR-0017). Claude Code
 * writes a channel Message as a `user` row, or, absorbed mid-turn, a `queued_command` attachment;
 * one still queued at exit leaves only a `queue-operation` row. Read: such a row after the send
 * holds the stored text, or its channel wrapper names the delivery. Unread: none does. A TUI still
 * running (`live`, #560) has a queued one in hand, so its `queue-operation` enqueue row counts.
 */
// @effect-diagnostics nodeBuiltinImport:off -- A synchronous read of a transcript, once per settle.
import * as NodeFS from "node:fs";
import type { DeliveryVerdict, SentDelivery } from "../harness/HarnessDefinition.ts";
import { channelDeliveryId } from "./channelWrapper.ts";
import { queuedCommandPrompt } from "./transcript.ts";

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

/**
 * The text of a row that put a prompt in front of the model, if `row` is one, or with `live`, of
 * one that queued a prompt for it.
 */
const promptText = (row: Record<string, unknown>, live: boolean): string | undefined => {
  if (row["type"] === "user") return contentText(record(row["message"])?.["content"]);
  if (live && row["type"] === "queue-operation" && row["operation"] === "enqueue") {
    const content = row["content"];
    return typeof content === "string" ? content : undefined;
  }
  return queuedCommandPrompt(row);
};

/** The transcript's prompts, or why it has none to read. */
const promptsOf = (path: string, live: boolean): ReadonlyArray<Prompt> | "lost" | "unreadable" => {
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
    const text = row === undefined ? undefined : promptText(row, live);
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
  options: { readonly live?: boolean } = {},
): Readonly<Record<string, DeliveryVerdict>> | undefined => {
  const prompts = promptsOf(transcript, options.live === true);
  if (prompts === "unreadable") return undefined;
  const verdictOf = (delivery: SentDelivery): DeliveryVerdict => {
    if (prompts === "lost") return "lost";
    const text = delivery.text.trim();
    return prompts.some(
      (prompt) =>
        prompt.at >= delivery.sentAt &&
        (prompt.text.includes(text) || channelDeliveryId(prompt.text) === delivery.deliveryId),
    )
      ? "read"
      : "unread";
  };
  return Object.fromEntries(
    deliveries.map((delivery) => [delivery.deliveryId, verdictOf(delivery)]),
  );
};
