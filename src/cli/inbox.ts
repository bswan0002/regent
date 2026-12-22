/**
 * `regent inbox`: everything that needs the user, as the TUI's Inbox lists it. It is the one place
 * to check: it replaced `regent attention` (#774).
 *
 * It lists the TUI's Inbox rows (`../tui/inboxRows.ts`), so the two never disagree, and then marks the
 * Messages it showed as read with one command, as the other CLI commands do (#1, "daemon socket
 * protocol"). Reading resolves those Messages' attention items. With `--all` it adds read Messages
 * and resolved items, which the TUI leaves out.
 *
 * t3code has no counterpart: it has no attention model and shows its user messages in its own
 * UI (prior-art comment on #1, section 17).
 */
import { Command, Flag } from "effect/cli";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import type { AttentionItemView } from "../attention/attention.ts";
import {
  AttentionList,
  HumanInbox,
  HumanInboxRead,
  type HumanMessageView,
} from "../attention/operations.ts";
import { GROUP_TITLES, type InboxGroup, inboxRows, noDetails } from "../tui/inboxRows.ts";
import { jsonFlag, localTime, printJson } from "./output.ts";
import { CliHost, daemonClient } from "./CliHost.ts";
import { cliConnectOptions } from "./shellIdentity.ts";

/** An attention item as `regent inbox` prints it, under its kind as `--json` names it. */
export const formatAttentionItem = (item: AttentionItemView, zone?: string): string =>
  [
    `${localTime(item.createdAt, zone)}  ${item.kind}${item.thread === null ? "" : `  ${item.thread}`}${item.resolvedAt === null ? "" : `  (resolved ${localTime(item.resolvedAt, zone)}: ${item.resolution})`}`,
    `  ${item.summary}`,
    `  To resolve: ${item.hint}`,
  ].join("\n");

/** A Message as `regent inbox` prints it. */
const formatMessage = (message: HumanMessageView, zone?: string): string =>
  `${localTime(message.createdAt, zone)}  from ${message.from}${message.readAt === null ? "" : "  (read)"}\n${message.body
    .split("\n")
    .map((line) => `  ${line}`)
    .join("\n")}`;

/**
 * One entry of `regent inbox`: a Message sent you, or another open attention item. A Message's
 * own item is the Message, so each is listed once, as the TUI's Inbox lists it.
 */
type InboxEntry =
  | {
      readonly kind: "message";
      readonly message: HumanMessageView;
      /** Its attention item, while the Message is unread. */
      readonly item?: AttentionItemView;
    }
  | { readonly kind: "attention"; readonly item: AttentionItemView };

type Group = InboxGroup | "resolved";

const HEADINGS: Readonly<Record<Group, string>> = { ...GROUP_TITLES, resolved: "Resolved" };

/**
 * What `regent inbox` lists, in order: the TUI's Inbox rows (`inboxRows`), so the two never
 * disagree, then with `all` the resolved items the TUI leaves out. An unread Message whose item
 * id predates `human` (migration 30) names no Message the TUI can find: it is listed as a Message
 * after the others for you, so reading it still marks it read.
 */
export const inboxEntries = (
  items: ReadonlyArray<AttentionItemView>,
  messages: ReadonlyArray<HumanMessageView>,
  all: boolean,
): ReadonlyArray<{ readonly group: Group; readonly entry: InboxEntry }> => {
  const rows = inboxRows({
    attention: items.filter((item) => item.resolvedAt === null),
    threads: [],
    details: { ...noDetails, messages },
    showRead: all,
    project: null,
  });
  const byId = new Map(messages.map((message) => [message.id, message]));
  const entries = rows.map((row) => {
    const message = row.messageId === null ? undefined : byId.get(row.messageId);
    const entry: InboxEntry =
      message !== undefined
        ? { kind: "message", message, ...(row.item === null ? {} : { item: row.item }) }
        : { kind: "attention", item: row.item! };
    return { group: row.group as Group, entry };
  });
  const listed = new Set(rows.flatMap((row) => (row.messageId === null ? [] : [row.messageId])));
  const unlisted = messages
    .filter((message) => message.readAt === null && !listed.has(message.id))
    .map((message) => ({
      group: "you" as Group,
      entry: { kind: "message", message } as InboxEntry,
    }));
  const forYou = entries.findLastIndex((each) => each.group === "you") + 1;
  // A resolved Message's item is the read Message, which `all` already lists.
  const resolved = items
    .filter((item) => item.resolvedAt !== null && item.kind !== "message-to-human")
    .map((item) => ({
      group: "resolved" as Group,
      entry: { kind: "attention", item } as InboxEntry,
    }));
  return [...entries.slice(0, forYou), ...unlisted, ...entries.slice(forYou), ...resolved];
};

const inboxCommand = Command.make("inbox", {
  all: Flag.Boolean("all").pipe(
    Flag.withDescription(
      "Also list the Messages you already read and the attention items that resolved. Off by default.",
    ),
    Flag.withDefault(false),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "List everything that needs you, as the TUI's Inbox does: approvals, questions, and the Messages Threads sent you, then every other open attention item, each with how to resolve it and the id `approve`, `deny`, or `answer` needs. Marks the Messages it shows read. Items resolve themselves when their cause clears.",
  ),
  Command.withHandler(({ all, json }) =>
    Effect.gen(function* () {
      const { env } = yield* CliHost;
      const hook = cliConnectOptions(env).hook !== undefined;
      const daemon = yield* daemonClient;
      const { items } = yield* daemon.query(AttentionList, { all });
      const { messages } = yield* daemon.query(HumanInbox, { all });
      const entries = inboxEntries(items, messages, all);
      const unread = entries.flatMap(({ entry }) =>
        entry.kind === "message" && entry.message.readAt === null ? [entry.message.id] : [],
      );
      // A hook reads the user's inbox but leaves it unread for them.
      if (unread.length > 0 && !hook) {
        yield* daemon.dispatch(HumanInboxRead, { messageIds: unread });
      }
      if (json) return yield* printJson({ items: entries.map(({ entry }) => entry) });
      if (entries.length === 0) return yield* Console.log("Your inbox is empty.");
      let group: Group | null = null;
      for (const each of entries) {
        if (each.group !== group) {
          if (group !== null) yield* Console.log("");
          group = each.group;
          yield* Console.log(
            `${HEADINGS[group]} (${entries.filter((other) => other.group === group).length})`,
          );
        }
        yield* Console.log(
          each.entry.kind === "message"
            ? formatMessage(each.entry.message, env["TZ"])
            : formatAttentionItem(each.entry.item, env["TZ"]),
        );
      }
    }).pipe(Effect.scoped),
  ),
);

export const inboxCommands = [inboxCommand] as const;
