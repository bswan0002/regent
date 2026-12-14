/**
 * pi's evidence for settling a sent delivery (ADR-0017), from its session file.
 *
 * Headless, pi writes a prompt's user `message` row when a turn takes it, and a dead pi loses the
 * prompts still in its memory. The row names no delivery, so the match is the id the Driver
 * recorded from pi's echo, or else the text, with a skill pi expanded read by `./skill.ts` (#900).
 * - read: a user row after the send that is the delivery's prompt;
 * - unread: no user row after the send, apart from ones other deliveries read;
 * - unknown: a user row after the send that is no delivery's, such as one an extension rewrote;
 * - lost: the session file is gone.
 *
 * Attached (#414), the extension hands pi each delivery as a `custom_message` naming it in
 * `details.deliveryId`, which pi writes when a turn takes it: read if that row is there, unread
 * if not.
 */
// @effect-diagnostics nodeBuiltinImport:off -- A synchronous read of a session file, once per settle.
import * as NodeFS from "node:fs";
import type {
  DeliveryFinding,
  DeliveryVerdict,
  SentDelivery,
} from "../harness/HarnessDefinition.ts";
import { piInputId, readingOf } from "./skill.ts";

/** The custom message type regent's deliveries carry (`../adapters/pi/extension.ts`). */
export const DELIVERY_MESSAGE_TYPE = "regent";

interface Prompt {
  readonly at: number;
  readonly text: string;
  /** When pi created it, which can be long before a turn took it. */
  readonly created?: number;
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

/** The session file's entries, or why it has none to read. */
const entriesOf = (
  path: string,
): ReadonlyArray<Record<string, unknown>> | "lost" | "unreadable" => {
  let contents: string;
  try {
    contents = NodeFS.readFileSync(path, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "lost" : "unreadable";
  }
  return contents.split("\n").flatMap((line) => {
    if (line.trim() === "") return [];
    try {
      const entry: unknown = JSON.parse(line);
      return typeof entry === "object" && entry !== null ? [entry as Record<string, unknown>] : [];
    } catch {
      // A line still being written when the process died.
      return [];
    }
  });
};

/** The session's user prompts, or why it has none to read. */
const promptsOf = (path: string): ReadonlyArray<Prompt> | "lost" | "unreadable" => {
  const entries = entriesOf(path);
  if (typeof entries === "string") return entries;
  const prompts: Array<Prompt> = [];
  for (const entry of entries) {
    const message = entry["message"] as
      | { readonly role?: unknown; readonly content?: unknown; readonly timestamp?: unknown }
      | undefined;
    if (entry["type"] !== "message" || message?.role !== "user") continue;
    const at = typeof entry["timestamp"] === "string" ? Date.parse(entry["timestamp"]) : NaN;
    // A user row whose time or text can't be read could be any prompt.
    const text = textOf(message.content);
    const created = message.timestamp;
    prompts.push({
      at: Number.isNaN(at) ? Infinity : at,
      text: text ?? "",
      ...(typeof created === "number" ? { created } : {}),
    });
  }
  return prompts;
};

/**
 * The verdicts, or undefined when the file can't be read now, for the settle to try again. Rows
 * match deliveries one to one, so one row never reads two deliveries alike. Of deliveries sent
 * with the same text, a row is the latest one sent by the time pi created it: pi creates a prompt
 * before it answers the send, and regent sends the next only then. A row that could still be more
 * than one delivery is given to none, so each of them is `unknown`.
 */
export const piEvidence = (
  sessionFile: string,
  deliveries: ReadonlyArray<SentDelivery>,
): Readonly<Record<string, DeliveryFinding>> | undefined => {
  const prompts = promptsOf(sessionFile);
  if (prompts === "unreadable") return undefined;
  if (prompts === "lost") {
    return Object.fromEntries(deliveries.map((delivery) => [delivery.deliveryId, "lost"]));
  }
  const matched = new Set<Prompt>();
  const read = new Map<string, Prompt>();
  const claim = (delivery: SentDelivery, prompt: Prompt) => {
    matched.add(prompt);
    read.set(delivery.deliveryId, prompt);
  };
  for (const delivery of deliveries) {
    if (delivery.inputId === undefined) continue;
    const rows = prompts.filter((prompt) => piInputId(prompt.created) === delivery.inputId);
    if (rows.length === 1 && !matched.has(rows[0]!)) claim(delivery, rows[0]!);
  }
  const fitting = (prompt: Prompt) =>
    deliveries.filter(
      (delivery) =>
        !read.has(delivery.deliveryId) &&
        prompt.at >= delivery.sentAt &&
        readingOf(delivery.text, prompt.text) !== undefined,
    );
  for (const prompt of prompts) {
    const { created } = prompt;
    if (created === undefined || matched.has(prompt)) continue;
    const sent = fitting(prompt).filter((delivery) => delivery.sentAt <= created);
    const last = Math.max(...sent.map((delivery) => delivery.sentAt));
    const latest = sent.filter((delivery) => delivery.sentAt === last);
    if (latest.length === 1) claim(latest[0]!, prompt);
  }
  // With no creation time, rows tell alike deliveries apart only when there is one for each.
  for (const prompt of prompts) {
    if (prompt.created !== undefined || matched.has(prompt)) continue;
    const alike = fitting(prompt);
    const rows = prompts.filter(
      (other) =>
        other.created === undefined &&
        !matched.has(other) &&
        alike.every(
          (delivery) =>
            other.at >= delivery.sentAt && readingOf(delivery.text, other.text) !== undefined,
        ),
    );
    if (rows.length < alike.length) continue;
    for (const [index, delivery] of alike.entries()) claim(delivery, rows[index]!);
  }
  const findingOf = (delivery: SentDelivery): DeliveryFinding => {
    const row = read.get(delivery.deliveryId);
    if (row !== undefined) {
      const inputId = piInputId(row.created);
      return inputId === undefined ? "read" : { verdict: "read", inputId };
    }
    const unaccounted = prompts.some(
      (prompt) => prompt.at >= delivery.sentAt && !matched.has(prompt),
    );
    return unaccounted ? "unknown" : "unread";
  };
  return Object.fromEntries(
    deliveries.map((delivery) => [delivery.deliveryId, findingOf(delivery)]),
  );
};

/** Attached pi's verdicts, or undefined when the file can't be read now. */
export const piAttachedEvidence = (
  sessionFile: string,
  deliveries: ReadonlyArray<SentDelivery>,
): Readonly<Record<string, DeliveryVerdict>> | undefined => {
  const entries = entriesOf(sessionFile);
  if (entries === "unreadable") return undefined;
  const read = new Set(
    entries === "lost"
      ? []
      : entries.flatMap((entry) => {
          const details = entry["details"] as { readonly deliveryId?: unknown } | undefined;
          return entry["type"] === "custom_message" &&
            entry["customType"] === DELIVERY_MESSAGE_TYPE &&
            typeof details?.deliveryId === "string"
            ? [details.deliveryId]
            : [];
        }),
  );
  return Object.fromEntries(
    deliveries.map((delivery) => [
      delivery.deliveryId,
      entries === "lost" ? "lost" : read.has(delivery.deliveryId) ? "read" : "unread",
    ]),
  );
};
