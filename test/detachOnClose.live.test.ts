/**
 * Closing an attached TUI's tab in the Rex app detaches its Thread within seconds (#493), for
 * each harness: the real CLI, daemon, Rex, and TUIs. Opt-in:
 * `REGENT_LIVE=1 vp test run test/detachOnClose.live.test.ts`. The Codex case runs only where
 * `attachCodex.live.test.ts` runs, in its trusted workspace.
 *
 * The Rex app closes a tab so that the close can be undone: Rex keeps the tab's programs running,
 * out of every window, for about a minute, and hangs them up only when it frees them
 * (`client.undo_close`). `rex window close` frees them at once, so it cannot show this. The test
 * closes the tab as the app does, from a client attached to the session that sends `undoable`
 * and stays connected: a client that leaves frees what it holds.
 *
 * The bound: the daemon's watch asks Rex about the block every 2 s and closes a TUI whose block
 * is closed, as `regent detach` does, and the TUI exits on that hangup within a second (pi,
 * Claude Code, and Codex alike). An attach in that gap exits non-zero and says why.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Drives real processes and a real Rex session.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodePerfHooks from "node:perf_hooks";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { BUILD_VERSION } from "../src/protocol.ts";
import { runCli } from "./cliProcess.ts";
import {
  CLAUDE_MODEL,
  CLEANUP_TIMEOUT,
  LIVE,
  type LiveFixture,
  makeLiveFixture,
  piDefaultModel,
  POLL,
  rex,
} from "./liveFixture.ts";

/** How long a closed tab's Thread may stay attached: two watch runs, and the TUI's exit. */
const DETACH_BOUND_MS = 6_000;

const CODEX_WORKSPACE =
  process.env["REGENT_LIVE_CODEX_WORKSPACE"] ??
  NodePath.join(NodeOS.homedir(), "Dev", ".regent-live-codex");
const CODEX_MODEL = "gpt-6-luna@low";

const screen = (block: string) => rex("capture", "-s", block, "-b", block, "--trim");

/**
 * Closes the block's tab as the Rex app does, from a client attached to its session, which holds
 * the tab's programs until `release` ends the client.
 */
const closeAsTheApp = (block: string) => {
  const place = JSON.parse(rex("block", "inspect", "-s", block, block, "--json")) as {
    session_id: string;
    block: { window_id: string };
  };
  const client = NodeChildProcess.spawn(
    "rex",
    [
      "do",
      "-s",
      place.session_id,
      "-e",
      `rex.call("session.attach", { session_id = "${place.session_id}" })
       rex.call("session.close_window", { session_id = "${place.session_id}", window_id = "${place.block.window_id}", undoable = true })
       print("closed")
       rex.sleep(120)`,
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  const closed = new Promise<void>((resolve, reject) => {
    client.stdout.setEncoding("utf8").on("data", (text: string) => {
      if (text.includes("closed")) resolve();
    });
    client.once("exit", (code) => reject(new Error(`rex do exited with code ${code}`)));
  });
  // The client this test started, by the pid it captured.
  return { closed, release: () => client.kill() };
};

describe.skipIf(!LIVE)("closing an attached TUI's tab in the Rex app, live", () => {
  let live: LiveFixture;
  beforeAll(() => {
    live = makeLiveFixture("close");
  });
  afterAll(() => live?.cleanup(), CLEANUP_TIMEOUT);

  /** `regent attach`, as the band runs it: its exit code and what it printed. */
  const attachOnce = (ref: string) =>
    runCli(["attach", ref], {
      REGENT_STATE_DIR: live.stateDir,
      REGENT_CONFIG_DIR: live.configDir,
      REGENT_BUILD: BUILD_VERSION,
    });

  const project = (harness: "pi" | "claude" | "codex") => {
    if (harness === "pi") return live.project(harness, { harness, model: piDefaultModel() });
    if (harness === "claude") return live.project(harness, { harness, model: CLAUDE_MODEL });
    // Codex asks to trust each new folder, and only the user may answer (`attachCodex.live.test.ts`).
    live.origin();
    NodeFS.writeFileSync(
      NodePath.join(live.configDir, "projects", "codex.toml"),
      `root = "${NodeFS.realpathSync(CODEX_WORKSPACE)}"\nrex_session = "${live.rexSession}"\n[defaults]\nharness = "codex"\nmodel = "${CODEX_MODEL}"\n`,
    );
  };

  /** Attaches a new Thread and waits for its TUI. */
  const attached = async (harness: "pi" | "claude" | "codex") => {
    project(harness);
    const created = await live.regent("new", "--project", harness, "--attach");
    const ref = `${harness}/${created.name}`;
    if (harness !== "codex") return { ref, block: (await live.attached(ref)).attach.block };
    await expect.poll(async () => (await live.show(ref)).attach?.status, POLL).toBe("running");
    const block: string = (await live.show(ref)).attach.block;
    // Codex may ask to review the user's changed hooks; the answer writes no trust.
    await expect
      .poll(() => {
        const text = screen(block);
        if (text.includes("Continue without trusting")) rex("send", "-s", block, "-b", block, "3");
        return text.includes("? for shortcuts");
      }, POLL)
      .toBe(true);
    return { ref, block };
  };

  const cases = [
    { harness: "pi", runs: true },
    { harness: "claude", runs: true },
    { harness: "codex", runs: NodeFS.existsSync(CODEX_WORKSPACE) },
  ] as const;

  for (const { harness, runs } of cases) {
    it.skipIf(!runs)(
      `${harness}: the Thread is headless within ${DETACH_BOUND_MS} ms, and an attach meanwhile says why`,
      async () => {
        const { ref, block } = await attached(harness);
        const tab = closeAsTheApp(block);
        try {
          await tab.closed;
          const start = NodePerfHooks.performance.now();
          const during = await attachOnce(ref);
          if (during.code === 0) {
            // The Thread was already headless: the attach opened it again.
            expect(during.stdout).toMatch(/^Attaching /);
          } else {
            expect(during.stderr).toMatch(/which was closed.*run regent attach again then/);
          }
          await expect
            .poll(async () => (await live.show(ref)).mode, {
              timeout: DETACH_BOUND_MS,
              interval: 100,
            })
            .toBe(during.code === 0 ? "attached" : "headless");
          const elapsed = Math.round(NodePerfHooks.performance.now() - start);
          // @effect-diagnostics-next-line globalConsole:off -- The measured time, for the run's reader.
          console.info(
            `#493 ${harness}: headless ${elapsed} ms after the close; an attach meanwhile exited ${during.code}`,
          );
          if (during.code !== 0) {
            expect((await live.show(ref)).attach).toBeNull();
            // Headless now, so the same attach opens it.
            expect(await live.regent("attach", ref)).toMatchObject({ outcome: "attaching" });
            await live.regent("detach", ref);
            await expect.poll(async () => (await live.show(ref)).mode, POLL).toBe("headless");
          }
        } finally {
          tab.release();
        }
      },
      300_000,
    );
  }
});
