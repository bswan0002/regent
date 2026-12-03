import { ruleTester } from "../test/ruleTester.ts";
import rule from "./no-manual-effect-runtime-in-tests.ts";

const TEST_FILE = "fixture.test.ts";
const runnerMessage = (runner: string) =>
  `Do not use ${runner} in tests. Use @effect/vitest with it.effect(...) and test layers instead.`;

const RUNTIME_METHODS = [
  "runCallback",
  "runCallbackWith",
  "runFork",
  "runForkWith",
  "runPromise",
  "runPromiseExit",
  "runPromiseExitWith",
  "runPromiseWith",
  "runSync",
  "runSyncExit",
  "runSyncExitWith",
  "runSyncWith",
] as const;

ruleTester.run("no-manual-effect-runtime-in-tests", rule, {
  valid: [
    {
      name: "allows @effect/vitest effect tests",
      filename: TEST_FILE,
      code: `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";

      it.effect("runs an Effect", () => Effect.succeed("ok"));
    `,
    },
    {
      name: "allows production runtime boundaries",
      filename: "src/fixture.ts",
      code: `
    import * as Effect from "effect/Effect";

    export const main = () => Effect.runPromise(Effect.void);
  `,
    },
    {
      name: "allows occurrences up to the maxOccurrences ceiling",
      filename: TEST_FILE,
      options: [{ maxOccurrences: 2 }],
      code: `
      import * as Effect from "effect/Effect";

      test("first", () => Effect.runSync(Effect.void));
      test("second", () => Effect.runSync(Effect.void));
    `,
    },
  ],
  invalid: [
    ...RUNTIME_METHODS.map((method) => ({
      name: `reports Effect.${method}`,
      filename: TEST_FILE,
      code: `
        import * as Effect from "effect/Effect";

        test("runs an Effect", () => {
          Effect.${method}(Effect.succeed("ok"));
        });
      `,
      errors: [{ message: runnerMessage(`Effect.${method}`) }],
    })),
    {
      name: "reports ManagedRuntime.make",
      filename: TEST_FILE,
      code: `
      import * as Layer from "effect/Layer";
      import * as ManagedRuntime from "effect/ManagedRuntime";

      test("makes a runtime", () => {
        ManagedRuntime.make(Layer.empty);
      });
    `,
      errors: [{ message: runnerMessage("ManagedRuntime.make") }],
    },
    {
      name: "reports occurrences beyond the maxOccurrences ceiling",
      filename: TEST_FILE,
      options: [{ maxOccurrences: 2 }],
      code: `
      import * as Effect from "effect/Effect";

      test("first", () => Effect.runSync(Effect.void));
      test("second", () => Effect.runSync(Effect.void));
      test("third", () => Effect.runSync(Effect.void));
    `,
      errors: [{ message: runnerMessage("Effect.runSync"), line: 6 }],
    },
  ],
});
