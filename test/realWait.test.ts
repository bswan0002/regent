/**
 * The real-time waits for work outside the daemon (realWait.ts).
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { readOutsideDaemon, waitOutsideDaemon } from "./realWait.ts";

describe("readOutsideDaemon", () => {
  it.effect("reads again until the value passes, and returns that value", () =>
    Effect.gen(function* () {
      let reads = 0;
      const read = Effect.sync(() => ++reads);
      expect(yield* readOutsideDaemon("the third read", read, (n) => n === 3)).toBe(3);
      expect(reads).toBe(3);
    }),
  );

  it.effect("dies naming its reason when the value never passes", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        readOutsideDaemon("the value turns true", Effect.succeed(false), (value) => value, {
          timeoutMs: 20,
        }),
      );
      expect(String(exit)).toContain("Timed out waiting until the value turns true");
    }),
  );

  it.effect("fails with the read's own error", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        readOutsideDaemon("never", Effect.fail("read failed" as const), () => true),
      );
      expect(error).toBe("read failed");
    }),
  );
});

describe("waitOutsideDaemon", () => {
  it.live("waits on the real clock when no TestClock is installed", () =>
    Effect.gen(function* () {
      let checks = 0;
      yield* waitOutsideDaemon("the third check", () => ++checks === 3);
      expect(checks).toBe(3);
    }),
  );
});
