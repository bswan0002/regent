/**
 * Environment for the daemon and every process it starts.
 *
 * The Claude deny-list is t3code's `CLAUDE_HOST_SESSION_VARIABLES`
 * (`apps/server/src/provider/Drivers/ClaudeHome.ts:49-64`, commit 73c1866, MIT, see
 * THIRD_PARTY_NOTICES.md): a Claude Code session that started regent exports these, and a
 * `claude` that inherits them acts as part of that session. Apart from these and Claude's artifact
 * switches (below), Claude configuration such as `CLAUDE_CONFIG_DIR` and `CLAUDE_CODE_USE_BEDROCK`
 * is kept.
 *
 * Deviation: t3code overwrites `CLAUDE_CODE_ENTRYPOINT` with its own name, which is what gives
 * its headless turns the built-in `Artifact` tool. regent removes it, so each launch reports its
 * own entrypoint (the Agent SDK's `sdk-ts`, a TUI's `cli`), and the Claude driver turns artifacts
 * on another way (#207, `./claude/ClaudeDriver.ts`).
 */
// @effect-diagnostics-next-line nodeBuiltinImport:off -- PATH's delimiter, for a pure string merge.
import * as NodePath from "node:path";
import { HOOK_CREDENTIAL_VARIABLE } from "./hooks/HookRuns.ts";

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
  // A pi session's own ids, which its bash tool sets (#234). As with Codex's: a pi launched from
  // that session's shell would otherwise read as part of it.
  "PI_SESSION_ID",
  "PI_SESSION_FILE",
  // An OpenCode shell's marks: OpenCode's own, and the session regent's driver sets there
  // (ADR-0022). As with pi's: an OpenCode launched from that shell would otherwise read as part
  // of it.
  "OPENCODE_TERMINAL",
  "REGENT_OPENCODE_SESSION",
];

/**
 * Variables that name the terminal pane, window, or session of the shell that started regent.
 * A process that inherits them acts as if it lived in that pane: with Rex's, an agent could
 * `rex send` keystrokes into the user's pane or `rex capture` its screen (#66). The daemon drops them
 * from its own env, so no launch inherits them.
 *
 * t3code's counterpart is the terminal Manager's `TERMINAL_ENV_BLOCKLIST`
 * (`apps/server/src/terminal/Manager.ts:134-147`, commit 73c1866), which drops the tmux, screen,
 * and Zellij variables from the shells it spawns. Deviations: regent drops them from the daemon
 * itself, so every launch is covered; and it adds Rex, WezTerm, kitty, Alacritty, and the
 * emulators' session ids.
 *
 * - `REX_BLOCK`, `REX_SESSION`, `REX_WINDOW`: Rex's block, session, and window. `rex` scopes
 *   commands to them by default.
 * - `TMUX`, `TMUX_PANE`: tmux's server socket and pane. `tmux send-keys` targets them.
 * - `STY`, `WINDOW`: GNU screen's session and window. `screen -X stuff` targets them.
 * - `ZELLIJ`, `ZELLIJ_SESSION_NAME`, `ZELLIJ_PANE_ID`: Zellij's session and pane. `zellij action`
 *   targets them.
 * - `WEZTERM_PANE`, `WEZTERM_UNIX_SOCKET`: WezTerm's pane and mux socket. `wezterm cli send-text`
 *   targets them.
 * - `KITTY_WINDOW_ID`, `KITTY_LISTEN_ON`: kitty's window and remote-control socket.
 *   `kitten @ send-text` targets them.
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
  "ALACRITTY_SOCKET",
  "ALACRITTY_WINDOW_ID",
  "TERM_SESSION_ID",
  "ITERM_SESSION_ID",
  "WT_SESSION",
];

/**
 * The Rex server's address. The daemon keeps it, so its layout's `rex` calls reach
 * a Rex server that is not at the default socket. A harness launch drops it, so a headless agent
 * holds no Rex address of its own. That is not a sandbox: `rex` falls back to its default socket,
 * so an agent that runs `rex` still reaches a Rex server there, but with no block or session to
 * default to. A TUI in a pane regent opened gets that pane's own variables back (`paneEnv`).
 *
 * Deviation from t3code's Claude query env (see `../headless/launchEnv.ts`), which keeps the
 * server's whole env apart from the Claude deny-list: t3code has no terminal multiplexer to hide.
 */
const REX_SERVER = "REX_SERVER";

/**
 * Claude Code's artifact switches. A launch drops them, so only the Claude driver (headless) or a
 * role's `[launch] env` sets them, never the shell that started regent.
 */
const CLAUDE_ARTIFACT_VARIABLES: ReadonlyArray<string> = [
  "CLAUDE_CODE_ARTIFACT",
  "CLAUDE_CODE_BRIDGE_CHILD_ARTIFACT",
];

/**
 * A hook run's credential (`hooks/HookRuns.ts`): a daemon a hook's shell started must not hand it
 * to the processes it launches.
 */
const HOOK_VARIABLES: ReadonlyArray<string> = [HOOK_CREDENTIAL_VARIABLE];

const DAEMON_DENY: ReadonlySet<string> = new Set([
  ...CLAUDE_HOST_SESSION_VARIABLES,
  ...TERMINAL_PANE_VARIABLES,
  ...HOOK_VARIABLES,
]);
const LAUNCH_DENY: ReadonlySet<string> = new Set([
  ...DAEMON_DENY,
  REX_SERVER,
  ...CLAUDE_ARTIFACT_VARIABLES,
]);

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
 * The env of a harness process: a copy of `base` without Claude's host session, the starting
 * pane's identity, the Rex server, or Claude's artifact switches, plus `extra`.
 */
export const scrubbedEnv = (
  base: NodeJS.ProcessEnv,
  extra: Readonly<Record<string, string>> = {},
): Record<string, string> => without(base, LAUNCH_DENY, extra);

/** The daemon's env: like `scrubbedEnv`, but it keeps the Rex server, which the daemon drives. */
export const daemonEnv = (
  base: NodeJS.ProcessEnv,
  extra: Readonly<Record<string, string>> = {},
): Record<string, string> => without(base, DAEMON_DENY, extra);

/**
 * A hook's env: the daemon's, without an agent's identity, which a daemon started from an agent's
 * shell still holds (ADR-0015: a hook is its own principal), plus `extra`.
 */
export const hookEnv = (
  base: NodeJS.ProcessEnv,
  extra: Readonly<Record<string, string>>,
): Record<string, string> =>
  without(base, new Set([...DAEMON_DENY, "REGENT_THREAD", "REGENT_TOKEN"]), extra);

/**
 * Each PATH's entries that the PATHs before it lack, in order. t3code's `mergePathEntries`
 * (`packages/shared/src/shell.ts:207-229`, commit 902d26d), POSIX only, over any number of PATHs.
 * As there, an empty entry, which would mean the working directory, is dropped.
 */
export const mergePathEntries = (
  ...paths: ReadonlyArray<string | undefined>
): string | undefined => {
  const merged = new Set<string>();
  for (const path of paths) {
    for (const entry of (path ?? "").split(NodePath.delimiter)) {
      if (entry !== "") merged.add(entry);
    }
  }
  return merged.size === 0 ? undefined : [...merged].join(NodePath.delimiter);
};

/** Applies `daemonEnv`'s deny-list to this process, for the daemon's own environment. */
export const scrubProcessEnv = (): void => {
  for (const name of DAEMON_DENY) delete process.env[name];
};

/**
 * What describes the terminal itself rather than its pane: its kind and capabilities. A process
 * in a pane regent opened takes them from that pane, since the daemon's are those of whatever
 * terminal started it.
 */
const TERMINAL_KIND_VARIABLES: ReadonlyArray<string> = [
  "TERM",
  "TERM_PROGRAM",
  "TERM_PROGRAM_VERSION",
  "COLORTERM",
];

/** The user's color controls. The daemon's may be an agent's shell's, which turns color off. */
const COLOR_VARIABLES: ReadonlyArray<string> = [
  "NO_COLOR",
  "FORCE_COLOR",
  "CLICOLOR",
  "CLICOLOR_FORCE",
];

/** What an attached TUI's pane decides, by leaving a variable out as much as by setting it. */
export const PANE_DECIDED_VARIABLES: ReadonlyArray<string> = [
  ...TERMINAL_KIND_VARIABLES,
  ...COLOR_VARIABLES,
];

/**
 * The variables the pane this process runs in contributes to its launch (#497): the terminal's
 * kind (`TERM`, `COLORTERM`, ...), its pane variables, and every `REX_*`, the Rex server among
 * them. Never PATH, nor anything else: the rest of the launch's environment is the daemon's
 * (`../headless/launchEnv.ts`). Only a process in a pane regent opened may pass them on: the
 * attached-run wrapper, which a layout runs in a new Rex block, or in a pane of whatever terminal
 * a project's layout script uses.
 */
export const paneEnv = (env: NodeJS.ProcessEnv): Record<string, string> => {
  const names = new Set([...TERMINAL_KIND_VARIABLES, ...TERMINAL_PANE_VARIABLES]);
  const own: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && (names.has(name) || name.startsWith("REX_"))) own[name] = value;
  }
  return own;
};

/** `paneEnv` and the pane's color controls, for an attached TUI. */
export const tuiPaneEnv = (env: NodeJS.ProcessEnv): Record<string, string> => {
  const own = paneEnv(env);
  for (const name of COLOR_VARIABLES) {
    const value = env[name];
    if (value !== undefined) own[name] = value;
  }
  return own;
};
