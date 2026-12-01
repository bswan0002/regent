/**
 * The opt-in contract check for Claude session birth (#11; #1, "Testing Decisions"): the real
 * CLI, Daemon, Rex, and Claude Code, on Haiku. Never run by default; run it with
 * `REGENT_LIVE=1 pnpm vp test run test/birth.live.test.ts`.
 *
 * - A Thread in a trusted folder under `~/Dev` is born in a hidden TUI, then resumes Headless on
 *   the same session. Every model request in the transcript, TUI and Agent SDK alike, has one
 *   system-prompt-and-tools shape (the turn spike's `shapeHash` check), the TUI-only tools are
 *   in it, and the transcript is one linear chain (the spikes' `chain` check).
 * - A Thread in a folder under `/private/tmp`, which Claude does not trust, falls back to born
 *   Headless and raises an Attention item.
 * - Every Rex session regent opened is gone afterwards.
 */
import { afterAll, describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Drives real processes and reads real transcripts.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { claudeTranscriptPath } from "../src/claude/ClaudeDriver.ts";
import { runCli } from "./cliProcess.ts";

const LIVE = process.env["REGENT_LIVE"] === "1";
const MODEL = "claude-haiku-5-5";
const POLL = { timeout: 120_000, interval: 500 };

const made: Array<string> = [];
const mkdir = (parent: string, prefix: string) => {
  const dir = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(parent, prefix)));
  made.push(dir);
  return dir;
};

const rexSessions = () =>
  NodeChildProcess.execFileSync("rex", ["ls"], { encoding: "utf8" })
    .split("\n")
    .map((line) => line.trim().split(/\s+/)[0] ?? "")
    .filter((label) => label.startsWith("regent-birth-"));

const fixture = () => {
  const stateDir = mkdir(NodeOS.tmpdir(), "rgl-");
  const configDir = mkdir(NodeOS.tmpdir(), "rglc-");
  NodeFS.mkdirSync(NodePath.join(configDir, "projects"));
  const env = { REGENT_STATE_DIR: stateDir, REGENT_CONFIG_DIR: configDir };
  const project = (name: string, root: string) =>
    NodeFS.writeFileSync(
      NodePath.join(configDir, "projects", `${name}.toml`),
      `root = "${root}"\n[defaults]\nharness = "claude"\nmodel = "${MODEL}"\n`,
    );
  const regent = async (...args: Array<string>) => {
    const run = await runCli([...args, "--json"], env);
    expect(run.stderr).toBe("");
    return JSON.parse(run.stdout);
  };
  return { env, project, regent };
};

describe.skipIf(!LIVE)("Claude session birth, live", () => {
  const { env, project, regent } = fixture();

  afterAll(async () => {
    await runCli(["daemon", "stop"], env);
    for (const label of rexSessions()) {
      NodeChildProcess.execFileSync("rex", ["kill", label]);
    }
    for (const dir of made) NodeFS.rmSync(dir, { recursive: true, force: true });
  });

  it("is born in a hidden TUI and resumes Headless with the TUI's prompt and tools", async () => {
    const trusted = mkdir(NodePath.join(NodeOS.homedir(), "Dev"), "regent-live-");
    project("trusted", trusted);
    const created = await regent("new", "--project", "trusted", "Reply with just: born");
    const ref = `trusted/${created.name}`;
    await expect.poll(async () => (await regent("show", ref)).lease, POLL).toBeNull();
    const born = await regent("show", ref);
    expect(born.recentTurns).toMatchObject([{ status: "completed", origin: "regent" }]);
    const session: string = born.session.current;

    await regent("send", ref, "What exactly did you reply last time? Answer in one word.");
    await expect.poll(async () => (await regent("show", ref)).recentTurns.length, POLL).toBe(2);
    await expect
      .poll(async () => (await regent("show", ref)).recentTurns[0].status, POLL)
      .toBe("completed");
    const resumed = await regent("show", ref);
    expect(resumed.session.current).toBe(session);
    expect(resumed.lease).toMatchObject({ holder: "headless" });

    const rows = NodeFS.readFileSync(claudeTranscriptPath({}, trusted, session), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const requests = rows.filter((row) => row.type === "api-request");
    expect(new Set(requests.map((row) => row.querySource))).toEqual(
      new Set(["repl_main_thread", "sdk"]),
    );
    expect(new Set(requests.map((row) => row.shapeHash)).size).toBe(1);
    const shape = rows.find((row) => row.type === "api-request-shape");
    const tools = shape.shape.tools.map((tool: { name: string }) => tool.name);
    expect(tools).toEqual(expect.arrayContaining(["Artifact", "SendFeedback"]));
    const linked = rows.filter((row) => row.uuid !== undefined);
    const parents = linked.map((row) => row.parentUuid ?? null);
    expect(parents.filter((parent) => parent === null)).toHaveLength(1);
    expect(new Set(parents).size).toBe(parents.length);
    expect(rexSessions()).toEqual([]);
  });

  it("falls back to born Headless in a folder Claude does not trust", async () => {
    const untrusted = mkdir("/private/tmp", "regent-live-untrusted-");
    project("untrusted", untrusted);
    const created = await regent("new", "--project", "untrusted", "Reply with just: headless");
    const ref = `untrusted/${created.name}`;
    await expect
      .poll(async () => (await regent("show", ref)).recentTurns[0]?.status, POLL)
      .toBe("completed");
    const items = (await regent("attention")).items;
    expect(items).toMatchObject([{ kind: "birth-fallback", thread: ref }]);
    expect(rexSessions()).toEqual([]);
  });
});
