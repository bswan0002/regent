/**
 * Account keys (#421): each Harness's registry entry names the Account a launch bills to, from
 * its config directory, normalized, and for pi its model provider.
 */
// @effect-diagnostics nodeBuiltinImport:off -- A real symlink, to show one directory is one Account.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { CLAUDE_HARNESS } from "../src/claude/harness.ts";
import { CODEX_HARNESS } from "../src/codex/harness.ts";
import { makePiHarness } from "../src/pi/harness.ts";

const HOME = "/nowhere/home";
const launch = (env: Record<string, string> = {}, launchArgs: Array<string> = [], model = "m") => ({
  env: { HOME, ...env },
  launchArgs,
  model,
});

describe("Account keys", () => {
  it("are Claude's and Codex's config directory, by default under the home directory", () => {
    expect(CLAUDE_HARNESS.account(launch())).toBe("claude:/nowhere/home/.claude");
    expect(CLAUDE_HARNESS.account(launch({ CLAUDE_CONFIG_DIR: "~/work-claude/" }))).toBe(
      "claude:/nowhere/home/work-claude",
    );
    expect(CODEX_HARNESS.account(launch())).toBe("codex:/nowhere/home/.codex");
    expect(CODEX_HARNESS.account(launch({ CODEX_HOME: "/srv/codex" }))).toBe("codex:/srv/codex");
  });

  it("name one directory one Account, however it is spelled", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rg-account-"));
    try {
      const real = NodePath.join(dir, "real");
      NodeFS.mkdirSync(real);
      NodeFS.symlinkSync(real, NodePath.join(dir, "link"));
      expect(
        CLAUDE_HARNESS.account(launch({ CLAUDE_CONFIG_DIR: NodePath.join(dir, "link") })),
      ).toBe(CLAUDE_HARNESS.account(launch({ CLAUDE_CONFIG_DIR: `${real}/` })));
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("are pi's agent directory and the provider of its model", () => {
    const pi = makePiHarness({ extensionPath: null });
    expect(pi.account(launch({}, [], "anthropic/claude-opus-5-5"))).toBe(
      "pi:/nowhere/home/.pi/agent:anthropic",
    );
    expect(pi.account(launch({ PI_CODING_AGENT_DIR: "/srv/pi" }, [], "openai/gpt"))).toBe(
      "pi:/srv/pi:openai",
    );
    expect(
      pi.account(
        launch({ PI_CODING_AGENT_DIR: "/srv/pi" }, ["--agent-dir", "/srv/flag"], "openai/gpt"),
      ),
    ).toBe("pi:/srv/flag:openai");
    expect(pi.account({ ...launch(), model: null })).toBe("pi:/nowhere/home/.pi/agent:");
  });
});
