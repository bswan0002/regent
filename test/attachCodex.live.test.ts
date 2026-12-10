/**
 * The opt-in contract check for Codex attach and detach (#60, ADR-0012): the real CLI, daemon,
 * Rex, and Codex CLI, on `gpt-6-luna` at low effort. Never run by default; run it with
 * `REGENT_LIVE=1 vp test run test/attachCodex.live.test.ts`.
 *
 * - `regent create --attach` starts the Thread's app-server and opens `codex resume --remote` on it
 *   in the project's Rex session.
 * - A Message sent with `regent send` runs headless on the shared app-server, and its turn shows
 *   in the TUI.
 * - A prompt typed in the TUI counts as the user's; their Esc records an interrupted turn. The project
 *   runs in `manual`, so that turn waits on the user's approval in the TUI until their Esc.
 * - `/quit` detaches it; the app-server keeps running, and the next Message runs headless on it.
 * - The daemon, its app-server, and the Rex session it used are stopped afterwards. The Rex
 *   session closes even when the run is stopped first (`rexScratch.ts`, #358).
 *
 * The workspace is one fixed folder, `~/Dev/.regent-live-codex` (or `$REGENT_LIVE_CODEX_WORKSPACE`),
 * emptied before each run and kept after it. Codex asks to trust each new folder, and only the user
 * may answer that, once, so runs never add trust entries to `~/.codex/config.toml`. Plain `codex`
 * doesn't ask in a folder outside git; the TUI asks only as a client of an app-server, as attach
 * runs it: `codex app-server --listen unix://<sock>`, then `codex --remote unix://<sock> -C <folder>`. The test is skipped while the folder does not exist, and
 * fails rather than answer a trust dialog. A launch may also ask to review the user's changed hooks
 * (Codex spike, Q2 #9); the test answers "Continue without trusting", so it writes no hook trust.
 */
import { afterAll, describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Drives real processes and a real Rex session.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { BUILD_VERSION } from "../src/protocol.ts";
import { runCli } from "./cliProcess.ts";
import { CLEANUP_TIMEOUT, outsideTerminalEnv } from "./liveFixture.ts";
import { newScratchRexSession, rex, rexSessionIds, type ScratchRexSession } from "./rexScratch.ts";

const WORKSPACE =
  process.env["REGENT_LIVE_CODEX_WORKSPACE"] ??
  NodePath.join(NodeOS.homedir(), "Dev", ".regent-live-codex");
const LIVE = process.env["REGENT_LIVE"] === "1" && NodeFS.existsSync(WORKSPACE);
const MODEL = "gpt-6-luna";
const POLL = { timeout: 120_000, interval: 500 };

const made: Array<string> = [];
const mkdir = (parent: string, prefix: string) => {
  const dir = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(parent, prefix)));
  made.push(dir);
  return dir;
};

/** Types a line into a Rex block, as the user does. A block id names its session too. */
const type = (block: string, text: string) => {
  rex("send", "-s", block, "-b", block, text);
  // A paste and its Enter in one write read as a multi-line paste.
  NodeChildProcess.execFileSync("sleep", ["0.5"]);
  rex("send-key", "-s", block, "-b", block, "Enter");
};

const screen = (block: string) => rex("capture", "-s", block, "-b", block, "--trim");

/** Whether a process with this pid runs. */
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe.skipIf(!LIVE)("Codex attach and detach, live", () => {
  const stateDir = mkdir(NodeOS.tmpdir(), "rgx-");
  const configDir = mkdir(NodeOS.tmpdir(), "rgxc-");
  const rexSession = `regent-codex-live-${process.pid}`;
  // Started as from outside a terminal, and pinned to this run's build, as `liveFixture.ts` does
  // (#556, #193).
  const env = {
    ...outsideTerminalEnv(),
    REGENT_STATE_DIR: stateDir,
    REGENT_CONFIG_DIR: configDir,
    REGENT_BUILD: BUILD_VERSION,
  };
  const regent = async (...args: Array<string>) => {
    const run = await runCli([...args, "--json"], env, undefined, { inherit: false });
    expect(run.stderr).toBe("");
    return JSON.parse(run.stdout);
  };
  const show = (ref: string) => regent("show", ref);
  let appServer: number | undefined;
  /** Closes when this process exits, if `afterAll` does not close it first (#358). */
  let session: ScratchRexSession | undefined;

  afterAll(async () => {
    await runCli(["daemon", "stop"], env, undefined, { inherit: false });
    try {
      if (appServer !== undefined && alive(appServer)) process.kill(-appServer, "SIGKILL");
    } catch {
      // Not a group leader, or already gone.
    }
    for (const dir of made) NodeFS.rmSync(dir, { recursive: true, force: true });
    // Last, so a failure here leaves no other step undone. By the id it recorded, never by
    // label or pattern.
    if (session !== undefined && rexSessionIds().includes(session.id)) rex("kill", session.id);
  }, CLEANUP_TIMEOUT);

  /** Waits for the TUI's composer, answering the hooks review on the way. */
  const tuiReady = async (block: string) => {
    await expect
      .poll(() => {
        const text = screen(block);
        if (text.includes("Continue without trusting")) {
          rex("send", "-s", block, "-b", block, "3");
          return false;
        }
        if (text.includes("Trust this folder?")) {
          throw new Error(
            `Codex does not trust ${WORKSPACE}: trust it once in \`codex --remote\` on an app-server (see this file's header).`,
          );
        }
        return text.includes("? for shortcuts");
      }, POLL)
      .toBe(true);
  };

  it("joins the running app-server, shares its turns, and detaches leaving it running", async () => {
    const workspace = NodeFS.realpathSync(WORKSPACE);
    for (const entry of NodeFS.readdirSync(workspace)) {
      NodeFS.rmSync(NodePath.join(workspace, entry), { recursive: true, force: true });
    }
    NodeFS.mkdirSync(NodePath.join(configDir, "projects"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(configDir, "projects", "live.toml"),
      `root = "${workspace}"\nrex_session = "${rexSession}"\n[defaults]\nharness = "codex"\nmodel = "${MODEL}"\neffort = "low"\npermission_mode = "manual"\n`,
    );
    session = newScratchRexSession(rexSession, ["--cwd", workspace]);

    const created = await regent("create", "--project", "live", "--attach");
    expect(created.attached).toMatchObject({ outcome: "attaching" });
    const ref = `live:${created.thread.name}`;
    await expect.poll(async () => (await show(ref)).attach?.status, POLL).toBe("running");
    const attached = await show(ref);
    expect(attached.attach).toMatchObject({ shared: true });
    expect(attached.lease).toMatchObject({ holder: "headless" });
    appServer = attached.lease.pid as number;
    const block: string = attached.attach.block;
    await tuiReady(block);

    // A Message runs headless on the shared app-server, and its turn shows in the TUI.
    const sent = await regent("send", ref, "Reply with just: PONG-HEADLESS");
    expect(sent.outcome).toBe("woke");
    await expect.poll(async () => (await show(ref)).recentTurns[0]?.status, POLL).toBe("completed");
    expect((await show(ref)).recentTurns[0]).toMatchObject({ origin: "regent" });
    await expect.poll(() => screen(block).includes("PONG-HEADLESS"), POLL).toBe(true);

    // The user types in the TUI.
    type(block, "Reply with just: TYPED-IN-TUI");
    await expect.poll(async () => (await show(ref)).recentTurns.length, POLL).toBe(2);
    await expect.poll(async () => (await show(ref)).recentTurns[0].status, POLL).toBe("completed");
    const typed = await show(ref);
    expect(typed.recentTurns[0]).toMatchObject({ origin: "human" });
    expect(typed.wakeBudgetLeft).toBe(typed.wakeBudget);

    // The user's Esc stops their turn. The turn waits on their approval in the TUI, so it cannot end
    // before their Esc lands: a turn of streamed text can, as the model may decline a long reply
    // in a second (#106). Esc there aborts the turn before the command starts, so nothing of it
    // is left running.
    type(block, "Run the shell command `sleep 30`, then reply with just: SLEPT.");
    await expect.poll(async () => (await show(ref)).recentTurns.length, POLL).toBe(3);
    await expect.poll(() => screen(block).includes("Would you like to run"), POLL).toBe(true);
    await expect.poll(async () => (await show(ref)).turnState, POLL).toBe("working");
    rex("send-key", "-s", block, "-b", block, "Escape");
    await expect
      .poll(async () => (await show(ref)).recentTurns[0].status, POLL)
      .toBe("interrupted");
    expect((await show(ref)).recentTurns[0]).toMatchObject({ origin: "human" });

    // /quit detaches it; the app-server keeps running and its lease.
    type(block, "/quit");
    await expect.poll(async () => (await show(ref)).mode, POLL).toBe("headless");
    const detached = await show(ref);
    expect(detached.lease).toMatchObject({ holder: "headless", pid: appServer });
    expect(alive(appServer)).toBe(true);

    // The next Message runs headless on the same app-server and session.
    await regent("send", ref, "What did you reply to the first message? Reply with just that.");
    await expect.poll(async () => (await show(ref)).recentTurns.length, POLL).toBe(4);
    await expect.poll(async () => (await show(ref)).recentTurns[0].status, POLL).toBe("completed");
    const resumed = await show(ref);
    expect(resumed.session.current).toBe(attached.session.current);
    expect(resumed.lease).toMatchObject({ pid: appServer });
    expect(resumed.recentTurns[0].finalText).toContain("PONG-HEADLESS");
  }, 600_000);
});
