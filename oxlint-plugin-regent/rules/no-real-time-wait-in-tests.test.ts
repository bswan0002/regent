import { TEST_FILE, TEST_HELPER_FILE, ruleTester } from "../test/ruleTester.ts";
import rule from "./no-real-time-wait-in-tests.ts";

// Anchored at both ends, so a real-clock message with the mixed-clock sentence appended does not match.
const REAL_CLOCK = /^Real-clock wait in a test\. .* not for sleeping\.$/;
const MIXED =
  /^Real-clock wait in a test\. .* not for sleeping\. `setTimeout` is wall-clock .* they never meet\.$/;
const UNDRIVEN = /^Sleeps on the TestClock never fire without `TestClock\.adjust`/;

ruleTester.run("no-real-time-wait-in-tests", rule, {
  valid: [
    {
      name: "allows TestClock-driven sleeps and timeout safety nets",
      filename: TEST_FILE,
      code: `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";
      import * as TestClock from "effect/testing/TestClock";

      it.effect("fires after a minute", () =>
        Effect.gen(function* () {
          const fiber = yield* Effect.sleep("1 minute").pipe(Effect.forkChild);
          yield* TestClock.adjust("1 minute");
          yield* fiber.await;
        }),
      );

      it.live("spawns a fixture", () => Effect.void.pipe(Effect.timeout("5 seconds")));
    `,
    },
    {
      name: "ignores sleeps inside strings and child-process script templates",
      filename: TEST_FILE,
      code: `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";

      it.live("runs a script", () =>
        Effect.sync(() => [
          "setTimeout(() => process.exit(0), 50)",
          \`await new Promise((resolve) => setTimeout(resolve, 10)); Effect.sleep(1)\`,
        ]),
      );
    `,
    },
    {
      name: "ignores shared helpers in files that drive the TestClock",
      filename: TEST_FILE,
      code: `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";
      import * as TestClock from "effect/testing/TestClock";

      const slowStep = (delay: number) =>
        Effect.gen(function* () {
          if (delay > 0) yield* Effect.sleep(delay);
        });

      it.effect("advances", () => slowStep(5).pipe(Effect.andThen(TestClock.adjust(5))));
    `,
    },
    {
      name: "ignores bare setTimeout callbacks outside promise executors",
      filename: TEST_FILE,
      code: `
      import { it } from "vitest";

      it("schedules work", () => {
        const handle = setTimeout(() => {}, 1000);
        clearTimeout(handle);
      });
    `,
    },
    {
      name: "ignores non-test files",
      filename: "src/fixture.ts",
      code: `
    import * as Effect from "effect/Effect";

    const it = { live: (_name: string, run: () => unknown) => run() };
    it.live("waits", () => Effect.sleep("1 second"));
  `,
    },
  ],
  invalid: [
    {
      name: "reports a real-clock sleep in a test helper file that drives the TestClock",
      filename: TEST_HELPER_FILE,
      code: `
      import * as Effect from "effect/Effect";
      import * as TestClock from "effect/testing/TestClock";

      export const settle = TestClock.withLive(Effect.sleep("50 millis"));
      export const step = TestClock.adjust("1 second");
    `,
      errors: [{ message: REAL_CLOCK, line: 5, column: 47 }],
    },
    {
      name: "reports Effect.sleep under it.live",
      filename: TEST_FILE,
      code: `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";

      it.live("waits", () => Effect.sleep("50 millis"));
    `,
      errors: [{ message: REAL_CLOCK, line: 5, column: 29 }],
    },
    {
      name: "reports retry schedules under curried testers",
      filename: TEST_FILE,
      code: `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";
      import * as Schedule from "effect/Schedule";

      it.live.skipIf(false)("polls", () =>
        Effect.void.pipe(Effect.retry(Schedule.spaced("10 millis"))),
      );
    `,
      errors: [{ message: REAL_CLOCK }],
    },
    {
      name: "reports Effect.delay under plain it",
      filename: TEST_FILE,
      code: `
      import { it } from "vitest";
      import * as Effect from "effect/Effect";

      it("delays", async () => {
        await Effect.runPromise(Effect.void.pipe(Effect.delay("10 millis")));
      });
    `,
      errors: [{ message: REAL_CLOCK }],
    },
    {
      name: "reports it.effect inside an excludeTestServices layer as a real-clock wait",
      filename: TEST_FILE,
      code: `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";
      import * as Layer from "effect/Layer";
      import * as TestClock from "effect/testing/TestClock";

      it.layer(Layer.empty, { excludeTestServices: true })("live services", (it) => {
        it.effect("waits", () => Effect.sleep("10 millis"));
      });

      it.effect("advances", () => TestClock.adjust(1));
    `,
      errors: [{ message: REAL_CLOCK }],
    },
    {
      name: "reports it.effect sleeps in files that never adjust the TestClock",
      filename: TEST_FILE,
      code: `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";

      it.effect("hangs", () => Effect.sleep("200 millis"));
    `,
      errors: [{ message: UNDRIVEN }],
    },
    {
      name: "reports polling helpers even when the file drives the TestClock",
      filename: TEST_FILE,
      code: `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";
      import * as TestClock from "effect/testing/TestClock";

      let ready = false;
      const waitUntilReady = Effect.gen(function* () {
        while (!ready) {
          yield* Effect.sleep("10 millis");
        }
      });

      it.effect("advances", () => TestClock.adjust(1));
      it.live("waits", () => waitUntilReady);
    `,
      errors: [{ message: REAL_CLOCK }],
    },
    {
      name: "reports promise-wrapped setTimeout in vitest tests",
      filename: TEST_FILE,
      code: `
      import { it } from "vitest";

      it.each([1])("waits %s", async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    `,
      errors: [{ message: REAL_CLOCK }],
    },
    {
      name: "reports promise-wrapped setTimeout under it.effect as a mixed clock",
      filename: TEST_FILE,
      code: `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";

      it.effect("waits", () =>
        Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 10))),
      );
    `,
      errors: [{ message: MIXED }],
    },
    {
      name: "reports TestClock sleeps when TestClock.adjust appears only in a comment",
      filename: TEST_FILE,
      code: `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";

      // Callers would normally TestClock.adjust("1 minute") here.
      const note = "TestClock.setTime";
      it.effect("hangs", () => Effect.sleep("1 minute"));
    `,
      errors: [{ message: UNDRIVEN }],
    },
    {
      name: "reports timers hidden in module-level helpers",
      filename: TEST_FILE,
      code: `
      import { setTimeout as delay } from "node:timers/promises";
      import { it } from "vitest";

      const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      const pause = () => delay(10);

      it("waits", async () => {
        await sleep(10);
        await pause();
      });
    `,
      errors: [
        { message: REAL_CLOCK, line: 5 },
        { message: REAL_CLOCK, line: 6 },
      ],
    },
    {
      name: "reports awaited timers/promises sleeps",
      filename: TEST_FILE,
      code: `
      import * as NodeTimers from "node:timers/promises";
      import { setTimeout as sleep } from "node:timers/promises";
      import { it } from "vitest";

      it("waits", async () => {
        await NodeTimers.setTimeout(10);
        await sleep(10);
      });
    `,
      errors: [
        { message: REAL_CLOCK, line: 7 },
        { message: REAL_CLOCK, line: 8 },
      ],
    },
  ],
});
