/**
 * The Inbox view's model and lines (spec `docs/research/tui-redesign.md`, Inbox): pure functions of
 * the open attention items, the fleet, and what the Daemon says of each item, so every width is
 * tested without a frame.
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
import { callDetail } from "../approvals/approvals.ts";
import { type AttentionItemView, type AttentionKind, causeIdOf } from "../attention/attention.ts";
import type { HumanMessageView } from "../attention/operations.ts";
import { ageOf } from "../fleet/age.ts";
import type { RequestView } from "../requests/operations.ts";
import { parseAddress } from "../threads/vocabulary.ts";
import type { FleetThread } from "./fleetModel.ts";
import { cells, clipLine, flat, type Line, padCells, seg, wrapLine } from "./line.ts";
import type { Role } from "./theme.ts";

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
  readonly approvals: ReadonlyMap<string, ApprovalView>;
  readonly questions: ReadonlyMap<string, RequestView>;
}

export const noDetails: InboxDetails = { messages: [], approvals: new Map(), questions: new Map() };

const FAILURES: ReadonlySet<AttentionKind> = new Set([
  "headless-failure",
  "effect-failed",
  "attach-failed",
  "hook-failed",
  "turn-failed",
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

const GLYPHS: Readonly<Record<ItemWhat, { glyph: string; role: Role; bold?: boolean }>> = {
  approval: { glyph: "■", role: "err" },
  question: { glyph: "?", role: "info", bold: true },
  message: { glyph: "»", role: "accent", bold: true },
  budget: { glyph: "⏸", role: "warn" },
  failure: { glyph: "✗", role: "err" },
  other: { glyph: "!", role: "warn" },
};

/** The sender's address, `project:name`, parsed as every address is (#750). */
const addressOf = (path: string) => {
  const address = parseAddress(path);
  return "problem" in address ? null : address;
};

const nameOf = (path: string | null) =>
  path === null ? "Regent" : (addressOf(path)?.name ?? path);

/** Whether the sender is in the project shown; every project is shown when it is null. */
const fromProject = (path: string, project: string | null) =>
  project === null || addressOf(path)?.project === project;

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
            fromProject(message.from, model.project),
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

/** The approval's call, once `ApprovalGet` has answered. */
const approvalOf = (row: InboxRow, details: InboxDetails) =>
  row.approvalId === null ? undefined : details.approvals.get(row.approvalId);

/** The item's text: the call, the question, the Message's body, or else the item's summary. */
const itemText = (row: InboxRow, details: InboxDetails): string => {
  const approval = approvalOf(row, details);
  if (approval !== undefined)
    return `${approval.tool}: ${callDetail(approval.input, approval.title)}`;
  if (row.questionId !== null) {
    const question = details.questions.get(row.questionId);
    if (question !== undefined) return question.task;
  }
  if (row.messageId !== null) {
    const message = details.messages.find((each) => each.id === row.messageId);
    if (message !== undefined) return message.body;
  }
  return row.item?.summary ?? "";
};

export interface InboxSummary {
  readonly messages: number;
  /** Approvals and questions. */
  readonly toAnswer: number;
  readonly problems: number;
}

export const summaryOf = (rows: ReadonlyArray<InboxRow>): InboxSummary => ({
  messages: rows.filter((row) => row.item !== null && row.what === "message").length,
  toAnswer: rows.filter((row) => row.what === "approval" || row.what === "question").length,
  problems: rows.filter((row) => row.group === "problems").length,
});

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** The header's right side in the Inbox: `2 Messages · 2 to answer · 2 problems`, 0s left out. */
export const summaryLine = (summary: InboxSummary): Line => {
  const parts = [
    summary.messages === 0 ? null : plural(summary.messages, "Message", "Messages"),
    summary.toAnswer === 0 ? null : `${summary.toAnswer} to answer`,
    summary.problems === 0 ? null : plural(summary.problems, "problem", "problems"),
  ].filter((part): part is string => part !== null);
  return parts.length === 0 ? [] : [seg(parts.join(" · "), "muted")];
};

/** Each group's heading, which `regent inbox` prints too. */
export const GROUP_TITLES: Readonly<Record<InboxGroup, string>> = {
  you: "For you",
  problems: "Problems",
  read: "Read",
};

/** A line of the Inbox's list: a group's heading, or a row, keyed for the selection. */
export interface ListLine {
  /** The row's key, or null for a heading. */
  readonly key: string | null;
  readonly line: Line;
}

export interface InboxLinesOptions {
  /** The list's width in cells. A row keeps one cell free at its right edge. */
  readonly width: number;
  /** Epoch milliseconds, for the items' ages. */
  readonly now: number;
  readonly selected: string | null;
  readonly details: InboxDetails;
  /** The lines the list has room for: with room for all of them, a blank line parts the groups. */
  readonly height?: number;
}

/** An age, right-aligned in at least 3 cells: `4m`, `55m`, `2d`. */
const AGE_CELLS = 3;
const GAP = "  ";
/** The fewest cells the item's text is shown in. */
const TEXT_MIN = 4;

const rowLine = (
  row: InboxRow,
  nameWidth: number,
  { width, now, selected, details }: InboxLinesOptions,
): Line => {
  const room = Math.max(0, width - 1);
  const chosen = row.key === selected;
  const { glyph, role, bold } = GLYPHS[row.what];
  const read = row.item === null;
  const head: Line = [
    chosen ? seg("▌", "accent") : seg(" "),
    seg(" "),
    seg(glyph, read ? "faint" : role, read ? undefined : bold),
    seg(GAP),
    seg(padCells(row.name, nameWidth), read ? "faint" : undefined, chosen ? true : undefined),
  ];
  const age = ageOf(row.createdAt, now).padStart(AGE_CELLS);
  const textRoom = room - cells(head) - cells(GAP) - cells(GAP) - cells(age);
  if (textRoom >= TEXT_MIN) {
    const text = clipLine([seg(flat(itemText(row, details)), "muted")], textRoom, {
      ellipsis: true,
    });
    return [
      ...head,
      seg(GAP),
      ...text,
      seg(" ".repeat(textRoom - cells(text))),
      seg(GAP),
      seg(age, "muted"),
    ];
  }
  // Too narrow for the text: the age if it fits, then the name cut.
  const ageRoom = room - cells(head) - cells(GAP) - cells(age);
  return clipLine(ageRoom >= 0 ? [...head, seg(GAP), seg(age, "muted")] : head, room);
};

/**
 * The Inbox's lines: each group's heading and count, then its rows, at most `width - 1` cells
 * each. Names are padded to the widest, so the texts align. A blank line parts the groups only
 * while every line still fits the list's height, as the spec's 140-column frame has one and its
 * shorter frames don't.
 */
export const inboxLines = (
  rows: ReadonlyArray<InboxRow>,
  options: InboxLinesOptions,
): ReadonlyArray<ListLine> => {
  const nameWidth = Math.max(0, ...rows.map((row) => cells(row.name)));
  const room = Math.max(0, options.width - 1);
  const groups = (["you", "problems", "read"] as const).flatMap((group) => {
    const inGroup = rows.filter((row) => row.group === group);
    if (inGroup.length === 0) return [];
    return [
      [
        {
          key: null,
          line: clipLine(
            [seg(" "), seg(`${GROUP_TITLES[group]} · ${inGroup.length}`, undefined, true)],
            room,
          ),
        },
        ...inGroup.map((row) => ({ key: row.key, line: rowLine(row, nameWidth, options) })),
      ],
    ];
  });
  const lines = groups.flat();
  const spaced = lines.length + groups.length - 1 <= (options.height ?? 0);
  return spaced
    ? // An empty Ink `Text` takes no row, so the blank line is a space.
      groups.flatMap((group, at) =>
        at === 0 ? group : [{ key: null, line: [seg(" ")] }, ...group],
      )
    : lines;
};

/** What the body says when the Inbox has no rows. */
export const emptyInboxLines = (showRead: boolean): ReadonlyArray<Line> => [
  [seg("   Nothing needs you.")],
  ...(showRead
    ? []
    : [
        [
          seg("   Press ", "muted"),
          seg("a", "accent", true),
          seg(" to see the Messages you have read.", "muted"),
        ],
      ]),
];

/** What the detail reads beside the selected row. */
export interface ItemContext {
  readonly now: number;
  readonly details: InboxDetails;
  /** The user's home directory, which a path shows as `~`. */
  readonly homeDir?: string | undefined;
}

const KIND_WORDS: Readonly<Record<ItemWhat, string>> = {
  approval: "approval",
  question: "question",
  message: "Message",
  budget: "Wake budget spent",
  failure: "failure",
  other: "problem",
};

const tilde = (path: string, homeDir: string | undefined) =>
  homeDir !== undefined && homeDir !== "" && (path === homeDir || path.startsWith(`${homeDir}/`))
    ? `~${path.slice(homeDir.length)}`
    : path;

const glyphSeg = (row: InboxRow) => {
  const { glyph, role, bold } = GLYPHS[row.what];
  return row.item === null ? seg(glyph, "faint") : seg(glyph, role, bold);
};

/**
 * An approval's input, whole, for the pane: what the call acts on (`callDetail`), then each other
 * field as `key: value`. The `cwd` that `in <cwd>` shows is left out.
 */
const inputLines = (approval: ApprovalView): ReadonlyArray<string> => {
  const head = callDetail(approval.input, approval.title);
  const input = approval.input;
  if (typeof input !== "object" || input === null || head === JSON.stringify(input)) return [head];
  const rest = Object.entries(input).filter(([key, value]) => key !== "cwd" && value !== head);
  return [
    head,
    ...rest.map(
      ([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`,
    ),
  ];
};

/** Where an approval's call runs: the directory its input names, as Codex's do, or its Thread's. */
const whereOf = (row: InboxRow, context: ItemContext) => {
  const input = approvalOf(row, context.details)?.input;
  const named =
    typeof input === "object" && input !== null && "cwd" in input && typeof input.cwd === "string"
      ? input.cwd
      : null;
  const cwd = named ?? row.thread?.cwd ?? null;
  return cwd === null ? null : `in ${tilde(cwd, context.homeDir)}`;
};

/**
 * The strip's lines for the selected row, under the list below 120 columns: its glyph, name,
 * kind, and age, then up to 3 lines of its text. Each is at most `width - 1` cells.
 */
export const itemStripLines = (
  row: InboxRow,
  context: ItemContext,
  width: number,
): ReadonlyArray<Line> => {
  const room = Math.max(1, width - 1);
  const kind = row.item === null ? "read Message" : KIND_WORDS[row.what];
  const first = clipLine(
    [
      seg(" "),
      glyphSeg(row),
      seg(" "),
      seg(row.name, undefined, true),
      seg(`  ${kind} · ${ageOf(row.createdAt, context.now)} ago`, "muted"),
    ],
    room,
    { ellipsis: true },
  );
  const wrap = (line: Line, maxLines: number) =>
    maxLines <= 0 ? [] : wrapLine([seg(" "), ...line], room, { maxLines, indent: [seg(" ")] });
  const text = flat(itemText(row, context.details));
  if (row.what === "approval") {
    const where = whereOf(row, context);
    return [
      first,
      ...wrap([seg(text), ...(where === null ? [] : [seg(`  ${where}`, "muted")])], 3),
    ];
  }
  if (row.item !== null && row.what !== "message" && row.what !== "question") {
    const summary = wrap([seg(text)], 2);
    return [first, ...summary, ...wrap([seg(flat(row.item.hint), "muted")], 3 - summary.length)];
  }
  return [first, ...wrap([seg(text)], 3)];
};

/** The pane's lines for the selected row, at most `width - 1` cells each and `height` lines. */
export const itemPaneLines = (
  row: InboxRow,
  context: ItemContext,
  /** The item's keys, as its hints show them, or none. */
  keys: Line,
  width: number,
  height = Number.POSITIVE_INFINITY,
): ReadonlyArray<Line> => {
  // A cell of margin each side.
  const room = Math.max(1, width - 2);
  const wrap = (line: Line, maxLines = Number.POSITIVE_INFINITY, indent: Line = []) =>
    wrapLine(line, room, { maxLines, indent });
  const age = ageOf(row.createdAt, context.now);
  const keyLines: ReadonlyArray<Line> = keys.length === 0 ? [] : [[], ...wrap(keys)];
  const lines: Array<Line> = [];
  switch (row.what) {
    case "approval": {
      const approval = approvalOf(row, context.details);
      const where = whereOf(row, context);
      const served = row.thread?.servedRequest ?? null;
      lines.push(
        ...wrap([glyphSeg(row), seg(` ${row.name} asks to run`, undefined, true)], 2),
        [],
        ...(approval === undefined
          ? wrap([seg(flat(row.item?.summary ?? ""))])
          : [
              ...wrap([seg(approval.tool, "accent", true)], 1),
              ...inputLines(approval).flatMap((text) => wrap([seg(flat(text))])),
            ]),
        ...(where === null ? [] : wrap([seg(where, "muted")], 2)),
        ...(served === null
          ? []
          : [
              [],
              ...wrap(
                [
                  seg("For", "muted", true),
                  seg(
                    `  ${ageOf(served.openedAt, context.now)} · from ${served.requester === "human" ? "you" : served.requester}`,
                    "muted",
                  ),
                ],
                1,
              ),
              ...wrap([seg(served.firstLine)], 3),
            ]),
      );
      break;
    }
    case "question":
    case "message": {
      const title: Line =
        row.what === "question"
          ? [glyphSeg(row), seg(` ${row.name} asks`, undefined, true)]
          : [glyphSeg(row), seg(` From ${row.name}`, undefined, true)];
      lines.push(
        ...wrap([...title, seg(` · ${age} ago`, "muted")], 2),
        ...(row.path === null ? [] : wrap([seg(row.path, "muted")], 1)),
        [],
        ...wrap([seg(itemText(row, context.details))]),
        ...(row.what === "question"
          ? [[], ...wrap([seg("It waits until you answer.", "muted")])]
          : row.item === null
            ? [[], ...wrap([seg("You have read it.", "muted")])]
            : []),
      );
      break;
    }
    default: {
      lines.push(
        ...wrap(
          [
            glyphSeg(row),
            seg(` ${row.name}`, undefined, true),
            seg(`  ${KIND_WORDS[row.what]} · ${age} ago`, "muted"),
          ],
          2,
        ),
        [],
        ...wrap([seg(flat(row.item?.summary ?? ""))]),
        ...wrap([seg(flat(row.item?.hint ?? ""), "muted")]),
      );
    }
  }
  // Its keys always show: the text gives way first, its last line ending in `…` where it is cut.
  const bodyRoom = Math.max(0, height - keyLines.length);
  const body =
    lines.length <= bodyRoom
      ? lines
      : [
          ...lines.slice(0, bodyRoom - 1),
          [...clipLine(lines[bodyRoom - 1] ?? [], room - 1), seg("…", "muted")],
        ].slice(0, bodyRoom);
  return [...body, ...keyLines]
    .slice(0, height)
    .map((line) => (line.length === 0 ? [] : [seg(" "), ...line]));
};
