/** What `regent attach --here` prints while it waits for the handoff (#501). */
import { describe, expect, it } from "@effect/vitest";
import {
  describeTool,
  elapsed,
  followPeek,
  hintLine,
  initialWait,
  makeWaitingPane,
  statusLine,
} from "../src/attach/waitingPane.ts";

const THREAD = "regent/skills-fork";

/** A pane writing to a string, as a terminal (`isTTY`) or a pipe. */
const paneOn = (isTTY: boolean, now = 0) => {
  let written = "";
  const pane = makeWaitingPane({ write: (text) => (written += text), isTTY }, THREAD, now);
  return {
    pane,
    get written() {
      return written;
    },
  };
};

const snapshot = (turnState: "idle" | "working", tool?: { summary: string; startedAt: number }) =>
  ({
    type: "snapshot",
    thread: THREAD,
    turnState,
    pid: 4242,
    inbox: [],
    ...(tool === undefined
      ? {}
      : { tool: { tool: "Bash", ...tool, summary: JSON.stringify({ command: tool.summary }) } }),
  }) as const;

describe("the waiting pane", () => {
  it("says only that it opens an idle Thread", () => {
    const out = paneOn(false);
    out.pane.update((wait) => followPeek(wait, snapshot("idle"), 10), 10);
    expect(out.written).toBe(`Opening ${THREAD}…\n`);
  });

  it("shows the running command with its time, and what Ctrl-C and closing do", () => {
    const out = paneOn(false, 1_000);
    const tool = { summary: "gh run watch 47390980498 --interval 30", startedAt: 0 };
    out.pane.update((wait) => followPeek(wait, snapshot("working", tool), 1_000), 1_000);
    // Its time moves on, but a pipe gets a line only when the sentence changes.
    out.pane.render(72_000);
    expect(out.written).toBe(
      [
        `Opening ${THREAD}…`,
        hintLine(THREAD),
        `Waiting for ${THREAD}'s current command to finish: gh run watch 47390980498 --interval 30 (1s)`,
        "",
      ].join("\n"),
    );
    expect(hintLine(THREAD)).toBe(
      `Ctrl-C: stop the command now and open. Close this pane: cancel, and ${THREAD} keeps working headless.`,
    );
  });

  it("keeps a terminal's status line current in place", () => {
    const out = paneOn(true, 0);
    const tool = { summary: "gh run watch 47390980498", startedAt: 0 };
    out.pane.update((wait) => followPeek(wait, snapshot("working", tool), 1_000), 1_000);
    out.pane.render(72_000);
    out.pane.close();
    expect(out.written).toBe(
      `Opening ${THREAD}…\n${hintLine(THREAD)}\n` +
        `Waiting for ${THREAD}'s current command to finish: gh run watch 47390980498 (1s)` +
        `\r\u001b[KWaiting for ${THREAD}'s current command to finish: gh run watch 47390980498 (1m 12s)\n`,
    );
  });

  it("follows the tool calls as they start and end, and says when Ctrl-C stops the turn", () => {
    let wait = followPeek(initialWait(THREAD, 0), snapshot("working"), 0);
    expect(statusLine(wait, 5_000).text).toBe(
      `Waiting for ${THREAD} to finish its current step (5s)`,
    );
    wait = followPeek(
      wait,
      { type: "activity", kind: "tool-started", tool: "bash", summary: '{"command":"sleep 600"}' },
      6_000,
    );
    expect(statusLine(wait, 9_000).text).toBe(
      `Waiting for ${THREAD}'s current command to finish: sleep 600 (3s)`,
    );
    wait = { ...wait, hurried: true };
    expect(statusLine(wait, 9_000).text).toBe(`Stopping ${THREAD}'s turn now…`);
    wait = followPeek(wait, { type: "turn-ended", at: "2026-12-04T10:00:00Z" }, 10_000);
    expect(statusLine(wait, 10_000).text).toBe(`Opening ${THREAD}…`);
  });

  it("fits a terminal's status line to its width, keeping the command's time in view", () => {
    let written = "";
    const pane = makeWaitingPane(
      { write: (text) => (written += text), isTTY: true, columns: () => 90 },
      THREAD,
      0,
    );
    const tool = { summary: "python3 -c 'import time; time.sleep(120)'", startedAt: 0 };
    pane.update((wait) => followPeek(wait, snapshot("working", tool), 3_000), 3_000);
    const status = written.split("\n").at(-1)!;
    expect(status.length).toBeLessThan(90);
    expect(status).toMatch(
      /^Waiting for regent\/skills-fork's current command to finish: .*… \(3s\)$/,
    );
  });

  it("writes nothing once the terminal has hung up", () => {
    const out = paneOn(true);
    out.pane.hangUp();
    out.pane.update((wait) => followPeek(wait, snapshot("working"), 1_000), 1_000);
    out.pane.close();
    expect(out.written).toBe(`Opening ${THREAD}…`);
  });

  it("cuts a long command to one line", () => {
    const wait = followPeek(
      initialWait(THREAD, 0),
      snapshot("working", { summary: `bash -lc '${"x".repeat(200)}'\n  && done`, startedAt: 0 }),
      0,
    );
    const { text } = statusLine(wait, 0);
    expect(text).not.toContain("\n");
    expect(text).toMatch(/… \(0s\)$/);
  });

  it("names a shell command as itself, and another tool by its name and input", () => {
    expect(
      describeTool("Bash", '{"command":"gh run watch 1 --interval 30","timeout":600000}'),
    ).toBe("gh run watch 1 --interval 30");
    // A driver cuts the input to 200 characters, so it may not parse.
    expect(describeTool("bash", '{"command":"echo \\"hi\\" && sleep 6')).toBe(
      'echo "hi" && sleep 6',
    );
    expect(describeTool("Read", '{"file_path":"/tmp/a.ts"}')).toBe(
      'Read {"file_path":"/tmp/a.ts"}',
    );
  });

  it("counts minutes and seconds", () => {
    expect(elapsed(12_400)).toBe("12s");
    expect(elapsed(72_000)).toBe("1m 12s");
  });
});
