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
      reminders: true,
      newline: false,
      status: [],
      waiting: { reason: "gh pr checks 12", glyph: true },
      hovered: false,
      ...now,
    })
      .line.map((part) => part.text)
      .join("");

  it("shortens the reason, then goes, before the palette's hint does", () => {
    expect(row(49)).toBe("◐ Waiting for gh pr checks 12     ctrl+p commands");
    expect(row(43)).toBe("◐ Waiting for gh pr check…  ctrl+p commands");
    expect(row(40)).toBe("◐ Waiting                ctrl+p commands");
    expect(row(26)).toBe("◐ Waiting  ctrl+p commands");
    expect(row(25)).toBe("          ctrl+p commands");
    // Then the hint keeps its key alone.
    expect(row(14)).toBe("        ctrl+p");
    const spoken = { waiting: { reason: "your answer", glyph: false } };
    expect(row(40, spoken)).toBe("Waiting for your answer  ctrl+p commands");
  });

  it("gives its room to errors and keys", () => {
    const keys = { hints: ["↵ answer"], waiting: { reason: "your answer", glyph: true } };
    expect(row(59, keys)).toBe("◐ Waiting for your answer  ↵ answer         ctrl+p commands");
    expect(row(37, keys)).toBe("◐ Waiting  ↵ answer   ctrl+p commands");
    expect(row(26, keys)).toBe("↵ answer   ctrl+p commands");
    expect(row(20, keys)).toBe("↵ answer      ctrl+p");
    expect(row(14, keys)).toBe("↵ answer");
    const failed = { status: [seg("× It could not be saved.", "err")] };
    expect(row(59, failed)).toBe("◐ Waiting  × It could not be saved.         ctrl+p commands");
    expect(row(43, failed)).toBe("× It could not be saved.    ctrl+p commands");
    expect(row(34, failed)).toBe("× It could not be saved.    ctrl+p");
    expect(row(28, { newline: true })).toBe("^J newline   ctrl+p commands");
  });

  it("is a muted word after the glyph Fleet gives a wait", () => {
    const { line } = keyLine(40, {
      hints: [],
      reminders: true,
      newline: false,
      status: [],
      waiting: { reason: "", glyph: true },
      hovered: false,
    });
    expect(line.filter((part) => part.text.trim()).slice(0, 2)).toEqual([
      seg("◐", "info"),
      seg("Waiting", "muted"),
    ]);
  });
});
