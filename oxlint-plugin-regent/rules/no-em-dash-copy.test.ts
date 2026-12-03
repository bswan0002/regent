import { ruleTester } from "../test/ruleTester.ts";
import rule from "./no-em-dash-copy.ts";

const EM_DASH = /^No em dashes in product copy\./;
const SOURCE_FILE = "src/cli/Example.tsx";

ruleTester.run("no-em-dash-copy", rule, {
  valid: [
    {
      name: "allows em dashes in comments and regex literals",
      filename: SOURCE_FILE,
      code: `
      // Parses titles like "Issue — Browser".
      const title = /^ [–—-] \\S/u;
    `,
    },
    {
      name: "allows hyphens and en dashes",
      filename: SOURCE_FILE,
      code: `const label = "Refresh failed - retry 1–2";`,
    },
  ],
  invalid: [
    {
      name: "reports a string literal",
      filename: SOURCE_FILE,
      code: `const label = "Refresh failed — retry";`,
      errors: [{ message: EM_DASH, line: 1, column: 14 }],
    },
    {
      name: "reports a template literal",
      filename: SOURCE_FILE,
      code: "const label = `${name} — ${kind}`;",
      errors: [{ message: EM_DASH }],
    },
    {
      name: "reports JSX text",
      filename: SOURCE_FILE,
      code: `const node = <p>Run a prompt — on an interval</p>;`,
      errors: [{ message: EM_DASH }],
    },
  ],
});
