import { ruleTester } from "../test/ruleTester.ts";
import rule from "./steer-fact-in-inbox.ts";

const MESSAGE = /^This reads the harness fact `steersWhileAttached` outside the inbox \(#632\)\./;

ruleTester.run("steer-fact-in-inbox", rule, {
  valid: [
    {
      name: "allows a harness entry that sets the fact",
      code: `
      export const claude = defineHarness({
        name: "claude",
        steersWhileAttached: false,
      });
    `,
    },
    {
      name: "allows the interface that declares it",
      code: `
      export interface HarnessDefinition {
        readonly steersWhileAttached: boolean;
      }
    `,
    },
    {
      name: "allows asking the inbox",
      code: `
      const settles = inbox.holdsOneWhileIdle(thread);
      const next = inbox.deliver(commandId, threadId, { cause: "adapter-live" });
    `,
    },
    {
      name: "allows prose and other facts",
      code: `
      const note = "steersWhileAttached is the inbox's to read";
      const resumes = harness.resumesSession;
      const byKey = facts[steersWhileAttached];
    `,
    },
  ],
  invalid: [
    {
      name: "reports a member read, optional or computed",
      code: `
      const steers = harnesses.get(thread.harness)?.steersWhileAttached === true;
      const also = definition.steersWhileAttached;
      const computed = definition["steersWhileAttached"];
    `,
      errors: [{ message: MESSAGE }, { message: MESSAGE }, { message: MESSAGE }],
    },
    {
      name: "reports a destructured read",
      code: `
      const { steersWhileAttached } = harness;
      const { steersWhileAttached: steers, name } = harness;
    `,
      errors: [{ message: MESSAGE }, { message: MESSAGE }],
    },
    {
      name: "reports an `in` check",
      code: `
      const declares = "steersWhileAttached" in harness;
    `,
      errors: [{ message: MESSAGE }],
    },
  ],
});
