import { describe, expect, it } from "vite-plus/test";
import { scrubbedEnv } from "../src/env.ts";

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
});
