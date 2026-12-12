import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, unwrapExpression } from "../utils.ts";

/**
 * The operations that carry the sender: their payload or input has `from` for an agent's
 * credentials, so an agent's shell that sends one without them speaks as the human (#621). By
 * the name each is exported under. `test/senderOperations.test.ts` checks this list against the
 * catalogue, since lint runs without types.
 */
export const SENDER_OPERATIONS: ReadonlySet<string> = new Set([
  "AdapterDeliveries",
  "AdapterEventReport",
  "ApprovalAnswer",
  "AttachDryRun",
  "HumanReceive",
  "LegacyHumanReceive",
  "MessageSend",
  "QuestionAnswer",
  "QuestionAsk",
  "RequestCancel",
  "RequestContext",
  "RequestFail",
  "RequestGet",
  "RequestList",
  "RequestSummarize",
  "ThreadArchive",
  "ThreadAttach",
  "ThreadCreate",
  "ThreadDetach",
  "ThreadRename",
  "ThreadSet",
  "ThreadSettle",
  "ThreadStop",
  "ThreadUnarchive",
  "ThreadUnsettle",
  "WaitStart",
  "WaitCancel",
  "WakeBudgetReset",
]);

/** The typed client's calls (`src/client/DaemonClient.ts`). Verbs' path is `command` and `query`. */
const CLIENT_CALLS = new Set(["dispatch", "dispatchReply", "query", "subscribe"]);

/** A receiver named `verbs`, or ending in `Verbs`, is Verbs' path, which attaches the sender. */
const VERBS_RECEIVER = /(?:^v|V)erbs$/u;

/**
 * An agent's credentials' keys (`src/adapters/agentIdentity.ts`). An object that holds all three
 * holds credentials, whatever else it holds. `test/senderOperations.test.ts` checks them too.
 */
export const CREDENTIAL_KEYS: ReadonlyArray<string> = ["session", "threadId", "token"];

const BUILT =
  "This builds an agent's credentials outside src/client. Give Verbs the speaker's parts with `Verbs.agentSpeaker`, which builds them at each call, and send on Verbs.";
const READ =
  "This reads an agent's credentials outside src/client. Send on Verbs, which attaches them; only the adapter's own transport reads them, with a suppression that says so.";
const sentPlain = (operation: string) =>
  `${operation} carries the sender, so send it on Verbs (\`verbs.command\` or \`verbs.query\`), which attaches an agent's credentials. On the plain client, an agent's shell sends it as the human.`;

const isFunction = (node: ESTree.Node) =>
  node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression";

/** The fields of `Schema.Struct({ ... })`, which declares the credentials rather than builds them. */
const isSchemaFields = (node: ESTree.ObjectExpression) => {
  const call = node.parent;
  if (call?.type !== "CallExpression" || call.arguments[0] !== node) return false;
  const callee = unwrapExpression(call.callee);
  return (
    Option.isSome(callee) &&
    callee.value.type === "MemberExpression" &&
    Option.getOrUndefined(getPropertyName(callee.value.property)) === "Struct"
  );
};

/** An identifier's name, or a non-computed member's property name. */
const nameOf = (node: ESTree.Node): string | undefined => {
  if (node.type === "Identifier") return node.name;
  if (node.type === "MemberExpression" && !node.computed) {
    return Option.getOrUndefined(getPropertyName(node.property));
  }
  return undefined;
};

// regent's own (#641). Like t3code's `no-rpc-permission-bypass` (left out of this plugin, see
// index.ts), it keeps a client's raw access inside one boundary, which the lint config draws: it
// runs on src/ outside src/client and the daemon's side. Deviation: t3code refuses the raw client
// outright; regent's plain client is right for an operation without a sender, so the rule names the
// operations that carry one. Without types it knows them by the names they are exported under,
// and credentials by their keys.
export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Only Verbs attaches an agent's credentials: refuse them built or read elsewhere, and an operation that carries the sender on the plain client.",
    },
  },
  createOnce(context) {
    /** Each imported binding's local name, by the name it was exported under. */
    const imported = new Map<string, string>();

    /** The operation a call's first argument names: `Op`, an alias of it, or `Module.Op`. */
    const operationOf = (node: unknown): Option.Option<string> => {
      const expression = unwrapExpression(node);
      if (Option.isNone(expression)) return Option.none();
      const value = expression.value;
      if (value.type === "Identifier") return Option.some(imported.get(value.name) ?? value.name);
      if (value.type === "MemberExpression" && !value.computed) {
        return getPropertyName(value.property);
      }
      return Option.none();
    };

    return {
      before: () => {
        imported.clear();
      },
      ImportSpecifier(node) {
        const name = getPropertyName(node.imported);
        if (Option.isSome(name)) imported.set(node.local.name, name.value);
      },
      ObjectExpression(node) {
        if (isSchemaFields(node)) return;
        const keys = new Set<string>();
        let session: ESTree.Node | undefined;
        for (const property of node.properties) {
          if (property.type !== "Property" || property.computed) continue;
          const key = getPropertyName(property.key);
          if (Option.isNone(key)) continue;
          keys.add(key.value);
          if (key.value === "session") session = property.value;
        }
        if (!CREDENTIAL_KEYS.every((key) => keys.has(key))) return;
        // A speaker's parts: the session is read at each call, so the credentials are not built.
        if (session !== undefined && isFunction(session)) return;
        context.report({ node, message: BUILT });
      },
      CallExpression(node) {
        const callee = unwrapExpression(node.callee);
        if (Option.isNone(callee)) return;
        const name = nameOf(callee.value);
        if (name === "credentials") {
          context.report({ node, message: READ });
          return;
        }
        if (name === undefined || !CLIENT_CALLS.has(name)) return;
        if (callee.value.type !== "MemberExpression") return;
        const receiver = unwrapExpression(callee.value.object);
        if (Option.isSome(receiver) && VERBS_RECEIVER.test(nameOf(receiver.value) ?? "")) {
          return;
        }
        const operation = operationOf(node.arguments[0]);
        if (Option.isNone(operation) || !SENDER_OPERATIONS.has(operation.value)) return;
        context.report({ node, message: sentPlain(operation.value) });
      },
    };
  },
});
