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
 * - Whether a turn ended while no daemon heard its Stop hook (`endedTurn`, #560).
 *
 * The hook path reads the transcript before it dispatches, so deciders stay pure and the facts
 * are recorded in the command (`hooks.ts`). t3code reads origins from the SDK stream
 * (`ClaudeAdapterV2.ts:6698-6721`, commit 73c1866) and has no TUI to read them from.
 */
// @effect-diagnostics nodeBuiltinImport:off -- A bounded synchronous read of the transcript's tail, before a hook's command is dispatched, and the transcript's path.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as HostProcess from "../HostProcess.ts";
import { channelDeliveryId } from "./channelWrapper.ts";

/** How much of the transcript's end is read. A turn's own rows are near the end. */
const TAIL_BYTES = 2 * 1024 * 1024;
/** How far back a turn's own rows are read, when they began before the last `TAIL_BYTES`. */
const TURN_TAIL_BYTES = [TAIL_BYTES, 32 * 1024 * 1024];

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

/** The prompt of a `queued_command` attachment row: one Claude Code took into a running turn. */
export const queuedCommandPrompt = (row: Record<string, unknown>): string | undefined => {
  const attachment = row["attachment"];
  if (row["type"] !== "attachment" || typeof attachment !== "object" || attachment === null) {
    return undefined;
  }
  const { type, prompt } = attachment as Record<string, unknown>;
  return type === "queued_command" && typeof prompt === "string" ? prompt : undefined;
};

/** The transcript's last `bytes`, as lines, and whether that is all of it. None when unreadable. */
const readTail = (
  path: string,
  bytes = TAIL_BYTES,
): { readonly lines: ReadonlyArray<string>; readonly whole: boolean } => {
  if (!path.startsWith("/") || !path.endsWith(".jsonl")) return { lines: [], whole: true };
  let fd: number | undefined;
  try {
    fd = NodeFS.openSync(path, "r");
    const size = NodeFS.fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buffer = Buffer.alloc(size - start);
    NodeFS.readSync(fd, buffer, 0, buffer.length, start);
    const lines = buffer.toString("utf8").split("\n");
    // A cut first line is partial.
    return { lines: start > 0 ? lines.slice(1) : lines, whole: start === 0 };
  } catch {
    return { lines: [], whole: true };
  } finally {
    if (fd !== undefined) NodeFS.closeSync(fd);
  }
};

/**
 * The channel deliveries in `queued_command` rows after `promptId`'s prompt row, and whether
 * `lines` reached it. A user row of another prompt also ends the walk, should the prompt row be
 * missing: the earlier turn's own trailing rows then count, which reads nothing already read.
 */
const absorbedSince = (lines: ReadonlyArray<string>, promptId: string) => {
  const deliveryIds: Array<string> = [];
  for (let index = lines.length - 1; index >= 0; index--) {
    const row = parse(lines[index]!);
    if (row === undefined) continue;
    const rowPrompt = row["promptId"];
    if (
      row["type"] === "user" &&
      typeof rowPrompt === "string" &&
      (rowPrompt !== promptId || isClaudePrompt(row))
    ) {
      return { deliveryIds, reachedStart: true };
    }
    const prompt = queuedCommandPrompt(row);
    const deliveryId = prompt === undefined ? undefined : channelDeliveryId(prompt);
    if (deliveryId !== undefined) deliveryIds.push(deliveryId);
  }
  return { deliveryIds, reachedStart: false };
};

/**
 * The deliveries the turn `promptId` took in while it ran: the channel `delivery_id` of each
 * `queued_command` row since it started. Claude Code shows a channel push that arrives mid-turn at
 * the turn's next tool boundary as such a row, with no `UserPromptSubmit`, so only the row records
 * that the turn read it (#553; seen on Claude Code 2.1.337). The row has no prompt id, so the turn
 * is read back to its prompt row: in the last 2 MiB, else 32 MiB, as `transcriptTip.ts` reads.
 */
export const absorbedDeliveries = (path: string, promptId: string): ReadonlyArray<string> => {
  let found: ReadonlyArray<string> = [];
  for (const bytes of TURN_TAIL_BYTES) {
    const { lines, whole } = readTail(path, bytes);
    const { deliveryIds, reachedStart } = absorbedSince(lines, promptId);
    found = deliveryIds;
    if (reachedStart || whole) break;
  }
  return found;
};

/** The `system` rows Claude Code writes once a turn has ended and its Stop hooks ran. */
const TURN_END_ROWS: ReadonlySet<unknown> = new Set(["stop_hook_summary", "turn_duration"]);

/** A turn the transcript shows ended (`endedTurn`). */
export interface EndedTurn {
  /** The turn's last text, as Stop's `last_assistant_message` would have carried it. */
  readonly finalText?: string;
  /** The deliveries it took in while it ran (`absorbedDeliveries`). */
  readonly read: ReadonlyArray<string>;
  /** Its prompt row's `turnOrigin`, if the row has one. */
  readonly origin?: string;
}

/** How `lines` show the turn `promptId` ended, or `reachedStart: false` if they don't reach it. */
const endedSince = (lines: ReadonlyArray<string>, promptId: string) => {
  let ended = false;
  let finalText: string | undefined;
  const read: Array<string> = [];
  for (let index = lines.length - 1; index >= 0; index--) {
    const row = parse(lines[index]!);
    if (row === undefined) continue;
    if (row["type"] === "system" && TURN_END_ROWS.has(row["subtype"])) ended = true;
    if (row["type"] === "assistant" && ended && finalText === undefined) {
      const texts = textsOf(row);
      if (texts.length > 0) finalText = texts.join("\n");
    }
    const prompt = queuedCommandPrompt(row);
    const deliveryId = prompt === undefined ? undefined : channelDeliveryId(prompt);
    if (deliveryId !== undefined) read.push(deliveryId);
    if (row["type"] !== "user" || !isClaudePrompt(row)) continue;
    // A later prompt began: its own report, or the next, ends this turn.
    if (row["promptId"] !== promptId) return { reachedStart: true, turn: undefined };
    const origin = row["turnOrigin"];
    const turn: EndedTurn | undefined = !ended
      ? undefined
      : {
          ...(finalText === undefined ? {} : { finalText }),
          read,
          ...(typeof origin === "string" ? { origin } : {}),
        };
    return { reachedStart: true, turn };
  }
  return { reachedStart: false, turn: undefined };
};

/**
 * The turn `promptId`, if the transcript shows it ended and no later prompt began: an attached
 * TUI's turn whose Stop hook found no daemon to report to (#560). Claude Code writes `system`
 * rows `stop_hook_summary` and `turn_duration` once a turn ends and its Stop hooks have run (seen
 * on Claude Code 2.1.337); these rows carry no prompt id, so the turn is read back to its prompt
 * row, as `absorbedDeliveries` reads it. Undefined while the turn runs, or when it can't tell.
 */
export const endedTurn = (path: string, promptId: string): EndedTurn | undefined => {
  for (const bytes of TURN_TAIL_BYTES) {
    const { lines, whole } = readTail(path, bytes);
    const { reachedStart, turn } = endedSince(lines, promptId);
    if (reachedStart || whole) return turn;
  }
  return undefined;
};

/** What a hook's command carries from the transcript. */
export interface TranscriptFacts {
  /** `turnOrigin` by prompt id, for the prompts near the end. */
  readonly origins: Record<string, string>;
  /** The last conversation row is the user's stop. */
  readonly userInterrupted: boolean;
  /** The delivery ids the ending turn took in while it ran (`absorbedDeliveries`). */
  readonly absorbed: ReadonlyArray<string>;
}

/** The facts, with the deliveries `endingPromptId`'s turn took in when it names a turn that ends. */
export const transcriptFacts = (path: string, endingPromptId?: string): TranscriptFacts => {
  const { lines } = readTail(path);
  return {
    origins: promptOrigins(lines),
    userInterrupted: endsWithUserInterrupt(lines),
    absorbed: endingPromptId === undefined ? [] : absorbedDeliveries(path, endingPromptId),
  };
};

/** Claude truncates long project keys at 200 UTF-16 units and appends the
 * base-36 magnitude of the original path's signed 32-bit string hash. */
const projectKey = (cwd: string, override?: string) => {
  // The Agent SDK permits a single portable directory component under an explicit config.
  if (
    override &&
    /^[A-Za-z0-9_-]{1,64}$/.test(override) &&
    !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(override)
  )
    return override;
  const key = cwd.replace(/[^A-Za-z0-9]/g, "-");
  if (key.length <= 200) return key;
  let hash = 0;
  for (let i = 0; i < cwd.length; i++) hash = (Math.imul(hash, 31) + cwd.charCodeAt(i)) | 0;
  return key.slice(0, 200) + "-" + Math.abs(hash).toString(36);
};

/**
 * Claude writes to `<config>/projects/<projectKey>/<session>.jsonl` (t3code's `claudeTranscriptState`,
 * `ClaudeAdapterV2.ts:15529-15564`). Claude runs in `cwd`, so a relative `CLAUDE_CONFIG_DIR`
 * resolves against that directory (#746).
 */
export const claudeTranscriptPath = (
  env: Readonly<Record<string, string>>,
  cwd: string,
  sessionId: string,
  platform = HostProcess.Platform.defaultValue(),
): string =>
  NodePath.resolve(
    cwd,
    env["CLAUDE_CONFIG_DIR"] ?? NodePath.join(env["HOME"] || NodeOS.homedir(), ".claude"),
    "projects",
    // The Claude Agent SDK normalizes the working directory only on macOS.
    projectKey(
      platform === "darwin" ? cwd.normalize("NFC") : cwd,
      env["CLAUDE_CONFIG_DIR"] && env["CLAUDE_CODE_PROJECT_DIR_NAME"],
    ),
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
