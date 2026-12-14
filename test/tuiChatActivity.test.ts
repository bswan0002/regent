/**
 * What Chat says a Thread is doing. The test renderer behind `renderTui` writes no caret, so the
 * working row's own frames (#885) are drawn here with the Ink that `regent tui` runs.
 */
import * as NodeEvents from "node:events";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Box, render } from "ink";
import { createElement as h } from "react";
import { waitingFor, WorkingLine } from "../src/tui/chatActivity.ts";
import { keyLine } from "../src/tui/chatFrame.ts";
import { seg } from "../src/tui/line.ts";
import { waitOutsideDaemon } from "./realWait.ts";
import { SPINNER } from "./tuiRender.ts";
import { thread } from "./tuiSample.ts";

const CARET_SHOWN = "\u001B[?25h";

it.effect("keeps the composer's caret in every frame of the spinner", () =>
  Effect.gen(function* () {
    const writes: string[] = [];
    const stdout = Object.assign(new NodeEvents.EventEmitter(), {
      columns: 40,
      rows: 5,
      isTTY: true,
      write: (text: string, flushed?: () => void) => {
        if (text) writes.push(text);
        flushed?.();
        return true;
      },
    });
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        render(
          h(
            Box,
            { height: 5 },
            h(WorkingLine, {
              width: 38,
              padding: 2,
              cursor: { x: 4, y: 3 },
            }),
          ),
          {
            stdout: stdout as unknown as NodeJS.WriteStream,
            interactive: true,
            incrementalRendering: true,
            patchConsole: false,
          },
        ),
      ),
      (app) => Effect.sync(() => app.unmount()),
    );
    const frames = () => writes.filter((write) => SPINNER.test(write));
    yield* waitOutsideDaemon("Ink writes four frames", () => frames().length >= 4);
    expect(new Set(frames().map((frame) => SPINNER.exec(frame)![0])).size).toBe(4);
    expect(frames().filter((frame) => !frame.includes(CARET_SHOWN))).toEqual([]);
  }).pipe(Effect.scoped),
);

it("waits for your answer while its Question is open, and not while it works", () => {
  const says = (state: "waiting" | "working" | "idle") =>
    waitingFor(thread("asker", { state }), true);
  expect(says("waiting")).toBe("your answer");
  expect(says("working")).toBeNull();
  expect(says("idle")).toBeNull();
});

describe("Chat's last row while the Thread waits", () => {
  const row = (width: number, now: Partial<Parameters<typeof keyLine>[1]> = {}) =>
    keyLine(width, {
      hints: [],
      newline: false,
      status: [],
      waiting: { reason: "gh pr checks 12", glyph: true },
      help: { hovered: false },
      ...now,
    })
      .line.map((part) => part.text)
      .join("");

  it("shortens the reason, then goes, before ? help does", () => {
    expect(row(40)).toBe("◐ Waiting for gh pr checks 12     ? help");
    expect(row(34)).toBe("◐ Waiting for gh pr check…  ? help");
    expect(row(31)).toBe("◐ Waiting                ? help");
    expect(row(17)).toBe("◐ Waiting  ? help");
    expect(row(16)).toBe("          ? help");
    const spoken = { waiting: { reason: "your answer", glyph: false }, help: null };
    expect(row(40, spoken)).toBe("Waiting for your answer");
    expect(row(40, { waiting: { reason: "", glyph: true } })).toBe(
      "◐ Waiting" + " ".repeat(25) + "? help",
    );
  });

  it("gives its room to errors and keys", () => {
    const keys = { hints: ["↵ answer"], waiting: { reason: "your answer", glyph: true } };
    expect(row(50, keys)).toBe("◐ Waiting for your answer  ↵ answer         ? help");
    expect(row(28, keys)).toBe("◐ Waiting  ↵ answer   ? help");
    expect(row(26, keys)).toBe("↵ answer            ? help");
    const failed = { status: [seg("× It could not be saved.", "err")] };
    expect(row(50, failed)).toBe("◐ Waiting  × It could not be saved.         ? help");
    expect(row(34, failed)).toBe("× It could not be saved.    ? help");
    expect(row(28, { newline: true })).toBe("^J newline            ? help");
  });

  it("is a muted word after the glyph Fleet gives a wait", () => {
    const { line } = keyLine(40, {
      hints: [],
      newline: false,
      status: [],
      waiting: { reason: "", glyph: true },
      help: null,
    });
    expect(line.filter((part) => part.text.trim())).toEqual([
      seg("◐", "info"),
      seg("Waiting", "muted"),
    ]);
  });
});
