/**
 * Claude Code hook events as the adapter plugin's hook command reports them
 * (`plugins/regent/hooks/regent-hook.pl`), and the engine command each becomes.
 *
 * The command id is derived from the event, so a duplicate event (a retried hook write, or the
 * plugin loaded twice in one session) replays the first command instead of acting twice (#1,
 * "Socket protocol": dedupe by session id, `prompt_id`, event name, and tool-use id). An event
 * with no `prompt_id` is keyed by its whole input instead.
 *
 * The command also carries what the session's transcript says (`transcript.ts`), read here
 * before dispatch so that the decider stays pure.
 *
 * t3code has no counterpart: it reads turn boundaries from the Agent SDK stream only (prior-art
 * comment on #1, section 13). regent reads them from hooks so that one path serves headless and
 * attached sessions (ADR-0007).
 */
// @effect-diagnostics-next-line nodeBuiltinImport:off -- A synchronous hash of a hook input that has no prompt_id, for its command id.
import * as NodeCrypto from "node:crypto";
import type { ClaudeHookCall, CommandEnvelope } from "../protocol.ts";
import { transcriptFacts } from "./transcript.ts";

/**
 * Events that end a turn, or may: their command carries what the transcript says about it
 * (`transcript.ts`), for an attached TUI's Turn ledger (#10).
 */
const READS_TRANSCRIPT: ReadonlySet<string> = new Set([
  "UserPromptSubmit",
  "Stop",
  "StopFailure",
  "Interrupt",
  "SessionEnd",
]);

/** Events that end a turn: their command also carries what the turn took in while it ran (#553). */
const ENDS_TURN: ReadonlySet<string> = new Set(["Stop", "StopFailure", "Interrupt"]);

export const CLAUDE_HOOK = "claude.hook";

/** The hook events the plugin registers. Anything else is ignored. */
const HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "Stop",
  "StopFailure",
  "Interrupt",
  "SubagentStart",
  "SubagentStop",
  "SessionEnd",
  "PermissionRequest",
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

export const hookCommand = (call: ClaudeHookCall): CommandEnvelope => {
  const input = call.input;
  const promptId =
    hookString(input, "prompt_id") ??
    NodeCrypto.createHash("sha256")
      .update(JSON.stringify(input) ?? "")
      .digest("hex")
      .slice(0, 16);
  // The tool-use id, or for subagent events the agent id, which plays its part.
  const detail = hookString(input, "tool_use_id") ?? hookString(input, "agent_id") ?? "";
  const transcriptPath = hookString(input, "transcript_path");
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
    payload: {
      event: call.event,
      token: call.token,
      input,
      ...(transcriptPath !== undefined && READS_TRANSCRIPT.has(call.event)
        ? {
            transcript: transcriptFacts(
              transcriptPath,
              ENDS_TURN.has(call.event) ? hookString(input, "prompt_id") : undefined,
            ),
          }
        : {}),
    },
  };
};
