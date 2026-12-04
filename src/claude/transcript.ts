/**
 * What regent reads from a Claude session's transcript for an attached TUI (ticket #10), where
 * the hooks do not say enough:
 * - Whether the user stopped the last turn. Esc fires no hook; Claude only writes a user row
 *   `[Request interrupted by user]` (or `… for tool use]`) as the last conversation row
 *   (turn spike 3a; seen again on Claude Code 2.1.333). Esc while the model is thinking writes
 *   no marker (turn spike 3b), so such a close reads as died mid-turn: a known limitation (#1).
 * - Who started each prompt: the prompt's user row carries `turnOrigin` (`human` when the user typed
 *   it, `peer` for a channel push). A scheduled wakeup or Monitor prompt reads like a typed one
 *   by its text, so only `human` counts as the user speaking (amendment 7 of #1). The row is written
 *   after `UserPromptSubmit` fires, so it is read when the turn ends.
 * - Which deliveries a turn took in mid-turn (`absorbedDeliveries`), which no hook reports.
 *
 * The hook path reads the transcript before it dispatches, so deciders stay pure and the facts
 * are recorded in the command (`hooks.ts`). t3code reads origins from the SDK stream
 * (`ClaudeAdapterV2.ts:6698-6721`, commit 73c1866) and has no TUI to read them from.
 */
// @effect-diagnostics nodeBuiltinImport:off -- A bounded synchronous read of the transcript's tail, before a hook's command is dispatched, and the transcript's path.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { channelDeliveryId } from "./channelWrapper.ts";

/** How much of the transcript's end is read. A turn's own rows are near the end. */
const TAIL_BYTES = 2 * 1024 * 1024;

const USER_INTERRUPT = "[Request interrupted by user";

const parse = (line: string): Record<string, unknown> | undefined => {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
};

const textsOf = (row: Record<string, unknown>): ReadonlyArray<string> => {
  const message = row["message"];
  if (typeof message !== "object" || message === null) return [];
  const content = (message as Record<string, unknown>)["content"];
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((block) =>
    typeof block === "object" &&
    block !== null &&
    (block as Record<string, unknown>)["type"] === "text" &&
    typeof (block as Record<string, unknown>)["text"] === "string"
      ? [(block as Record<string, unknown>)["text"] as string]
      : [],
  );
};

/** Whether the last conversation row is Claude's marker for a turn the user stopped. */
export const endsWithUserInterrupt = (lines: ReadonlyArray<string>): boolean => {
  for (let index = lines.length - 1; index >= 0; index--) {
    const row = parse(lines[index]!);
    if (row === undefined) continue;
    if (row["type"] === "assistant") return false;
    if (row["type"] !== "user") continue;
    return textsOf(row).some((text) => text.trimStart().startsWith(USER_INTERRUPT));
  }
  return false;
};

/** Each prompt id's `turnOrigin`, from the first user row of the prompt that has one. */
export const promptOrigins = (lines: ReadonlyArray<string>): Record<string, string> => {
  const origins: Record<string, string> = {};
  for (const line of lines) {
    const row = parse(line);
    if (row?.["type"] !== "user") continue;
    const promptId = row["promptId"];
    const origin = row["turnOrigin"];
    if (typeof promptId !== "string" || typeof origin !== "string") continue;
    if (!(promptId in origins)) origins[promptId] = origin;
  }
  return origins;
};

/**
 * The deliveries Claude Code took into a running turn: the channel `delivery_id` of each
 * `queued_command` attachment. A channel push that arrives mid-turn is shown at the turn's next
 * tool boundary as such a row, and fires no `UserPromptSubmit`, so only the row records that the
 * turn read it (#553; seen on Claude Code 2.1.335).
 */
export const absorbedDeliveries = (lines: ReadonlyArray<string>): ReadonlyArray<string> =>
  lines.flatMap((line) => {
    const attachment = parse(line)?.["attachment"];
    if (typeof attachment !== "object" || attachment === null) return [];
    const { type, prompt } = attachment as Record<string, unknown>;
    if (type !== "queued_command" || typeof prompt !== "string") return [];
    const deliveryId = channelDeliveryId(prompt);
    return deliveryId === undefined ? [] : [deliveryId];
  });

/** The transcript's last lines, or none when it cannot be read. */
const readTail = (path: string): ReadonlyArray<string> => {
  if (!path.startsWith("/") || !path.endsWith(".jsonl")) return [];
  let fd: number | undefined;
  try {
    fd = NodeFS.openSync(path, "r");
    const size = NodeFS.fstatSync(fd).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const buffer = Buffer.alloc(size - start);
    NodeFS.readSync(fd, buffer, 0, buffer.length, start);
    const lines = buffer.toString("utf8").split("\n");
    // A cut first line is partial.
    return start > 0 ? lines.slice(1) : lines;
  } catch {
    return [];
  } finally {
    if (fd !== undefined) NodeFS.closeSync(fd);
  }
};

/** What a hook's command carries from the transcript. */
export interface TranscriptFacts {
  /** `turnOrigin` by prompt id, for the prompts near the end. */
  readonly origins: Record<string, string>;
  /** The last conversation row is the user's stop. */
  readonly userInterrupted: boolean;
  /** The deliveries a turn took in mid-turn, near the end (`absorbedDeliveries`). */
  readonly absorbed: ReadonlyArray<string>;
}

export const transcriptFacts = (path: string): TranscriptFacts => {
  const lines = readTail(path);
  return {
    origins: promptOrigins(lines),
    userInterrupted: endsWithUserInterrupt(lines),
    absorbed: absorbedDeliveries(lines),
  };
};

/**
 * Where Claude Code keeps a session's transcript: `<config>/projects/<cwd, non-alphanumerics as
 * "-">/<session>.jsonl`, with the config directory from `CLAUDE_CONFIG_DIR` (t3code
 * `claudeTranscriptState`, `ClaudeAdapterV2.ts:15529-15564`).
 */
export const claudeTranscriptPath = (
  env: Readonly<Record<string, string>>,
  cwd: string,
  sessionId: string,
): string =>
  NodePath.join(
    env["CLAUDE_CONFIG_DIR"] ?? NodePath.join(NodeOS.homedir(), ".claude"),
    "projects",
    cwd.replace(/[^A-Za-z0-9]/g, "-"),
    `${sessionId}.jsonl`,
  );

/**
 * A prompt in a Claude transcript: a user entry with text, not a tool result or Claude's own
 * metadata. Only a process with the session open writes one, so it marks who wrote last.
 */
export const isClaudePrompt = (entry: Record<string, unknown>): boolean => {
  if (entry["type"] !== "user" || entry["isMeta"] === true) return false;
  const message = entry["message"];
  if (typeof message !== "object" || message === null) return false;
  const content = (message as { readonly content?: unknown }).content;
  if (typeof content === "string") return true;
  return (
    Array.isArray(content) &&
    content.some((block) => (block as { readonly type?: unknown })?.type === "text") &&
    !content.some((block) => (block as { readonly type?: unknown })?.type === "tool_result")
  );
};
