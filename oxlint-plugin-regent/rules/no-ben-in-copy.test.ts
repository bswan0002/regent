import { ruleTester } from "../test/ruleTester.ts";
import rule from "./no-ben-in-copy.ts";

const NAMES_BEN = /^Copy never names Ben \(#140\)\./;
const SOURCE_FILE = "src/adapters/Example.ts";

ruleTester.run("no-ben-in-copy", rule, {
  valid: [
    {
      name: "allows the stored id, ids built from it, comments, and SQL",
      filename: SOURCE_FILE,
      code: `
      // Ben reads this in his Inbox.
      const sender = "ben";
      const kind = "message-to-ben";
      const cause = \`message-to-ben:\${id}\`;
      const rows = sql\`SELECT * FROM messages WHERE sender = 'ben' AND body <> ''\`;
    `,
    },
    {
      name: "allows other words with ben in them",
      filename: SOURCE_FILE,
      code: `const note = "Benches are benign.";`,
    },
  ],
  invalid: [
    {
      name: "reports a string that names Ben",
      filename: SOURCE_FILE,
      code: `const note = "Ask Ben first.";`,
      errors: [{ message: NAMES_BEN, line: 1, column: 13 }],
    },
    {
      name: "reports the old address in prose",
      filename: SOURCE_FILE,
      code: `const note = 'Send to "ben" for help.';`,
      errors: [{ message: NAMES_BEN }],
    },
    {
      name: "reports a template literal whose prose names Ben",
      filename: SOURCE_FILE,
      code: "const note = `Delivered to ${who}, then Ben reads it.`;",
      errors: [{ message: NAMES_BEN }],
    },
  ],
});
