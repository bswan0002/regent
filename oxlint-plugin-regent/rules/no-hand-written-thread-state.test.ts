import { ruleTester } from "../test/ruleTester.ts";
import rule from "./no-hand-written-thread-state.ts";

const MESSAGE = /^This tests a Thread's state by hand\./;

// RuleTester ignores disable directives, so `../index.test.ts` checks a suppressed site in oxlint.

ruleTester.run("no-hand-written-thread-state", rule, {
  valid: [
    {
      name: "allows the predicates",
      code: `
      import { isInPlay, isSettled } from "../fleet/scope.ts";

      const shown = threads.filter((thread) => isInPlay(thread));
      if (isSettled(view)) count++;
    `,
    },
    {
      name: "allows a comparison to a value that is not null",
      code: `
      const same = row.settled_at === payload.settledAt;
      const later = thread.archivedAt > since;
      const stamped = view.settledAt !== "";
    `,
    },
    {
      name: "allows other members compared to null, and a computed key",
      code: `
      const titled = approval.title === null;
      const gone = thread.createdAt == null;
      const read = row[settledAt] === null;
    `,
    },
  ],
  invalid: [
    {
      name: "reports the view's spelling compared to null",
      code: `
      const live = thread.archivedAt === null;
      const settled = thread.settledAt != null;
    `,
      errors: [{ message: MESSAGE }, { message: MESSAGE }],
    },
    {
      name: "reports the row's spelling compared to null",
      code: `
      const live = row.archived_at === null;
      const inPlay = row.settled_at == null;
    `,
      errors: [{ message: MESSAGE }, { message: MESSAGE }],
    },
    {
      name: "reports both spellings compared to undefined, on either side",
      code: `
      const a = thread.settledAt === undefined;
      const b = undefined !== row.archived_at;
      const c = void 0 == view.archivedAt;
      const d = null !== row.settled_at;
    `,
      errors: [
        { message: MESSAGE },
        { message: MESSAGE },
        { message: MESSAGE },
        { message: MESSAGE },
      ],
    },
    {
      name: "reports one through optional chains, assertions, string keys and destructuring",
      code: `
      const a = thread?.settledAt == null;
      const b = (thread as View).archivedAt !== null;
      const c = row["archived_at"] === null;
      const d = ({ settledAt }: View) => settledAt === null;
    `,
      errors: [
        { message: MESSAGE },
        { message: MESSAGE },
        { message: MESSAGE },
        { message: MESSAGE },
      ],
    },
  ],
});
