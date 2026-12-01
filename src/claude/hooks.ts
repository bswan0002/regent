/**
 * Claude Code hook events as the Adapter plugin's hook command reports them
 * (`plugins/regent/hooks/regent-hook.pl`), and the engine command each becomes.
 *
 * The command id is derived from the event, so a duplicate event (a retried hook write, or the
 * plugin loaded twice in one session) replays the first command instead of acting twice (#1,
 * "Socket protocol": dedupe by session id, `prompt_id`, event name, and tool-use id). An event
 * with no `prompt_id` is keyed by its whole input instead.
 *
 * t3code has no counterpart: it reads turn boundaries from the Agent SDK stream only (prior-art
 * comment on #1, section 13). regent reads them from hooks so that one path serves Headless and
 * Attached sessions (ADR-0007).
 */
// @effect-diagnostics-next-line nodeBuiltinImport:off -- A synchronous hash of a hook input that has no prompt_id, for its command id.
import * as NodeCrypto from "node:crypto";
import type { ClaudeHookCall, CommandEnvelope } from "../protocol.ts";

export const CLAUDE_HOOK = "claude.hook";

/** The hook events the plugin registers. Anything else is ignored. */
const HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "Stop",
  "StopFailure",
  "SubagentStart",
  "SubagentStop",
  "SessionEnd",
] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

export const isHookEvent = (event: string): event is HookEvent =>
  (HOOK_EVENTS as ReadonlyArray<string>).includes(event);

/** A field of the hook's input, when it is a string. */
export const hookString = (input: unknown, key: string): string | undefined => {
  if (typeof input !== "object" || input === null) return undefined;
  const value = (input as Record<string, unknown>)[key];
  return typeof value === "string" ? value : undefined;
};

const hookField = (input: unknown, key: string): unknown =>
  typeof input === "object" && input !== null ? (input as Record<string, unknown>)[key] : undefined;

export const hookCommand = (call: ClaudeHookCall): CommandEnvelope => {
  const input = call.input;
  const promptId =
    hookString(input, "prompt_id") ??
    NodeCrypto.createHash("sha256")
      .update(JSON.stringify(input) ?? "")
      .digest("hex")
      .slice(0, 16);
  const detail = [
    hookString(input, "agent_id"),
    hookString(input, "tool_use_id"),
    hookString(input, "source"),
    hookString(input, "reason"),
    hookField(input, "stop_hook_active") === true ? "stop-hook-active" : undefined,
  ]
    .filter((part) => part !== undefined)
    .join(":");
  return {
    commandId: [
      "hook",
      call.threadId,
      hookString(input, "session_id") ?? "",
      call.event,
      promptId,
      detail,
    ].join(":"),
    type: CLAUDE_HOOK,
    threadId: call.threadId,
    payload: { event: call.event, token: call.token, input },
  };
};
