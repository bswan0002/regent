/**
 * Headless pi's evidence for settling a sent delivery (ADR-0017), from its session file. pi gives
 * a prompt no id on disk, so its text is the match: pi writes a prompt's user `message` row when a
 * turn takes it, and a dead pi loses the prompts still in its memory.
 * - read: a user row after the send with the delivery's exact text;
 * - unread: no user row after the send, apart from ones other deliveries read;
 * - unknown: a user row after the send that is no delivery's, such as one pi rewrote;
 * - lost: the session file is gone.
 */
// @effect-diagnostics nodeBuiltinImport:off -- A synchronous read of a session file, once per settle.
import * as NodeFS from "node:fs";
import type { DeliveryVerdict, SentDelivery } from "../harness/HarnessDefinition.ts";

interface Prompt {
  readonly at: number;
  readonly text: string;
}

const textOf = (content: unknown): string | undefined => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  return content
    .flatMap((part: unknown) => {
      const { type, text } = (part ?? {}) as { readonly type?: unknown; readonly text?: unknown };
      return type === "text" && typeof text === "string" ? [text] : [];
    })
    .join("");
};

/** The session's user prompts, or why it has none to read. */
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
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      // A line still being written when the process died.
      continue;
    }
    const message = entry["message"] as
      | { readonly role?: unknown; readonly content?: unknown }
      | undefined;
    if (entry["type"] !== "message" || message?.role !== "user") continue;
    const at = typeof entry["timestamp"] === "string" ? Date.parse(entry["timestamp"]) : NaN;
    // A user row whose time or text can't be read could be any prompt.
    const text = textOf(message.content);
    prompts.push({ at: Number.isNaN(at) ? Infinity : at, text: text ?? "" });
  }
  return prompts;
};

/**
 * The verdicts, or undefined when the file can't be read now, for the settle to try again. Rows
 * match deliveries one to one, in send order, so one row never reads two deliveries alike.
 */
export const piEvidence = (
  sessionFile: string,
  deliveries: ReadonlyArray<SentDelivery>,
): Readonly<Record<string, DeliveryVerdict>> | undefined => {
  const prompts = promptsOf(sessionFile);
  if (prompts === "unreadable") return undefined;
  if (prompts === "lost") {
    return Object.fromEntries(deliveries.map((delivery) => [delivery.deliveryId, "lost"]));
  }
  const matched = new Set<Prompt>();
  const read = new Set<string>();
  for (const delivery of [...deliveries].sort((a, b) => a.sentAt - b.sentAt)) {
    const row = prompts.find(
      (prompt) =>
        !matched.has(prompt) && prompt.at >= delivery.sentAt && prompt.text === delivery.text,
    );
    if (row === undefined) continue;
    matched.add(row);
    read.add(delivery.deliveryId);
  }
  const verdictOf = (delivery: SentDelivery): DeliveryVerdict => {
    if (read.has(delivery.deliveryId)) return "read";
    const unaccounted = prompts.some(
      (prompt) => prompt.at >= delivery.sentAt && !matched.has(prompt),
    );
    return unaccounted ? "unknown" : "unread";
  };
  return Object.fromEntries(
    deliveries.map((delivery) => [delivery.deliveryId, verdictOf(delivery)]),
  );
};
