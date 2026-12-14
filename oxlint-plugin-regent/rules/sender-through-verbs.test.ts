import { ruleTester } from "../test/ruleTester.ts";
import rule from "./sender-through-verbs.ts";

const BUILT = /^This builds an agent's credentials outside src\/client\./;
const READ = /^This reads an agent's credentials outside src\/client\./;
const sentPlain = (operation: string) =>
  new RegExp(`^${operation} carries the sender, so send it on Verbs`);

ruleTester.run("sender-through-verbs", rule, {
  valid: [
    {
      name: "allows an operation that carries the sender on Verbs",
      code: `
      import { MessageSend } from "../headless/operations.ts";
      import { RequestGet } from "../requests/operations.ts";

      verbs.command(MessageSend, { body: "hi" }, { to: { threadId } });
      verbs.query(RequestGet, { requestId });
      link.verbs.query(RequestGet, { requestId });
      shellVerbs.command(MessageSend, { body: "hi" });
    `,
    },
    {
      name: "allows an operation without a sender on the plain client",
      code: `
      import { ProjectRename } from "../projects/operations.ts";
      import { ThreadList } from "../threads/operations.ts";

      daemon.dispatch(ProjectRename, { from: "a", to: "b" });
      daemon.query(ThreadList, { settled: true });
    `,
    },
    {
      name: "allows a speaker's parts, whose session is read at each call",
      code: `
      Verbs.agentSpeaker({ threadId, token, session: () => env.SESSION });
      Verbs.agentSpeaker({ threadId, token, session() { return session; } });
    `,
    },
    {
      name: "allows the schema that declares the credentials",
      code: `
      export const AgentCredentials = Schema.Struct({
        threadId: Schema.String,
        token: Schema.String,
        session: Schema.String,
      });
    `,
    },
    {
      name: "allows objects with only some of the credentials' keys",
      code: `
      const payload = { token, session, model };
      const proof = { ...current, session };
    `,
    },
  ],
  invalid: [
    {
      name: "reports credentials built by hand",
      code: `
      const from = { threadId: options.threadId, token: options.token, session };
    `,
      errors: [{ message: BUILT }],
    },
    {
      name: "reports credentials built from shorthand keys",
      code: `
      return { kind: "agent", from: { session, threadId, token } };
    `,
      errors: [{ message: BUILT }],
    },
    {
      name: "reports credentials held with other keys",
      code: `
      const identity = { kind: "agent", threadId, token, session };
      const hello = { ...options, threadId: id, token, session, harness: "claude" };
    `,
      errors: [{ message: BUILT }, { message: BUILT }],
    },
    {
      name: "reports a speaker's credentials read",
      code: `
      const from = speaker.credentials();
    `,
      errors: [{ message: READ }],
    },
    {
      name: "reports a credentials getter called by name",
      code: `
      const from = credentials();
    `,
      errors: [{ message: READ }],
    },
    {
      name: "reports a command that carries the sender on the plain client",
      code: `
      import { ThreadRename } from "../threads/operations.ts";

      daemon.dispatch(ThreadRename, { name }, { threadId });
    `,
      errors: [{ message: sentPlain("ThreadRename") }],
    },
    {
      name: "reports a query and a stream that carry the sender on the plain client",
      code: `
      import { AdapterDeliveries } from "../attach/operations.ts";
      import { RequestContext } from "../requests/operations.ts";

      client.query(RequestContext, { kind: "compact" });
      link.daemon.subscribe(AdapterDeliveries, {});
    `,
      errors: [
        { message: sentPlain("RequestContext") },
        { message: sentPlain("AdapterDeliveries") },
      ],
    },
    {
      name: "reports an aliased import and a namespace member",
      code: `
      import { MessageSend as Send } from "../headless/operations.ts";
      import * as Requests from "../requests/operations.ts";

      daemon.dispatchReply(Send, { body: "hi" });
      daemon.dispatch(Requests.QuestionAsk, { question: "?" });
    `,
      errors: [{ message: sentPlain("MessageSend") }, { message: sentPlain("QuestionAsk") }],
    },
  ],
});
