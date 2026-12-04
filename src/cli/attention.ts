/**
 * `regent attention` and `regent inbox`: what needs the user, and the Messages Threads sent them.
 *
 * Each maps to one query, and `inbox` then marks what it showed as read with one command, as
 * the other CLI commands do (#1, "daemon socket protocol"). Reading resolves those Messages'
 * attention items.
 *
 * t3code has no counterpart: it has no attention model and shows its user messages in its own
 * UI (prior-art comment on #1, section 17).
 */
import { Command, Flag } from "effect/cli";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import type { AttentionItemView } from "../attention/attention.ts";
import { AttentionList, HumanInbox, HumanInboxRead } from "../attention/operations.ts";
import { jsonFlag, localTime, printJson } from "./output.ts";
import { CliHost, daemonClient } from "./CliHost.ts";
import { cliConnectOptions } from "./shellIdentity.ts";

/** An attention item as `regent attention` prints it, under its kind as `--json` names it. */
export const formatAttentionItem = (item: AttentionItemView): string =>
  [
    `${localTime(item.createdAt)}  ${item.kind}${item.thread === null ? "" : `  ${item.thread}`}${item.resolvedAt === null ? "" : `  (resolved ${localTime(item.resolvedAt)}: ${item.resolution})`}`,
    `  ${item.summary}`,
    `  To resolve: ${item.hint}`,
  ].join("\n");

const allFlag = (description: string) =>
  Flag.Boolean("all").pipe(Flag.withDescription(description), Flag.withDefault(false));

const attentionCommand = Command.make("attention", {
  all: allFlag("Include resolved items. Off by default."),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "List what needs you: every open attention item, with how to resolve it. Items resolve themselves when their cause clears.",
  ),
  Command.withHandler(({ all, json }) =>
    Effect.gen(function* () {
      const daemon = yield* daemonClient;
      const { items } = yield* daemon.query(AttentionList, { all });
      if (json) return yield* printJson({ items });
      if (items.length === 0) return yield* Console.log("Nothing needs your attention.");
      for (const item of items) {
        yield* Console.log(formatAttentionItem(item));
      }
    }).pipe(Effect.scoped),
  ),
);

const inboxCommand = Command.make("inbox", {
  all: allFlag("Include Messages you already read. Off by default."),
  json: jsonFlag,
}).pipe(
  Command.withDescription("Read the Messages Threads sent you, oldest first, and mark them read."),
  Command.withHandler(({ all, json }) =>
    Effect.gen(function* () {
      const hook = cliConnectOptions((yield* CliHost).env).hook !== undefined;
      const daemon = yield* daemonClient;
      const { messages } = yield* daemon.query(HumanInbox, { all });
      const unread = messages.filter((message) => message.readAt === null);
      // A hook reads the user's inbox but leaves it unread for them.
      if (unread.length > 0 && !hook) {
        yield* daemon.dispatch(HumanInboxRead, {
          messageIds: unread.map((message) => message.id),
        });
      }
      if (json) return yield* printJson({ messages });
      if (messages.length === 0) return yield* Console.log("Your inbox is empty.");
      for (const message of messages) {
        yield* Console.log(
          `${localTime(message.createdAt)}  from ${message.from}${message.readAt === null ? "" : "  (read)"}\n${message.body
            .split("\n")
            .map((line) => `  ${line}`)
            .join("\n")}`,
        );
      }
    }).pipe(Effect.scoped),
  ),
);

export const attentionCommands = [attentionCommand, inboxCommand] as const;
