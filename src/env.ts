/**
 * Environment for the Daemon and every process it starts.
 *
 * The deny-list is t3code's `CLAUDE_HOST_SESSION_VARIABLES`
 * (`apps/server/src/provider/Drivers/ClaudeHome.ts:49-64`, commit 73c1866, MIT, see
 * THIRD_PARTY_NOTICES.md): a Claude Code session that started regent exports these, and a
 * `claude` that inherits them acts as part of that session. Everything else, including
 * `CLAUDE_CONFIG_DIR` and provider settings like `CLAUDE_CODE_USE_BEDROCK`, is kept.
 *
 * Deviation: t3code overwrites `CLAUDE_CODE_ENTRYPOINT` with its own name. regent removes
 * it, so each launch (Agent SDK or TUI) reports its own entrypoint instead of the pane's.
 */
const CLAUDE_HOST_SESSION_VARIABLES: ReadonlyArray<string> = [
  "CLAUDECODE",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_HOST_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_DESKTOP_APP_VERSION",
  "CLAUDE_EFFORT",
  "CLAUDE_PID",
  "CLAUDE_AGENT_SDK_VERSION",
  "CLAUDE_CODE_ENTRYPOINT",
  // A Codex session's own ids (Codex spike, Q1 #1i). regent's own deviation: a Codex launched
  // from that session's shell would otherwise read as part of it.
  "CODEX_THREAD_ID",
  "CODEX_SESSION_ID",
  "CODEX_TOOL_CALL_ID",
];

/** A copy of `base` without the deny-listed variables, plus `extra`. */
export const scrubbedEnv = (
  base: NodeJS.ProcessEnv,
  extra: Readonly<Record<string, string>> = {},
): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) {
    if (value !== undefined && !CLAUDE_HOST_SESSION_VARIABLES.includes(name)) env[name] = value;
  }
  return { ...env, ...extra };
};

/** Applies the deny-list to this process, for the Daemon's own environment. */
export const scrubProcessEnv = (): void => {
  for (const name of CLAUDE_HOST_SESSION_VARIABLES) delete process.env[name];
};
