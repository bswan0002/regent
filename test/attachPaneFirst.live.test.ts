/**
 * Attaching a Thread mid tool call opens its pane at once, and the pane says what it waits for
 * (#501): the real CLI, daemon, Rex, and Claude Code. Opt-in:
 * `REGENT_LIVE=1 vp test run test/attachPaneFirst.live.test.ts`.
 *
 * Each case starts a headless turn on a shell command that sleeps, and attaches while it runs.
 * Not `sleep` itself: Claude Code refuses a long foreground `sleep` and asks for a background run. The yield waits
 * for the tool call to end, and gives up waiting after 30 s (`Interrupter.ts`), so each case acts
 * well inside that.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Drives real processes and a real Rex session.
import * as NodeChildProcess from "node:child_process";
import * as NodePerfHooks from "node:perf_hooks";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { BUILD_VERSION } from "../src/protocol.ts";
import { BIN } from "./cliProcess.ts";
import {
  CLAUDE_MODEL,
  CLEANUP_TIMEOUT,
  LIVE,
  type LiveFixture,
  makeLiveFixture,
  POLL,
  rex,
} from "./liveFixture.ts";

/** Faster than POLL: the pane's wait lasts seconds, and the yield gives up after 30 s. */
const QUICK = { timeout: 20_000, interval: 200 };

interface SessionView {
  readonly windows: ReadonlyArray<{
    readonly window_id: string;
    readonly label: string;
    readonly layers: ReadonlyArray<{
      readonly blocks: ReadonlyArray<{ readonly block_id: string }>;
    }>;
  }>;
}

describe.skipIf(!LIVE)("attaching a Thread mid tool call, live", () => {
  let live: LiveFixture;
  beforeAll(() => {
    live = makeLiveFixture("panefirst");
    live.project("claude", { harness: "claude", model: CLAUDE_MODEL });
  });
  afterAll(() => live?.cleanup(), CLEANUP_TIMEOUT);

  /** The tool call peek's snapshot shows running in the Thread's headless turn. */
  const runningTool = (ref: string) =>
    new Promise<string | undefined>((resolve, reject) => {
      const peek = NodeChildProcess.spawn(process.execPath, [BIN, "peek", ref, "--json"], {
        env: {
          ...process.env,
          REGENT_THREAD: "",
          REGENT_TOKEN: "",
          REGENT_STATE_DIR: live.stateDir,
          REGENT_CONFIG_DIR: live.configDir,
          REGENT_BUILD: BUILD_VERSION,
        },
        stdio: ["ignore", "pipe", "ignore"],
      });
      let buffer = "";
      peek.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        buffer += chunk;
        const newline = buffer.indexOf("\n");
        if (newline === -1) return;
        // The peek this test started, by its handle.
        peek.kill();
        resolve(JSON.parse(buffer.slice(0, newline)).tool?.summary);
      });
      peek.once("error", reject);
    });

  /** The command a Thread's turn runs: it sleeps `seconds`. */
  const sleepCommand = (seconds: number) => `python3 -c 'import time; time.sleep(${seconds})'`;

  /** A new Thread whose headless turn is running `sleepCommand(seconds)` in its shell. */
  const sleeping = async (seconds: number) => {
    const created = await live.regent("new", "--project", "claude");
    const ref = `claude/${created.name}`;
    await live.regent(
      "send",
      ref,
      `Use your Bash tool to run exactly \`${sleepCommand(seconds)}\` in the foreground, with no other command and no timeout argument. Then reply "slept".`,
    );
    await expect
      .poll(async () => (await runningTool(ref)) ?? "", POLL)
      .toContain(`time.sleep(${seconds})`);
    const turn = await live.latestTurn(ref);
    expect(turn.status).toBe("open");
    return { ref, name: created.name as string, turn: turn.id as string };
  };

  /** The block of the Rex tab the default layout opened for the Thread, once there is one. */
  const paneOf = async (name: string) => {
    let pane: { window: string; block: string } | undefined;
    await expect
      .poll(() => {
        const view = JSON.parse(
          rex("api", "call", "-s", live.rexSession, "session.view"),
        ) as SessionView;
        const window = view.windows.find((candidate) => candidate.label === name);
        const block = window?.layers[0]?.blocks[0]?.block_id;
        pane =
          window === undefined || block === undefined
            ? undefined
            : { window: window.window_id, block };
        return pane !== undefined;
      }, QUICK)
      .toBe(true);
    return pane!;
  };

  /** Text with no whitespace: the pane wraps its hint wherever it is narrow. */
  const squeezed = (text: string) => text.replace(/\s+/g, "");

  /** The pane's screen, squeezed. */
  const screen = (block: string) => squeezed(rex("capture", "-s", block, "-b", block, "--trim"));

  /** Attaches, and waits for the pane to show the wait for the running command. */
  const attachWaiting = async (ref: string, name: string) => {
    const start = NodePerfHooks.performance.now();
    expect(await live.regent("attach", ref)).toMatchObject({ outcome: "attaching", midTurn: true });
    const pane = await paneOf(name);
    // The pane fits the status line to its width, so the command may be shortened.
    await expect
      .poll(() => screen(pane.block), QUICK)
      .toContain(squeezed(`Waiting for ${ref}'s current command to finish: python3`));
    expect(screen(pane.block)).toContain(
      squeezed(
        `Ctrl-C: stop the command now and open. Close this pane: cancel, and ${ref} keeps working headless.`,
      ),
    );
    // The layout ran before the handoff: the headless process still holds the Thread.
    expect((await live.show(ref)).attach.status).toBe("handoff");
    return { pane, start };
  };

  it("shows the wait in its pane, and Ctrl-C there opens the TUI without waiting for the command", async () => {
    const { ref, name, turn } = await sleeping(120);
    const { pane, start } = await attachWaiting(ref, name);

    rex("send-key", "-s", pane.block, "-b", pane.block, "ctrl+c");
    await expect.poll(() => screen(pane.block), QUICK).toMatch(/turnnow…|ClaudeCode/);
    const attached = await live.attached(ref);
    const elapsed = Math.round(NodePerfHooks.performance.now() - start);
    // @effect-diagnostics-next-line globalConsole:off -- The measured time, for the run's reader.
    console.info(`#501 Ctrl-C: the TUI ran ${elapsed} ms after the attach`);
    // The sleep would have taken 120 s; the yield's own give-up, 30 s.
    expect(elapsed).toBeLessThan(30_000);
    expect(attached.attach.block).toBe(pane.block);
    // Ctrl-C stopped the turn, which continues in the TUI.
    expect(
      attached.recentTurns.find((candidate: { id: string }) => candidate.id === turn),
    ).toMatchObject({ status: "interrupted" });

    await live.regent("detach", ref);
    await expect.poll(async () => (await live.show(ref)).mode, POLL).toBe("headless");
  }, 300_000);

  it("leaves the Thread headless when its waiting pane closes, and its turn runs on", async () => {
    const { ref, name, turn } = await sleeping(25);
    const { pane } = await attachWaiting(ref, name);

    // `window close` frees the tab at once, so its programs are hung up.
    rex("window", "close", "-s", live.rexSession, pane.window);
    await expect.poll(async () => (await live.show(ref)).attach, QUICK).toBeNull();
    expect((await live.show(ref)).mode).toBe("headless");

    // The sleep ends on its own, and so does its turn: nothing stopped it.
    const ended = await live.turnEnded(ref, undefined);
    expect(ended).toMatchObject({ id: turn, status: "completed" });
  }, 300_000);
});
