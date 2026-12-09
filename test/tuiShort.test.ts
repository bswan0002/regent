/**
 * `regent tui` in a pane shrunk to a few rows or columns (#802): every size from one row
 * up draws, in either view and under help, with the selection below the first row and the pointer
 * over the screen, and the app never loops on its own state ("Too many re-renders").
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { KEYS, renderTui } from "./tuiRender.ts";
import { SAMPLE } from "./tuiSample.ts";

describe("regent tui in a short pane", () => {
  it.effect("draws every height from one row up, at any width, without throwing", () =>
    Effect.gen(function* () {
      const tui = yield* renderTui(100, 30);
      yield* tui.emit(SAMPLE);
      // A selection below the first row, so the list has to scroll to keep it in sight.
      yield* tui.select("tui-design");
      for (const screen of ["fleet", "inbox", "help"] as const) {
        if (screen === "inbox") yield* tui.press(KEYS.tab);
        if (screen === "help") yield* tui.press("?");
        for (const columns of [100, 40, 12, 3, 1]) {
          for (let rows = 12; rows >= 1; rows--) {
            const drawn = tui.frames().length;
            yield* tui.resize(columns, rows);
            yield* tui.renders(`a frame at ${columns}x${rows}`, () => tui.frames().length > drawn);
            yield* tui.move(1, rows);
            yield* tui.press(KEYS.down);
          }
        }
        yield* tui.resize(100, 30);
        if (screen === "help") yield* tui.press("?");
      }
      // Still running: a crashed app draws nothing more.
      yield* tui.press("j");
      yield* tui.renders("the tree again", () => tui.selectedLine() !== undefined);
      expect(tui.frames().filter((frame) => frame.includes("ERROR"))).toEqual([]);
    }),
  );
});
