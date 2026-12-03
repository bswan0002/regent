import { ruleTester } from "../test/ruleTester.ts";
import rule from "./no-em-dash-copy.ts";

const EM_DASH = /^No em dashes in product copy\./;

ruleTester.run("no-em-dash-copy", rule, {
  valid: [
    {
      name: "allows em dashes in comments and regex literals",
      code: `
      // Parses titles like "Issue — Browser".
      const title = /^ [–—-] \\S/u;
    `,
    },
    {
      name: "allows hyphens and en dashes",
      code: `const label = "Refresh failed - retry 1–2";`,
    },
  ],
  invalid: [
    {
      name: "reports a string literal",
      code: `const label = "Refresh failed — retry";`,
      errors: [{ message: EM_DASH, line: 1, column: 14 }],
    },
    {
      name: "reports a template literal",
      code: "const label = `${name} — ${kind}`;",
      errors: [{ message: EM_DASH }],
    },
    {
      name: "reports JSX text",
      filename: "src/cli/Example.tsx",
      code: `const node = <p>Run a prompt — on an interval</p>;`,
      errors: [{ message: EM_DASH }],
    },
  ],
});
