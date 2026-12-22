import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";
import * as Ages from "../src/tui/age.ts";
import * as Rows from "../src/tui/rows.ts";
import { clipLine } from "../src/tui/line.ts";
import { renderTui } from "./tuiRender.ts";
import { NOW, thread } from "./tuiSample.ts";

it.effect("skips an unchanged tick, then draws only the age that crossed a minute", () =>
  Effect.gen(function* () {
    yield* Effect.acquireRelease(
      Effect.sync(() => vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })),
      () =>
        Effect.sync(() => {
          vi.useRealTimers();
          vi.restoreAllMocks();
        }),
    );
    const tree = vi.spyOn(Rows, "rowLines");
    const labels = vi.spyOn(Ages, "Age");
    let time = NOW - 5_000;
    const tick = Effect.promise(async () => {
      time += 5_000;
      await vi.advanceTimersByTimeAsync(5_000);
    });
    const tui = yield* renderTui(58, 16, { clock: { now: () => time, refreshMs: 5000 } });
    yield* tui.emit({
      loaded: true,
      threads: [
        thread("one", { request: { text: "one", minutes: 9 } }),
        thread("two", { request: { text: "two", minutes: 120 } }),
      ],
      attention: [],
    });
    // Wait for the first clock update, past the initial list measurement.
    yield* tick;
    yield* tui.renders("the first age change", () =>
      tui.lines().some((line) => line.endsWith("9m")),
    );
    expect(tui.lines().some((line) => line.endsWith("2h"))).toBe(true);
    expect(tree).toHaveBeenCalled();
    expect(labels).toHaveBeenCalled();
    tree.mockClear();
    labels.mockClear();
    const frames = tui.frames().length;
    yield* tick;
    expect(tui.frames()).toHaveLength(frames);
    expect(labels).not.toHaveBeenCalled();
    time = NOW + 55_000;
    yield* tick;
    yield* tui.renders("the two-digit age", () => tui.lines().some((line) => line.endsWith("10m")));
    expect(labels).toHaveBeenCalledTimes(1);
    expect(tree).not.toHaveBeenCalled();
    expect(tui.lines().some((line) => line.endsWith("2h"))).toBe(true);
  }).pipe(Effect.scoped),
);

it("keeps a partially clipped age within its cut on the next tick", () => {
  const age = Ages.ageSegment("2026-12-04T11:45:00Z", NOW);
  const [cut] = clipLine([age], 2, { ellipsis: true });
  expect(cut?.text).toBe("1…");
  expect(cut?.age?.(NOW + 300_000)).toBe("2…");
});
