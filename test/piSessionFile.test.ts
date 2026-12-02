/**
 * Where regent puts the session file of a pi Thread born in its TUI (#215): where pi itself would
 * put a new session for the same launch, so `pi -r` lists it and `/new` follows it.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Writes pi settings files into a temp dir.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "@effect/vitest";
import { newPiSessionFile } from "../src/pi/sessionFile.ts";

const AT = Date.parse("2026-12-01T09:08:07.654Z");
const ID = "0b6e5a8e-5f0c-4d0e-9a4e-2f1d3c4b5a69";
const FILE = `2026-12-01T09-08-07-654Z_${ID}.jsonl`;

let temp: string | undefined;
const tempDir = () => {
  temp ??= NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "regent-pi-session-"));
  return temp;
};
afterEach(() => {
  if (temp !== undefined) NodeFS.rmSync(temp, { recursive: true, force: true });
  temp = undefined;
});

const writeSettings = (dir: string, settings: Record<string, unknown>) => {
  NodeFS.mkdirSync(dir, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(dir, "settings.json"), JSON.stringify(settings));
};

describe("a new pi session file", () => {
  it("is in pi's directory for the cwd, named as pi names one", () => {
    const home = tempDir();
    expect(
      newPiSessionFile({
        id: ID,
        at: AT,
        cwd: "/Users/ben/Dev/my.app",
        env: { HOME: home },
        launchArgs: [],
      }),
    ).toBe(NodePath.join(home, ".pi/agent/sessions/--Users-ben-Dev-my.app--", FILE));
  });

  it("follows PI_CODING_AGENT_DIR, and --agent-dir over it", () => {
    const home = tempDir();
    const cwd = "/work/app";
    const base = { id: ID, at: AT, cwd };
    expect(
      newPiSessionFile({
        ...base,
        env: { HOME: home, PI_CODING_AGENT_DIR: "~/agent" },
        launchArgs: [],
      }),
    ).toBe(NodePath.join(home, "agent/sessions/--work-app--", FILE));
    expect(
      newPiSessionFile({
        ...base,
        env: { HOME: home, PI_CODING_AGENT_DIR: "~/agent" },
        launchArgs: ["--agent-dir", "other"],
      }),
    ).toBe(NodePath.join(cwd, "other/sessions/--work-app--", FILE));
  });

  it("takes --session-dir, then PI_CODING_AGENT_SESSION_DIR, then pi's settings", () => {
    const home = tempDir();
    const cwd = NodePath.join(home, "project");
    const agentDir = NodePath.join(home, ".pi/agent");
    writeSettings(agentDir, { sessionDir: "~/global-sessions" });
    const base = { id: ID, at: AT, cwd };
    expect(newPiSessionFile({ ...base, env: { HOME: home }, launchArgs: [] })).toBe(
      NodePath.join(home, "global-sessions", FILE),
    );
    // The project's settings override the global ones, as pi merges them.
    writeSettings(NodePath.join(cwd, ".pi"), { sessionDir: "sessions-here" });
    expect(newPiSessionFile({ ...base, env: { HOME: home }, launchArgs: [] })).toBe(
      NodePath.join(cwd, "sessions-here", FILE),
    );
    // An empty one clears the global one, as pi's merge does.
    writeSettings(NodePath.join(cwd, ".pi"), { sessionDir: "" });
    expect(newPiSessionFile({ ...base, env: { HOME: home }, launchArgs: [] })).toBe(
      NodePath.join(agentDir, "sessions", `--${cwd.slice(1).replace(/\//g, "-")}--`, FILE),
    );
    const env = { HOME: home, PI_CODING_AGENT_SESSION_DIR: "~/env-sessions" };
    expect(newPiSessionFile({ ...base, env, launchArgs: [] })).toBe(
      NodePath.join(home, "env-sessions", FILE),
    );
    expect(
      newPiSessionFile({ ...base, env, launchArgs: ["--verbose", "--session-dir", "/flag"] }),
    ).toBe(NodePath.join("/flag", FILE));
  });

  it("ignores settings pi could not read", () => {
    const home = tempDir();
    const agentDir = NodePath.join(home, ".pi/agent");
    NodeFS.mkdirSync(agentDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(agentDir, "settings.json"), "{ not json");
    expect(
      newPiSessionFile({ id: ID, at: AT, cwd: "/work/app", env: { HOME: home }, launchArgs: [] }),
    ).toBe(NodePath.join(agentDir, "sessions/--work-app--", FILE));
  });
});
