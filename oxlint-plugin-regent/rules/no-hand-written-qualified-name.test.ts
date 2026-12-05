import { ruleTester } from "../test/ruleTester.ts";
import rule from "./no-hand-written-qualified-name.ts";

const MESSAGE = /^This writes a Thread's qualified name by hand\./;

ruleTester.run("no-hand-written-qualified-name", rule, {
  valid: [
    {
      name: "allows the label",
      code: `
      import { qualifiedName, nameSeenFrom } from "../threads/vocabulary.ts";

      const line = \`Archived \${qualifiedName(thread)} (\${thread.id}).\`;
      const seen = \`thread: \${nameSeenFrom(thread, scope)}\`;
    `,
    },
    {
      name: "allows a prefix test that ends in a slash",
      code: `
      const inProject = key.startsWith(\`\${thread.project}/\`);
      const under = \`\${project}/\`;
    `,
    },
    {
      name: "allows a key whose second part is not a name",
      code: `
      const key = \`settled:\${project}/\${parent}\`;
      const id = \`\${thread.project}/\${thread.id}\`;
    `,
    },
    {
      name: "allows other separators and parts that only contain the words",
      code: `
      const line = \`\${thread.project}: \${thread.name}\`;
      const spaced = \`\${thread.project} / \${thread.name}\`;
      const path = \`\${projectDir}/\${nameless}\`;
    `,
    },
  ],
  invalid: [
    {
      name: "reports a qualified name written from a value's fields",
      code: `
      const label = \`\${thread.project}/\${thread.name}\`;
    `,
      errors: [{ message: MESSAGE }],
    },
    {
      name: "reports one inside a longer sentence, and from bare names",
      code: `
      const line = \`Run regent peek \${thread.project}/\${thread.name} instead.\`;
      const plain = \`\${project}/\${name}\`;
    `,
      errors: [{ message: MESSAGE }, { message: MESSAGE }],
    },
    {
      name: "reports each of two qualified names in one sentence at its own place",
      code: `const line = \`\${a.project}/\${a.name} and \${b.project}/\${b.name}\`;`,
      errors: [
        { message: MESSAGE, column: 16 },
        { message: MESSAGE, column: 43 },
      ],
    },
    {
      name: "reports names that only end in project and name, in either case",
      code: `
      const renamed = \`\${view.project}/\${view.previousName}\`;
      const creator = \`\${fromProject}/\${childName}\`;
    `,
      errors: [{ message: MESSAGE }, { message: MESSAGE }],
    },
    {
      name: "reports one through optional chains, assertions and string keys",
      code: `
      const a = \`\${thread?.project}/\${thread?.name}\`;
      const b = \`\${thread!.project}/\${(thread as Named).name}\`;
      const c = \`\${row["project"]}/\${row["name"]}\`;
    `,
      errors: [{ message: MESSAGE }, { message: MESSAGE }, { message: MESSAGE }],
    },
  ],
});
