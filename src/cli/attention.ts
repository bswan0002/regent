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
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import {
  ATTENTION_LIST,
  BEN_INBOX,
  BEN_INBOX_READ,
  type BenMessageView,
} from "../attention/AttentionModule.ts";
import type { AttentionItemView } from "../attention/attention.ts";
import { connectOrStart } from "../client/ensureDaemon.ts";
import { defaultStateDir, statePaths } from "../paths.ts";
import { jsonFlag, printJson } from "./output.ts";

const allFlag = (description: string) =>
  Flag.Boolean("all").pipe(Flag.withDescription(description), Flag.withDefault(false));

const attentionCommand = Command.make("attention", {
  all: allFlag("Include resolved items."),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "List what needs you: every open Attention item, with how to resolve it. Items resolve themselves when their cause clears.",
  ),
  Command.withHandler(({ all, json }) =>
    Effect.gen(function* () {
      const connection = yield* connectOrStart(statePaths(defaultStateDir()), { client: "cli" });
      const { items } = (yield* connection.call({
        type: "query",
        name: ATTENTION_LIST,
        input: { all },
      })) as { readonly items: ReadonlyArray<AttentionItemView> };
      if (json) return yield* printJson({ items });
      if (items.length === 0) return yield* Console.log("Nothing needs your attention.");
      for (const item of items) {
        yield* Console.log(
          [
            `${item.createdAt}  ${item.kind}${item.thread === null ? "" : `  ${item.thread}`}${item.resolvedAt === null ? "" : `  (resolved ${item.resolvedAt}: ${item.resolution})`}`,
            `  ${item.summary}`,
            `  To resolve: ${item.hint}`,
          ].join("\n"),
        );
      }
    }).pipe(Effect.scoped),
  ),
);

const inboxCommand = Command.make("inbox", {
  all: allFlag("Include Messages you already read."),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Read the Messages Threads sent you (ben), oldest first, and mark them read.",
  ),
  Command.withHandler(({ all, json }) =>
    Effect.gen(function* () {
      const connection = yield* connectOrStart(statePaths(defaultStateDir()), { client: "cli" });
      const { messages } = (yield* connection.call({
        type: "query",
        name: BEN_INBOX,
        input: { all },
      })) as { readonly messages: ReadonlyArray<BenMessageView> };
      const unread = messages.filter((message) => message.readAt === null);
      if (unread.length > 0) {
        yield* connection.call({
          type: "dispatch",
          command: {
            commandId: SecureRandom.uuidV4Unsafe(),
            type: BEN_INBOX_READ,
            payload: { messageIds: unread.map((message) => message.id) },
          },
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
