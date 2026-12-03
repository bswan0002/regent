import { TEST_FILE, TEST_HELPER_FILE, ruleTester } from "../test/ruleTester.ts";
import rule from "./no-polling-loop-in-tests.ts";

const POLLING = /^Polling loop in a test\..*Await the `Deferred`/;

ruleTester.run("no-polling-loop-in-tests", rule, {
  valid: [
    {
      name: "allows a fixed-count flush followed by unrelated error handling",
      filename: TEST_FILE,
      code: `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";
      it.effect("flushes", () =>
        Effect.gen(function* () {
          for (let i = 0; i < 3; i++) yield* Effect.yieldNow;
          if (!ready()) return yield* Effect.die("not ready");
        }),
      );
    `,
    },
    {
      name: "allows a fixed-N flush with a literal bound",
      filename: TEST_FILE,
      code: `
      import * as Effect from "effect/Effect";

      export const flush = Effect.gen(function* () {
        for (let i = 0; i < 3; i++) yield* Effect.yieldNow;
      });
    `,
    },
    {
      name: "allows a fixed-N while flush with a counter bound",
      filename: TEST_FILE,
      code: `
      import * as Effect from "effect/Effect";

      export const flush = Effect.gen(function* () {
        let i = 0;
        while (i < 3) {
          yield* Effect.yieldNow;
          i++;
        }
      });
    `,
    },
    {
      name: "allows a fixed-N do-while flush against a named bound",
      filename: TEST_FILE,
      code: `
      import * as Effect from "effect/Effect";

      export const flush = (turns: number) =>
        Effect.gen(function* () {
          let i = 0;
          do {
            yield* Effect.yieldNow;
            i += 1;
          } while (i < turns);
        });
    `,
    },
    {
      name: "allows a loop that takes from a queue",
      filename: TEST_FILE,
      code: `
      import * as Effect from "effect/Effect";
      import * as Queue from "effect/Queue";

      export const until = (events: Queue.Queue<number>) =>
        Effect.gen(function* () {
          while (true) {
            const event = yield* Queue.take(events);
            if (event > 2) return event;
          }
        });
    `,
    },
    {
      name: "ignores waits inside nested callbacks",
      filename: TEST_FILE,
      code: `
      import * as Effect from "effect/Effect";

      export const run = (items: ReadonlyArray<number>, done: () => boolean) =>
        Effect.gen(function* () {
          for (let i = 0; i < items.length; i++) {
            if (done()) return;
            yield* Effect.forkChild(Effect.gen(function* () {
              yield* Effect.yieldNow;
            }));
          }
        });
    `,
    },
    {
      name: "ignores the programs tests spawn from test/fixtures",
      filename: "test/fixtures/fake-harness.ts",
      code: `
    export const waitFor = async (done: () => boolean) => {
      while (!done()) await Promise.resolve();
    };
  `,
    },
    {
      name: "ignores non-test files",
      filename: "src/fixture.ts",
      code: `
    export const waitFor = async (done: () => boolean) => {
      while (!done()) await Promise.resolve();
    };
  `,
    },
  ],
  invalid: [
    {
      name: "reports a poll in a test helper file that yields a named real-time pause",
      filename: TEST_HELPER_FILE,
      code: `
      import * as Effect from "effect/Effect";
      import * as TestClock from "effect/testing/TestClock";

      export const waitFor = (check: () => boolean) =>
        Effect.gen(function* () {
          while (!check()) {
            yield* pause;
          }
        });

      const pause = TestClock.withLive(Effect.sleep("5 millis"));
    `,
      errors: [{ message: POLLING, line: 7, column: 10 }],
    },
    {
      name: "reports a poll that calls a function bound to a sleep",
      filename: TEST_FILE,
      code: `
      import * as Effect from "effect/Effect";

      const pause = (ms: number) => Effect.sleep(ms);
      export const waitFor = (check: () => boolean) =>
        Effect.gen(function* () {
          while (!check()) yield* pause(5);
        });
    `,
      errors: [{ message: POLLING, line: 7, column: 10 }],
    },
    {
      name: "reports a budgeted yieldNow poll that dies after the loop",
      filename: TEST_FILE,
      code: `
      import * as Effect from "effect/Effect";

      export const awaitUntil = (predicate: () => boolean) =>
        Effect.gen(function* () {
          for (let attempt = 0; attempt < 5000; attempt++) {
            if (predicate()) return;
            yield* Effect.yieldNow;
          }
          return yield* Effect.die("Timed out");
        });
    `,
      errors: [{ message: POLLING, line: 6, column: 10 }],
    },
    {
      name: "reports a while loop spinning on a predicate",
      filename: TEST_FILE,
      code: `
      import * as Effect from "effect/Effect";

      export const wait = (turns: Array<number>) =>
        Effect.gen(function* () {
          while (turns.length === 0) yield* Effect.yieldNow;
        });
    `,
      errors: [{ message: POLLING }],
    },
    {
      name: "reports a while loop bounded by a length predicate",
      filename: TEST_FILE,
      code: `
      import * as Effect from "effect/Effect";

      export const wait = (events: Array<number>) =>
        Effect.gen(function* () {
          while (events.length < 1) yield* Effect.yieldNow;
        });
    `,
      errors: [{ message: POLLING }],
    },
    {
      name: "reports a comparison against an identifier the loop never advances",
      filename: TEST_FILE,
      code: `
      import * as Effect from "effect/Effect";

      export const wait = (state: { count: number }) =>
        Effect.gen(function* () {
          let seen = state.count;
          while (seen < 3) {
            yield* Effect.yieldNow;
            seen = state.count;
          }
        });
    `,
      errors: [{ message: POLLING }],
    },
    {
      name: "reports a for loop bounded by a length predicate",
      filename: TEST_FILE,
      code: `
      import * as Effect from "effect/Effect";

      export const wait = (events: Array<number>) =>
        Effect.gen(function* () {
          for (; events.length < 1; ) yield* Effect.yieldNow;
        });
    `,
      errors: [{ message: POLLING }],
    },
    {
      name: "reports a sleep poll with a counter bound and an early return",
      filename: TEST_FILE,
      code: `
      import * as Effect from "effect/Effect";

      export const waitFor = (done: () => boolean) =>
        Effect.gen(function* () {
          for (let attempt = 0; attempt < 240; attempt += 1) {
            if (done()) return;
            yield* Effect.sleep("500 millis");
          }
        });
    `,
      errors: [{ message: POLLING }],
    },
    {
      name: "reports a microtask poll keyed on the loop condition",
      filename: TEST_FILE,
      code: `
      import * as Effect from "effect/Effect";

      export const settle = function* (until: () => boolean) {
        for (let attempt = 0; attempt < 30 && !until(); attempt++) {
          yield* Effect.promise(() => Promise.resolve());
        }
      };
    `,
      errors: [{ message: POLLING }],
    },
    {
      name: "reports an awaited setTimeout poll",
      filename: TEST_FILE,
      code: `
      export const waitFor = async (done: () => boolean) => {
        do {
          await new Promise((resolve) => setTimeout(resolve, 10));
        } while (!done());
      };
    `,
      errors: [{ message: POLLING }],
    },
    {
      name: "reports an awaited Promise.resolve poll that breaks",
      filename: TEST_FILE,
      code: `
      export const waitFor = async (done: () => boolean) => {
        while (true) {
          if (done()) break;
          await Promise.resolve();
        }
      };
    `,
      errors: [{ message: POLLING }],
    },
  ],
});
