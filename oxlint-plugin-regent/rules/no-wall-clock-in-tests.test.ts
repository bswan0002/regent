import { ruleTester } from "../test/ruleTester.ts";
import rule from "./no-wall-clock-in-tests.ts";

const TEST_FILE = "fixture.test.ts";
const WALL_CLOCK = /^Wall-clock reading in a test;/;

ruleTester.run("no-wall-clock-in-tests", rule, {
  valid: [
    {
      name: "ignores a computed member with a variable key",
      filename: TEST_FILE,
      code: `
      import { it } from "vitest";
      it("parses", () => {
        const now = "parse";
        const parsed = Date[now]("2026-01-01");
        const literal = Date["parse"]("2026-01-01");
      });
    `,
    },
    {
      name: "allows fixed dates and readings that seed mocks",
      filename: TEST_FILE,
      code: `
      import { vi } from "vitest";

      const epoch = new Date("2026-01-01T00:00:00.000Z");
      export const later = new Date(epoch.getTime() + 1_000);
      vi.setSystemTime(new Date());
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5_000);
      const clock = vi.fn(() => performance.now());
      clock.mockImplementation(() => Number(process.hrtime.bigint()));
      vi.mock("./clock", () => ({ now: () => Date.now() }));
    `,
    },
    {
      name: "ignores non-test files",
      filename: "src/fixture.ts",
      code: `
    export const now = Date.now();
  `,
    },
  ],
  invalid: [
    {
      name: "reports elapsed-time measurement",
      filename: TEST_FILE,
      code: `
      const startedAt = performance.now();
      const elapsed = performance.now() - startedAt;
      if (elapsed > 10_000) throw new Error("slow");
    `,
      errors: [
        { message: WALL_CLOCK, line: 2 },
        { message: WALL_CLOCK, line: 3 },
      ],
    },
    {
      name: "reports Date.now fixtures",
      filename: TEST_FILE,
      code: `
      export const session = { expiresAt: Date.now() + 60_000 };
    `,
      errors: [{ message: WALL_CLOCK }],
    },
    {
      name: "reports new Date() with no arguments",
      filename: TEST_FILE,
      code: `
      export const createdAt = new Date().toISOString();
    `,
      errors: [{ message: WALL_CLOCK }],
    },
    {
      name: "reports process.hrtime and process.hrtime.bigint",
      filename: TEST_FILE,
      code: `
      export const a = process.hrtime();
      export const b = process.hrtime.bigint();
    `,
      errors: [
        { message: WALL_CLOCK, line: 2 },
        { message: WALL_CLOCK, line: 3 },
      ],
    },
    {
      name: "reports a reading outside the mock's arguments",
      filename: TEST_FILE,
      code: `
      import { vi } from "vitest";

      const mock = vi.fn();
      mock.mockReturnValue(1);
      export const now = Date.now();
    `,
      errors: [{ message: WALL_CLOCK, line: 6 }],
    },
  ],
});
