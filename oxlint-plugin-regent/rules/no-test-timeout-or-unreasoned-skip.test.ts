import { ruleTester } from "../test/ruleTester.ts";
import rule from "./no-test-timeout-or-unreasoned-skip.ts";

const TEST_FILE = "fixture.test.ts";
const LIVE_FILE = "Provider.live.test.ts";
const TIMEOUT = /^Per-test timeouts and retries .* the project timeout is the ceiling\./;
const SKIP = /^A skipped test needs a tracking issue .*`\/\/ quarantine: #1234 <why>`/;

ruleTester.run("no-test-timeout-or-unreasoned-skip", rule, {
  valid: [
    {
      name: "allows tests without overrides, conditional skips, and waitFor timeouts",
      filename: TEST_FILE,
      code: `
      import { describe, it, vi } from "vitest";

      describe.skipIf(process.env.CI)("suite", () => {
        it.runIf(true)("runs", async () => {
          await vi.waitFor(() => {}, { timeout: 10_000 });
        });
        it.each([1, 2])("handles %s", (value) => {});
      });
      vi.setConfig({ restoreMocks: true });
    `,
    },
    {
      name: "allows a skip with a quarantine issue or a GitHub issue URL",
      filename: TEST_FILE,
      code: `
      import { describe, it } from "vitest";

      // quarantine: #1234 flakes on Windows until the pty fix lands
      it.skip("pending", () => {});

      // https://github.com/pingdotgg/t3code/issues/42
      describe.only("focused", () => {});
    `,
    },
    {
      name: "allows a computed skip option, which is a platform gate like skipIf",
      filename: TEST_FILE,
      code: `
      import { it } from "vitest";
      const windowsHost = process.platform === "win32";
      it.each([{ name: "a" }])("x $name", { skip: windowsHost }, () => {});
    `,
    },
    {
      name: "allows timeouts in opt-in live provider suites",
      filename: LIVE_FILE,
      code: `
    import { it } from "@effect/vitest";
    import * as Effect from "effect/Effect";

    it.live("real turn", () => Effect.void, 360_000);
  `,
    },
    {
      name: "ignores non-test files",
      filename: "src/fixture.ts",
      code: `
    const it = (_name: string, _fn: () => void, _ms: number) => {};
    it("x", () => {}, 1_000);
  `,
    },
  ],
  invalid: [
    {
      name: "reports a numeric timeout on it.effect",
      filename: TEST_FILE,
      code: `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";

      it.effect("slow", () => Effect.void, 20_000);
    `,
      errors: [{ message: TIMEOUT }],
    },
    {
      name: "reports a timeout through .each and .skipIf chains",
      filename: TEST_FILE,
      code: `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";

      it.live.skipIf(false)("slow", () => Effect.void, 5_000);
      it.effect.each([1])("case %s", () => Effect.void, { timeout: 1_000 });
    `,
      errors: [
        { message: TIMEOUT, line: 5 },
        { message: TIMEOUT, line: 6 },
      ],
    },
    {
      name: "reports retry options, options-first timeouts, and hook timeouts",
      filename: TEST_FILE,
      code: `
      import { beforeAll, describe, it } from "vitest";

      describe("suite", () => {
        beforeAll(() => {}, 60_000);
        it("flaky", () => {}, { retry: 3 });
        it("slow", { timeout: 30_000 }, () => {});
      });
    `,
      errors: [
        { message: TIMEOUT, line: 5 },
        { message: TIMEOUT, line: 6 },
        { message: TIMEOUT, line: 7 },
      ],
    },
    {
      name: "reports vi.setConfig timeouts",
      filename: TEST_FILE,
      code: `
      import { vi } from "vitest";

      vi.setConfig({ testTimeout: 30_000 });
    `,
      errors: [{ message: TIMEOUT }],
    },
    {
      name: "reports a skip whose comment has no issue",
      filename: TEST_FILE,
      code: `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";

      // flaky, will fix later
      it.effect.skip("pending", () => Effect.void);
    `,
      errors: [{ message: SKIP }],
    },
    {
      name: "reports todo, only, and the x/f aliases",
      filename: TEST_FILE,
      code: `
      import { describe, it, test } from "vitest";

      test.todo("later");
      describe.only("focused", () => {});
      xit("disabled", () => {});
      fdescribe("focused", () => {});
    `,
      errors: [
        { message: SKIP, line: 4 },
        { message: SKIP, line: 5 },
        { message: SKIP, line: 6 },
        { message: SKIP, line: 7 },
      ],
    },
    {
      name: "flags an options-object timeout when the callback is a reference",
      filename: TEST_FILE,
      code: `
      import { it } from "vitest";
      const run = async () => {};
      it("slow", { timeout: 30_000 }, run);
    `,
      errors: [{ message: TIMEOUT }],
    },
    {
      name: "flags the suite alias and option-object skips",
      filename: TEST_FILE,
      code: `
      import { suite, test } from "vitest";
      suite.skip("later", () => {});
    `,
      errors: [{ message: SKIP }],
    },
    {
      name: "flags a skip option without a quarantine issue",
      filename: TEST_FILE,
      code: `
      import { test } from "vitest";
      test("later", { skip: true }, () => {});
    `,
      errors: [{ message: SKIP }],
    },
    {
      name: "flags a bracket-access skip without a quarantine issue",
      filename: TEST_FILE,
      code: `
      import { it } from "vitest";
      it["skip"]("later", () => {});
    `,
      errors: [{ message: SKIP }],
    },
    {
      name: "still flags an option-object skip in a live file",
      filename: LIVE_FILE,
      code: `
    import { it } from "vitest";
    it("later", { skip: true }, () => {});
  `,
      errors: [{ message: SKIP }],
    },
  ],
});
