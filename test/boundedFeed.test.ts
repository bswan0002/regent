/** The bounded buffer between a live stream and a slow socket reader. */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { bounded } from "../src/daemon/boundedFeed.ts";

describe("bounded feed", () => {
  it.effect("passes everything through to a reader that keeps up", () =>
    Effect.gen(function* () {
      const feed = yield* bounded(Stream.make(1, 2, 3), 10);
      expect(yield* Stream.runCollect(feed)).toEqual([1, 2, 3]);
    }).pipe(Effect.scoped),
  );

  it.effect("drops what a slow reader cannot hold, and says how much in its place", () =>
    Effect.gen(function* () {
      // The reader has not started when all ten arrive, so only three fit.
      const feed = yield* bounded(Stream.range(1, 10), 3);
      yield* Effect.yieldNow;
      expect(yield* Stream.runCollect(feed)).toEqual([1, 2, 3, { type: "dropped", count: 7 }]);
    }).pipe(Effect.scoped),
  );

  it.live("puts the marker where the gap is and carries on after it", () =>
    Effect.gen(function* () {
      const source = Stream.range(1, 6).pipe(
        // oxlint-disable-next-line regent/no-real-time-wait-in-tests -- the source's real pause is the gap under test: the reader drains during it.
        Stream.tap((n) => (n === 5 ? Effect.sleep("10 millis") : Effect.void)),
      );
      // 1-3 fit and 4 is dropped before the reader starts; the pause lets it drain.
      const feed = yield* bounded(source, 3);
      yield* Effect.yieldNow;
      expect(yield* Stream.runCollect(feed)).toEqual([
        1,
        2,
        3,
        { type: "dropped", count: 1 },
        5,
        6,
      ]);
    }).pipe(Effect.scoped),
  );
});
