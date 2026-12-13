/**
 * The rows shared by the TUI and `regent inbox`. Importing an Ink component here would load
 * React and the renderer for every CLI command, including `--version`.
 *
 * Every open attention item in scope is one row, in two groups: For you (approvals, then
 * questions, then Messages Threads sent you) and Problems (every other kind), older first within
 * each. Each Message already raises a `message-to-human` item, so the Inbox counts exactly the open
 * attention items. With `a`, the Messages you have read follow in a third group.
 *
 * An item's id names the Message, approval, or question it is about (`causeIdOf`), so the TUI
 * finds each one's text with the Daemon's own queries and no Daemon change.
 */
import type { ApprovalView } from "../approvals/approvals.ts";
import { type AttentionItemView, type AttentionKind, causeIdOf } from "../attention/attention.ts";
import type { HumanMessageView } from "../attention/operations.ts";
import type { RequestView } from "../requests/operations.ts";
import { parseAddress } from "../threads/vocabulary.ts";
import type { FleetThread } from "./fleetModel.ts";

/** What an item is, as the Inbox sorts and draws it. */
export type ItemWhat = "approval" | "question" | "message" | "budget" | "failure" | "other";

export type InboxGroup = "you" | "problems" | "read";

/** A row of the Inbox: an open attention item, or with `a` a Message you have read. */
export interface InboxRow {
  readonly kind: "item";
  /** What selection follows: the item's id, or `read:<message id>`. */
  readonly key: string;
  readonly group: InboxGroup;
  readonly what: ItemWhat;
  /** The open item, or null for a read Message. */
  readonly item: AttentionItemView | null;
  /** The Thread it is about, while the fleet shows it. */
  readonly thread: FleetThread | null;
  /** The id of the Thread it is about, which its answer or reply is addressed to, if any. */
  readonly threadId: string | null;
  /** The Thread's name, or `Regent` for an item about none. */
  readonly name: string;
  /** The Thread as `project:name`, when there is one. */
  readonly path: string | null;
  readonly createdAt: string;
  /** The Message it is about: an unread one's, from its cause key, or a read one's. */
  readonly messageId: string | null;
  readonly approvalId: string | null;
  readonly questionId: string | null;
}

/** What the Daemon has said of the items, as the TUI last queried it. */
export interface InboxDetails {
  /** The user's inbox: unread Messages, and read ones too while `a` shows them. */
  readonly messages: ReadonlyArray<HumanMessageView>;
  /** Absent while loading. A lookup that failed leaves null until the next query. */
  readonly approvals: ReadonlyMap<string, ApprovalView | null>;
  readonly questions: ReadonlyMap<string, RequestView>;
}

export const noDetails: InboxDetails = { messages: [], approvals: new Map(), questions: new Map() };

const FAILURES: ReadonlySet<AttentionKind> = new Set([
  "headless-failure",
  "effect-failed",
  "attach-failed",
  "hook-failed",
  "turn-failed",
  "swap-failed",
]);

const whatOf = (kind: AttentionKind): ItemWhat => {
  switch (kind) {
    case "approval-pending":
      return "approval";
    case "question-unanswered":
      return "question";
    case "message-to-human":
      return "message";
    case "wake-budget-spent":
      return "budget";
    default:
      return FAILURES.has(kind) ? "failure" : "other";
  }
};

/** For you's order: approvals, then questions, then Messages. */
const FOR_YOU: ReadonlyArray<ItemWhat> = ["approval", "question", "message"];

const addressOf = (from: string) => {
  const address = parseAddress(from);
  return "problem" in address ? null : address;
};

const nameOf = (path: string | null) =>
  path === null ? "Regent" : (addressOf(path)?.name ?? path);

const senderInScope = (from: string, project: string | null) =>
  project === null || addressOf(from)?.project === project;

const byAge = (a: InboxRow, b: InboxRow) =>
  a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0;

export interface InboxModel {
  /** The open attention items in scope. */
  readonly attention: ReadonlyArray<AttentionItemView>;
  readonly threads: ReadonlyArray<FleetThread>;
  readonly details: InboxDetails;
  /** Show the Messages you have read (`a`). */
  readonly showRead: boolean;
  /** The one project shown, or null for every project: read Messages from others are left out. */
  readonly project: string | null;
}

/** The Inbox's rows, in its order: For you, then Problems, then read Messages with `a`. */
export const inboxRows = (model: InboxModel): ReadonlyArray<InboxRow> => {
  const threadOf = (id: string | null) =>
    id === null ? null : (model.threads.find((thread) => thread.id === id) ?? null);
  const open = model.attention.map((item): InboxRow => {
    const what = whatOf(item.kind);
    return {
      kind: "item",
      key: item.id,
      group: FOR_YOU.includes(what) ? "you" : "problems",
      what,
      item,
      thread: threadOf(item.threadId),
      threadId: item.threadId,
      name: nameOf(item.thread),
      path: item.thread,
      createdAt: item.createdAt,
      messageId: what === "message" ? causeIdOf(item.id, "message-to-human") : null,
      approvalId: what === "approval" ? causeIdOf(item.id, "approval") : null,
      questionId: what === "question" ? causeIdOf(item.id, "question-unanswered") : null,
    };
  });
  const forYou = open
    .filter((row) => row.group === "you")
    .sort((a, b) => FOR_YOU.indexOf(a.what) - FOR_YOU.indexOf(b.what) || byAge(a, b));
  const problems = open.filter((row) => row.group === "problems").sort(byAge);
  // A Message the fleet still shows open is listed once, as open, while the two catch up.
  const unread = new Set(open.flatMap((row) => (row.messageId === null ? [] : [row.messageId])));
  const read = model.showRead
    ? model.details.messages
        .filter(
          (message) =>
            message.readAt !== null &&
            !unread.has(message.id) &&
            senderInScope(message.from, model.project),
        )
        .map((message): InboxRow => ({
          kind: "item",
          key: `read:${message.id}`,
          group: "read",
          what: "message",
          item: null,
          thread: threadOf(message.fromThreadId),
          threadId: message.fromThreadId,
          name: nameOf(message.from),
          path: message.from,
          createdAt: message.createdAt,
          messageId: message.id,
          approvalId: null,
          questionId: null,
        }))
        .sort(byAge)
    : [];
  return [...forYou, ...problems, ...read];
};

/** Both views must confirm the pending call, including the Thread that asked. */
export const matchesApproval = (row: InboxRow, approval: ApprovalView) =>
  approval.id === row.approvalId &&
  approval.threadId === row.threadId &&
  approval.status === "pending";

/** Where an approval runs. Codex can name a command directory outside the Thread. */
export const approvalDirectory = (row: InboxRow, { input }: ApprovalView, homeDir?: string) => {
  const cwd =
    typeof input === "object" && input !== null && "cwd" in input && typeof input.cwd === "string"
      ? input.cwd
      : row.thread?.cwd;
  if (!cwd) return null;
  return homeDir && (cwd === homeDir || cwd.startsWith(homeDir + "/"))
    ? "~" + cwd.slice(homeDir.length)
    : cwd;
};

/** Whether the row is a Message you have not read yet, which `x` marks read. */
export const unreadMessage = (row: InboxRow): boolean =>
  row.what === "message" && row.item !== null;

/** The Inbox's oldest open item about the Thread, where `i` opens it from the Thread's row. */
export const oldestFor = (rows: ReadonlyArray<InboxRow>, threadId: string): InboxRow | null =>
  rows
    .filter((row) => row.item !== null && row.item.threadId === threadId)
    .reduce<InboxRow | null>(
      (oldest, row) => (oldest === null || row.createdAt < oldest.createdAt ? row : oldest),
      null,
    );

/** Each group's heading, which `regent inbox` prints too. */
export const GROUP_TITLES: Readonly<Record<InboxGroup, string>> = {
  you: "For you",
  problems: "Problems",
  read: "Read",
};
