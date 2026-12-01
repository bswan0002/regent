/**
 * The opt-in contract check for Claude Attach and Detach (#10; #1, "Testing Decisions"): the real
 * CLI, Daemon, Rex, Claude Code, and the installed regent plugin, on Haiku. Never run by default;
 * run it with `REGENT_LIVE=1 pnpm vp test run test/attach.live.test.ts`. It needs `regent doctor`
 * to pass (the plugin installed, and the channel allow-listed).
 *
 * - `regent new --attach` births a Thread in a TUI in the Project's Rex session.
 * - A Message sent with `regent send` wakes the idle TUI through the channel.
 * - A prompt typed in the TUI counts as Ben's.
 * - `/exit` Detaches it; the next Message resumes the same session Headless, and the transcript
 *   is one linear chain (the spikes' `chain` check).
 * - Closing the Rex window mid-turn Detaches it, and it continues Headless.
 * - The Rex session it used is killed afterwards.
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

const rex = (...args: Array<string>) =>
  NodeChildProcess.execFileSync("rex", args, { encoding: "utf8" });

/** Types a line into a Rex block, as Ben does. A block id names its session too. */
const type = (block: string, text: string) => {
  rex("send", "-s", block, "-b", block, text);
  // A paste and its Enter in one write read as a multi-line paste.
  NodeChildProcess.execFileSync("sleep", ["0.5"]);
  rex("send-key", "-s", block, "-b", block, "Enter");
};

describe.skipIf(!LIVE)("Claude Attach and Detach, live", () => {
  const stateDir = mkdir(NodeOS.tmpdir(), "rgl-");
  const configDir = mkdir(NodeOS.tmpdir(), "rglc-");
  const rexSession = `regent-attach-live-${process.pid}`;
  const env = { REGENT_STATE_DIR: stateDir, REGENT_CONFIG_DIR: configDir };
  const regent = async (...args: Array<string>) => {
    const run = await runCli([...args, "--json"], env);
    expect(run.stderr).toBe("");
    return JSON.parse(run.stdout);
  };
  const show = (ref: string) => regent("show", ref);

  afterAll(async () => {
    await runCli(["daemon", "stop"], env);
    try {
      rex("kill", rexSession);
    } catch {
      // Already gone.
    }
    for (const dir of made) {
      NodeFS.rmSync(dir, { recursive: true, force: true });
      // Claude Code's transcripts of the run.
      NodeFS.rmSync(NodePath.dirname(claudeTranscriptPath({}, dir, "x")), {
        recursive: true,
        force: true,
      });
    }
  });

  it("is born in an Attached TUI, woken by the channel, and Detaches to Headless", async () => {
    const trusted = mkdir(NodePath.join(NodeOS.homedir(), "Dev"), "regent-live-");
    NodeFS.mkdirSync(NodePath.join(configDir, "projects"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(configDir, "projects", "live.toml"),
      `root = "${trusted}"\nrex_session = "${rexSession}"\n[defaults]\nharness = "claude"\nmodel = "${MODEL}"\n`,
    );
    rex("new", rexSession, "--cwd", trusted);

    const created = await regent("new", "--project", "live", "--attach");
    expect(created.attach).toMatchObject({ outcome: "attaching" });
    const ref = `live/${created.name}`;
    await expect.poll(async () => (await show(ref)).attach?.adapter ?? false, POLL).toBe(true);
    const attached = await show(ref);
    const session: string = attached.session.current;
    const block: string = attached.attach.block;

    // The channel wakes the idle TUI.
    const sent = await regent("send", ref, "Reply with just: pong");
    expect(sent.outcome).toBe("woke");
    await expect.poll(async () => (await show(ref)).recentTurns[0]?.status, POLL).toBe("completed");
    expect((await show(ref)).recentTurns[0]).toMatchObject({ origin: "regent" });
    expect((await show(ref)).recentMessages[0]).toMatchObject({ status: "delivered" });

    // Ben types in the TUI.
    type(block, "Reply with just: typed");
    await expect.poll(async () => (await show(ref)).recentTurns.length, POLL).toBe(2);
    await expect.poll(async () => (await show(ref)).recentTurns[0].status, POLL).toBe("completed");
    expect((await show(ref)).recentTurns[0]).toMatchObject({ origin: "ben" });

    // /exit Detaches it, idle.
    type(block, "/exit");
    await expect.poll(async () => (await show(ref)).mode, POLL).toBe("headless");
    expect((await show(ref)).turnState).toBe("idle");

    // Headless resumes the same session.
    await regent("send", ref, "What did you reply last time? One word.");
    await expect.poll(async () => (await show(ref)).recentTurns.length, POLL).toBe(3);
    await expect.poll(async () => (await show(ref)).recentTurns[0].status, POLL).toBe("completed");
    const resumed = await show(ref);
    expect(resumed.session.current).toBe(session);

    // Attach again, and close the window mid-turn: it continues Headless.
    expect(await regent("attach", ref)).toMatchObject({ outcome: "attaching" });
    await expect.poll(async () => (await show(ref)).attach?.adapter ?? false, POLL).toBe(true);
    const again: string = (await show(ref)).attach.block;
    type(again, "Count from 1 to 400, one number per line, in plain text. Do not use any tools.");
    await expect.poll(async () => (await show(ref)).turnState, POLL).toBe("working");
    // Closing the Rex window hangs up the TUI and its wrapper (#9).
    rex("window", "close", "-s", rexSession, created.name);
    await expect.poll(async () => (await show(ref)).mode, POLL).toBe("headless");
    await expect
      .poll(async () => (await show(ref)).recentTurns[0]?.origin, POLL)
      .toBe("continuation");

    const rows = NodeFS.readFileSync(claudeTranscriptPath({}, trusted, session), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const linked = rows.filter((row) => row.uuid !== undefined && row.isSidechain !== true);
    const parents = linked.map((row) => row.parentUuid ?? null);
    expect(parents.filter((parent) => parent === null)).toHaveLength(1);
    expect(new Set(parents).size).toBe(parents.length);
  }, 600_000);
});
