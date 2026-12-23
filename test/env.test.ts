import { describe, expect, it } from "vite-plus/test";
import { daemonEnv, hookEnv, paneEnv, scrubbedEnv } from "../src/env.ts";
import { HOOK_CREDENTIAL_VARIABLE } from "../src/hooks/HookRuns.ts";

describe("scrubbedEnv", () => {
  it("removes the variables that tie a process to the Claude Code session that started it", () => {
    const env = scrubbedEnv({
      CLAUDECODE: "1",
      CLAUDE_CODE_SESSION_ID: "s",
      CLAUDE_CODE_HOST_SESSION_ID: "h",
      CLAUDE_CODE_CHILD_SESSION: "1",
      CLAUDE_CODE_SESSION_ATTENDED: "1",
      CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/sock",
      CLAUDE_CODE_MESSAGING_TOKEN: "t",
      CLAUDE_CODE_EXECPATH: "/bin/claude",
      CLAUDE_CODE_DESKTOP_APP_VERSION: "1",
      CLAUDE_EFFORT: "high",
      CLAUDE_PID: "42",
      CLAUDE_AGENT_SDK_VERSION: "1",
      CLAUDE_CODE_ENTRYPOINT: "cli",
      PATH: "/usr/bin",
    });
    expect(env).toEqual({ PATH: "/usr/bin" });
  });

  it("removes the ids of a pi or Codex session that started it (#234)", () => {
    const env = scrubbedEnv({
      PI_SESSION_ID: "p",
      PI_SESSION_FILE: "/s.jsonl",
      CODEX_THREAD_ID: "c",
      CODEX_SESSION_ID: "c",
      CODEX_TOOL_CALL_ID: "call",
      PATH: "/usr/bin",
    });
    expect(env).toEqual({ PATH: "/usr/bin" });
  });

  it("removes the artifact switches, which only the Claude driver sets", () => {
    const env = scrubbedEnv({
      CLAUDE_CODE_ARTIFACT: "1",
      CLAUDE_CODE_BRIDGE_CHILD_ARTIFACT: "1",
      PATH: "/usr/bin",
    });
    expect(env).toEqual({ PATH: "/usr/bin" });
  });

  it("keeps Claude configuration the user set, such as CLAUDE_CONFIG_DIR", () => {
    const env = scrubbedEnv({
      CLAUDE_CONFIG_DIR: "/Users/me/.claude-work",
      CLAUDE_CODE_USE_BEDROCK: "1",
      ANTHROPIC_MODEL: "x",
    });
    expect(env).toEqual({
      CLAUDE_CONFIG_DIR: "/Users/me/.claude-work",
      CLAUDE_CODE_USE_BEDROCK: "1",
      ANTHROPIC_MODEL: "x",
    });
  });

  it("adds extra variables after scrubbing, and does not change its input", () => {
    const base = { CLAUDECODE: "1", HOME: "/home/me" };
    expect(scrubbedEnv(base, { REGENT_HEADLESS: "1" })).toEqual({
      HOME: "/home/me",
      REGENT_HEADLESS: "1",
    });
    expect(base).toEqual({ CLAUDECODE: "1", HOME: "/home/me" });
  });

  it("removes the starting terminal pane's identity and the Rex server", () => {
    const env = scrubbedEnv({
      REX_BLOCK: "block:pane",
      REX_SESSION: "session:pane",
      REX_WINDOW: "window:pane",
      REX_SERVER: "unix:///rex.sock",
      TERM_SESSION_ID: "w0t0p0:x",
      ITERM_SESSION_ID: "w0t0p0:x",
      TMUX: "/tmp/tmux-501/default,1,0",
      TMUX_PANE: "%1",
      STY: "1.pts-0",
      WINDOW: "0",
      ZELLIJ: "0",
      ZELLIJ_SESSION_NAME: "z",
      ZELLIJ_PANE_ID: "1",
      WEZTERM_PANE: "1",
      WEZTERM_UNIX_SOCKET: "/tmp/wez",
      KITTY_WINDOW_ID: "1",
      KITTY_LISTEN_ON: "unix:/tmp/kitty",
      ALACRITTY_SOCKET: "/tmp/alacritty",
      ALACRITTY_WINDOW_ID: "1",
      WT_SESSION: "guid",
      TERM: "xterm-256color",
      TERM_PROGRAM: "rex",
      REX_BIN_DIR: "/Applications/Rex",
      PATH: "/usr/bin",
    });
    expect(env).toEqual({
      TERM: "xterm-256color",
      TERM_PROGRAM: "rex",
      REX_BIN_DIR: "/Applications/Rex",
      PATH: "/usr/bin",
    });
  });
});

describe("daemonEnv", () => {
  it("removes the pane's identity and Claude's session but keeps the Rex server", () => {
    expect(
      daemonEnv(
        {
          REX_BLOCK: "block:pane",
          REX_SESSION: "session:pane",
          REX_SERVER: "unix:///rex.sock",
          TMUX_PANE: "%1",
          CLAUDECODE: "1",
          PATH: "/usr/bin",
        },
        { REGENT_STATE_DIR: "/state" },
      ),
    ).toEqual({ REX_SERVER: "unix:///rex.sock", PATH: "/usr/bin", REGENT_STATE_DIR: "/state" });
  });
});

describe("paneEnv", () => {
  it("picks the terminal's kind, the pane variables, and every REX_*, never PATH (#497) or color controls", () => {
    expect(
      paneEnv({
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
        FORCE_COLOR: "3",
        REX_BLOCK: "block:own",
        REX_SERVER: "unix:///own",
        REX_BIN_DIR: "/rex/bin",
        TMUX_PANE: "%2",
        PATH: "/usr/bin:/bin",
        HOME: "/home/u",
      }),
    ).toEqual({
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      REX_BLOCK: "block:own",
      REX_SERVER: "unix:///own",
      REX_BIN_DIR: "/rex/bin",
      TMUX_PANE: "%2",
    });
  });
});

describe("a hook's credential", () => {
  it("never reaches the daemon's env or a launch's", () => {
    const base = { PATH: "/usr/bin", [HOOK_CREDENTIAL_VARIABLE]: "c" };
    expect(daemonEnv(base)).toEqual({ PATH: "/usr/bin" });
    expect(scrubbedEnv(base)).toEqual({ PATH: "/usr/bin" });
  });

  it("is never an agent's, even from a daemon an agent's shell started", () => {
    const daemon = { PATH: "/usr/bin", REGENT_THREAD: "t", REGENT_TOKEN: "k", TMUX_PANE: "%1" };
    expect(hookEnv(daemon, { [HOOK_CREDENTIAL_VARIABLE]: "c" })).toEqual({
      PATH: "/usr/bin",
      [HOOK_CREDENTIAL_VARIABLE]: "c",
    });
  });
});
