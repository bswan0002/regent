/**
 * `regent attention` and `regent inbox`: what needs Ben, and the Messages Threads sent him.
 *
 * Each maps to one query, and `inbox` then marks what it showed as read with one command, as
 * the other CLI commands do (#1, "Daemon socket protocol"). Reading resolves those Messages'
 * Attention items.
 *
 * t3code has no counterpart: it has no Attention model and shows its user messages in its own
 * UI (prior-art comment on #1, section 17).
 */
import { Command, Flag } from "effect/cli";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import type { AttentionItemView } from "../attention/attention.ts";
import { AttentionList, BenInbox, BenInboxRead } from "../attention/operations.ts";
import { connectOrStart } from "../client/ensureDaemon.ts";
import { defaultStateDir, statePaths } from "../paths.ts";
import { jsonFlag, printJson } from "./output.ts";
import { cliConnectOptions } from "./shellIdentity.ts";

/** An Attention item as `regent attention` prints it. `--json` keeps the kind's id. */
export const formatAttentionItem = (item: AttentionItemView): string =>
  [
    `${item.createdAt}  ${item.kind === "message-to-ben" ? "message" : item.kind}${item.thread === null ? "" : `  ${item.thread}`}${item.resolvedAt === null ? "" : `  (resolved ${item.resolvedAt}: ${item.resolution})`}`,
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
    "List what needs you: every open Attention item, with how to resolve it. Items resolve themselves when their cause clears.",
  ),
  Command.withHandler(({ all, json }) =>
    Effect.gen(function* () {
      const daemon = yield* connectOrStart(
        statePaths(defaultStateDir()),
        cliConnectOptions(process.env),
      );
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
      const options = cliConnectOptions(process.env);
      const daemon = yield* connectOrStart(statePaths(defaultStateDir()), options);
      const { messages } = yield* daemon.query(BenInbox, { all });
      const unread = messages.filter((message) => message.readAt === null);
      // A Hook reads Ben's Inbox but leaves it unread for him.
      if (unread.length > 0 && options.hook === undefined) {
        yield* daemon.dispatch(BenInboxRead, {
          messageIds: unread.map((message) => message.id),
        });
      }
      if (json) return yield* printJson({ messages });
      if (messages.length === 0) return yield* Console.log("Your Inbox is empty.");
      for (const message of messages) {
        yield* Console.log(
          `${message.createdAt}  from ${message.from}${message.readAt === null ? "" : "  (read)"}\n${message.body
            .split("\n")
            .map((line) => `  ${line}`)
            .join("\n")}`,
        );
      }
    }).pipe(Effect.scoped),
  ),
);

export const attentionCommands = [attentionCommand, inboxCommand] as const;
