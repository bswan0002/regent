/**
 * The activity row's own frames (#885), as a terminal gets them. The test renderer behind
 * `renderTui` writes no caret, so this draws the row with the Ink that `regent tui` runs.
 */
import * as NodeEvents from "node:events";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Box, render } from "ink";
import { createElement as h } from "react";
import { ActivityLine, activityOf } from "../src/tui/chatActivity.ts";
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
            h(ActivityLine, {
              activity: { spins: true, text: "Working" },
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

it("waits for your answer while its Question is open, and still says when it works", () => {
  const says = (state: "waiting" | "working" | "idle") =>
    activityOf(thread("asker", { state }), true)?.text;
  expect(says("waiting")).toBe("Waiting for your answer");
  expect(says("working")).toBe("Working");
  expect(says("idle")).toBeUndefined();
});
