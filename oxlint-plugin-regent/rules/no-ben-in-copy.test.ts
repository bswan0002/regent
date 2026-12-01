import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("regent/no-ben-in-copy", {
  filename: "src/adapters/Example.ts",
});

describe("regent/no-ben-in-copy", () => {
  rule.valid(
    "allows the stored id, ids built from it, comments, and SQL",
    `
      // Ben reads this in his Inbox.
      const sender = "ben";
      const kind = "message-to-ben";
      const cause = \`message-to-ben:\${id}\`;
      const rows = sql\`SELECT * FROM messages WHERE sender = 'ben' AND body <> ''\`;
    `,
  );

  rule.valid("allows other words with ben in them", `const note = "Benches are benign.";`);

  rule.invalid("reports a string that names Ben", `const note = "Ask Ben first.";`);

  rule.invalid("reports the old address in prose", `const note = 'Send to "ben" for help.';`);

  rule.invalid(
    "reports a template literal whose prose names Ben",
    "const note = `Delivered to ${who}, then Ben reads it.`;",
  );
});
