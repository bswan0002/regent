/**
 * Environment for the Daemon and every process it starts.
 *
 * The Claude deny-list is t3code's `CLAUDE_HOST_SESSION_VARIABLES`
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
];

/**
 * Variables that name the terminal pane, window, or session of the shell that started regent.
 * A process that inherits them acts as if it lived in that pane: with Rex's, an agent could
 * `rex send` keystrokes into Ben's pane or `rex capture` its screen (#66). The Daemon drops them
 * from its own env, so no launch inherits them.
 *
 * - `REX_BLOCK`, `REX_SESSION`, `REX_WINDOW`: Rex's block, session, and window. `rex` scopes
 *   commands to them by default.
 * - `TMUX`, `TMUX_PANE`: tmux's server socket and pane. `tmux send-keys` targets them.
 * - `STY`, `WINDOW`: GNU screen's session and window. `screen -X stuff` targets them.
 * - `ZELLIJ`, `ZELLIJ_SESSION_NAME`, `ZELLIJ_PANE_ID`: Zellij's session and pane. `zellij action`
 *   targets them.
 * - `WEZTERM_PANE`, `WEZTERM_UNIX_SOCKET`: WezTerm's pane and mux socket. `wezterm cli send-text`
 *   targets them.
 * - `KITTY_WINDOW_ID`, `KITTY_LISTEN_ON`, `KITTY_PID`: kitty's window, remote-control socket, and
 *   process. `kitten @ send-text` targets them.
 * - `ALACRITTY_SOCKET`, `ALACRITTY_WINDOW_ID`: Alacritty's IPC socket and window. `alacritty msg`
 *   targets them.
 * - `TERM_SESSION_ID` (Terminal.app), `ITERM_SESSION_ID` (iTerm2), `WT_SESSION` (Windows
 *   Terminal): the emulator's tab or session id, which its scripting interface addresses.
 *
 * Kept: `TERM`, `TERM_PROGRAM`, `COLORTERM`, and `REX_BIN_DIR` describe a kind of terminal or an
 * install path, not a pane.
 */
const TERMINAL_PANE_VARIABLES: ReadonlyArray<string> = [
  "REX_BLOCK",
  "REX_SESSION",
  "REX_WINDOW",
  "TMUX",
  "TMUX_PANE",
  "STY",
  "WINDOW",
  "ZELLIJ",
  "ZELLIJ_SESSION_NAME",
  "ZELLIJ_PANE_ID",
  "WEZTERM_PANE",
  "WEZTERM_UNIX_SOCKET",
  "KITTY_WINDOW_ID",
  "KITTY_LISTEN_ON",
  "KITTY_PID",
  "ALACRITTY_SOCKET",
  "ALACRITTY_WINDOW_ID",
  "TERM_SESSION_ID",
  "ITERM_SESSION_ID",
  "WT_SESSION",
];

/**
 * The Rex server's address. The Daemon keeps it, so its Layout and hidden-birth `rex` calls reach
 * a Rex server that is not at the default socket. A Harness launch drops it, so a Headless agent
 * holds no Rex address of its own. That is not a sandbox: `rex` falls back to its default socket,
 * so an agent that runs `rex` still reaches a Rex server there, but with no block or session to
 * default to. A TUI in a block regent opened gets its own block's `REX_*` instead (`rexBlockEnv`).
 */
const REX_SERVER_VARIABLES: ReadonlyArray<string> = ["REX_SERVER"];

const DAEMON_DENY: ReadonlySet<string> = new Set([
  ...CLAUDE_HOST_SESSION_VARIABLES,
  ...TERMINAL_PANE_VARIABLES,
]);
const LAUNCH_DENY: ReadonlySet<string> = new Set([...DAEMON_DENY, ...REX_SERVER_VARIABLES]);

const without = (
  base: NodeJS.ProcessEnv,
  deny: ReadonlySet<string>,
  extra: Readonly<Record<string, string>>,
): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) {
    if (value !== undefined && !deny.has(name)) env[name] = value;
  }
  return { ...env, ...extra };
};

/**
 * The env of a Harness process: a copy of `base` without Claude's host session, the starting
 * pane's identity, or the Rex server, plus `extra`.
 */
export const scrubbedEnv = (
  base: NodeJS.ProcessEnv,
  extra: Readonly<Record<string, string>> = {},
): Record<string, string> => without(base, LAUNCH_DENY, extra);

/** The Daemon's env: like `scrubbedEnv`, but it keeps the Rex server, which the Daemon drives. */
export const daemonEnv = (
  base: NodeJS.ProcessEnv,
  extra: Readonly<Record<string, string>> = {},
): Record<string, string> => without(base, DAEMON_DENY, extra);

/** Applies `daemonEnv`'s deny-list to this process, for the Daemon's own environment. */
export const scrubProcessEnv = (): void => {
  for (const name of DAEMON_DENY) delete process.env[name];
};

/** The `REX_*` that name a Rex block and the server it lives on. */
export const REX_BLOCK_VARIABLES: ReadonlyArray<string> = [
  "REX_BLOCK",
  "REX_SESSION",
  "REX_WINDOW",
  "REX_SERVER",
];

/**
 * The `REX_*` that Rex set for the block this process runs in. Only a process in a block regent
 * opened may pass it on: the attached-run wrapper, whose env Rex built for that block.
 */
export const rexBlockEnv = (env: NodeJS.ProcessEnv): Record<string, string> => {
  const own: Record<string, string> = {};
  for (const name of REX_BLOCK_VARIABLES) {
    const value = env[name];
    if (value !== undefined) own[name] = value;
  }
  return own;
};
