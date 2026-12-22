/** The Inbox view at each terminal width (docs/research/tui-redesign.md). */
import { type ApprovalView, callDetail } from "../approvals/approvals.ts";
import { ageSegment } from "./age.ts";
import {
  approvalDirectory,
  GROUP_TITLES,
  type InboxDetails,
  type InboxRow,
  type ItemWhat,
  matchesApproval,
} from "./inboxRows.ts";
export {
  inboxRows,
  noDetails,
  oldestFor,
  unreadMessage,
  type InboxDetails,
  type InboxRow,
} from "./inboxRows.ts";
import {
  breakingWords,
  cells,
  clipLine,
  flat,
  type Line,
  padCells,
  seg,
  wrapLine,
  wrapResult,
  wrapText,
} from "./line.ts";
import { isNew } from "./fleetModel.ts";
import { NEW_MARK } from "./rows.ts";
import type { Role } from "./theme.ts";

const GLYPHS: Readonly<Record<ItemWhat, { glyph: string; role: Role; bold?: boolean }>> = {
  approval: { glyph: "■", role: "err" },
  question: { glyph: "?", role: "info", bold: true },
  message: { glyph: "»", role: "accent", bold: true },
  budget: { glyph: "⏸", role: "warn" },
  failure: { glyph: "✗", role: "err" },
  other: { glyph: "!", role: "warn" },
};

/** Only a matching pending call can show a directory or enable the allow shortcuts. */
export const approvalOf = (row: InboxRow, approvals?: InboxDetails["approvals"]) => {
  if (row.approvalId === null) return null;
  const call = approvals?.get(row.approvalId);
  return call && !matchesApproval(row, call) ? null : call;
};

/** The call, the question or the Message's body, or null until the Daemon has said what it is. */
const describedText = (row: InboxRow, details: InboxDetails): string | null => {
  const approval = approvalOf(row, details.approvals);
  if (approval) return `${approval.tool}: ${callDetail(approval.input, approval.title)}`;
  if (row.questionId !== null) return details.questions.get(row.questionId)?.task ?? null;
  if (row.messageId !== null) {
    return details.messages.find((each) => each.id === row.messageId)?.body ?? null;
  }
  return null;
};

/** The item's text, or its summary in the text's place. */
const itemText = (row: InboxRow, details: InboxDetails): string =>
  describedText(row, details) ?? row.item?.summary ?? "";

/** Whether `itemText` is the item's own text. A problem has only its summary. */
const described = (row: InboxRow, details: InboxDetails) =>
  row.group === "problems" || describedText(row, details) !== null;

const visible = (text: string) => text.replace(/[\s…]/g, "").length;

/** Whether the lines show enough of `text` to read, not a letter and where it was cut. */
const showsText = (lines: ReadonlyArray<Line>, text: string) =>
  visible(lines.flatMap((line) => line.map((part) => part.text)).join("")) >=
  Math.min(TEXT_MIN, Math.max(1, visible(text)));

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

/** Whether the row is an open item the user has yet to see. */
const newRow = (row: InboxRow) => row.item !== null && isNew(row.item);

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
    ...(newRow(row) ? [seg(NEW_MARK, "accent", true), seg(" ")] : [seg(GAP)]),
    seg(padCells(row.name, nameWidth), read ? "faint" : undefined, chosen ? true : undefined),
  ];
  const age = ageSegment(row.createdAt, now, AGE_CELLS);
  const textRoom = room - cells(head) - cells(GAP) - cells(GAP) - cells(age.text);
  if (textRoom >= TEXT_MIN) {
    const text = clipLine([seg(flat(itemText(row, details)), "muted")], textRoom, {
      ellipsis: true,
    });
    return [...head, seg(GAP), ...text, seg(" ".repeat(textRoom - cells(text))), seg(GAP), age];
  }
  // Too narrow for the text: the age if it fits, then the name cut.
  const ageRoom = room - cells(head) - cells(GAP) - cells(age.text);
  return clipLine(ageRoom >= 0 ? [...head, seg(GAP), age] : head, room);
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
    const fresh = inGroup.filter(newRow).length;
    return [
      [
        {
          key: null,
          line: clipLine(
            [
              seg(" "),
              seg(`${GROUP_TITLES[group]} · ${inGroup.length}`, undefined, true),
              ...(fresh === 0 ? [] : [seg(` · ${fresh} new`, "accent", true)]),
            ],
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
    : [[seg("   Press ", "muted"), seg("a", "accent", true), seg(" for read Messages.", "muted")]]),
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

const missingCall = (call: null | undefined) =>
  call === undefined ? seg("Loading approval…", "muted") : seg("Approval unavailable", "warn");

interface ItemDetail {
  readonly lines: ReadonlyArray<Line>;
  /** Allow only a matching call whose preview and directory fit on the screen. */
  readonly allow?: boolean;
  /** Whether the item's own text is among the lines, not its summary in the text's place. */
  readonly legible?: boolean;
}

/** Keep the directory in view even if the command has to give way. */
const directoryLines = (cwd: string | null, width: number, limit: number) =>
  cwd === null
    ? []
    : wrapLine(breakingWords([seg("in " + cwd, "muted")], width), width, { maxLines: limit });

/**
 * The strip's lines for the selected row, under the list below 120 columns: its glyph, name,
 * kind, and age, then up to 3 lines of its text. Each is at most `width - 1` cells.
 */
export const itemStrip = (row: InboxRow, context: ItemContext, width: number): ItemDetail => {
  const room = Math.max(1, width - 1);
  const kind = row.item === null ? "read Message" : KIND_WORDS[row.what];
  const first = clipLine(
    [
      seg(" "),
      glyphSeg(row),
      seg(" "),
      seg(row.name, undefined, true),
      seg(`  ${kind} · `, "muted"),
      ageSegment(row.createdAt, context.now),
      seg(" ago", "muted"),
    ],
    room,
    { ellipsis: true },
  );
  const wrap = (line: Line, maxLines: number) =>
    maxLines <= 0 ? [] : wrapLine([seg(" "), ...line], room, { maxLines, indent: [seg(" ")] });
  const text = flat(itemText(row, context.details));
  if (row.what === "approval") {
    const approval = approvalOf(row, context.details.approvals);
    if (!approval) return { lines: [first, ...wrap([missingCall(approval)], 3)] };
    const cwd = approvalDirectory(row, approval, context.homeDir);
    const inset = Math.max(1, room - 1);
    const preview = wrapResult(
      [seg(text), ...(cwd === null ? [] : breakingWords([seg(`  in ${cwd}`, "muted")], inset))],
      inset,
      { maxLines: 3 },
    );
    const directory = preview.clipped ? directoryLines(cwd, inset, 2) : [];
    const call = preview.clipped
      ? wrapLine([seg(text)], inset, { maxLines: 3 - directory.length })
      : preview.lines;
    return {
      lines: [first, ...[...call, ...directory].map((line) => [seg(" "), ...line])],
      allow: !preview.clipped,
      legible: showsText(call, text),
    };
  }
  if (row.item !== null && row.what !== "message" && row.what !== "question") {
    const summary = wrap([seg(text)], 2);
    return {
      lines: [first, ...summary, ...wrap([seg(flat(row.item.hint), "muted")], 3 - summary.length)],
      legible: showsText(summary, text),
    };
  }
  const body = wrap([seg(text)], 3);
  return {
    lines: [first, ...body],
    legible: described(row, context.details) && showsText(body, text),
  };
};

/** The pane's lines for the selected row, at most `width - 1` cells each and `height` lines. */
export const itemPane = (
  row: InboxRow,
  context: ItemContext,
  /** The item's keys, as its hints show them, or none. */
  keys: Line,
  width: number,
  height = Number.POSITIVE_INFINITY,
  clippedKeys: Line = [],
): ItemDetail => {
  // A cell of margin each side.
  const room = Math.max(1, width - 2);
  const wrap = (line: Line, maxLines = Number.POSITIVE_INFINITY, indent: Line = []) =>
    wrapLine(line, room, { maxLines, indent });
  const age = ageSegment(row.createdAt, context.now);
  const keyLines = keys.length === 0 ? [] : [[], ...wrap(keys)];
  const bodyRoom = Math.max(0, height - keyLines.length);
  let allow = false;
  // Where the item's text starts: past the last line shown, it can't be read.
  let textAt = Number.POSITIVE_INFINITY;
  const lines: Array<Line> = [];
  switch (row.what) {
    case "approval": {
      const approval = approvalOf(row, context.details.approvals);
      const cwd = approval ? approvalDirectory(row, approval, context.homeDir) : null;
      const served = row.thread?.servedRequest ?? null;
      const heading = [glyphSeg(row), seg(` ${row.name} asks to run`, undefined, true)];
      lines.push(...wrap(heading, 2), []);
      if (!approval) {
        lines.push(...wrap([missingCall(approval)]));
        break;
      }
      textAt = lines.length;
      const tool = wrapResult([seg(approval.tool, "accent", true)], room, { maxLines: 1 });
      const input = inputLines(approval).map((text) => wrapResult([seg(flat(text))], room));
      const directory = directoryLines(cwd, room, bodyRoom + 1);
      lines.push(...tool.lines, ...input.flatMap((part) => part.lines), ...directory);
      allow = lines.length <= bodyRoom && !tool.clipped && !input.some((part) => part.clipped);
      if (!allow) {
        const path = directoryLines(cwd, room, 2);
        const call = wrap(
          [seg(flat(itemText(row, context.details)))],
          Math.max(1, bodyRoom - path.length - 1),
        );
        const compact = [...wrap(heading, 1), ...call, ...path, [], ...wrap(clippedKeys)];
        return {
          lines: compact.slice(0, height).map((line) => [seg(" "), ...line]),
          legible: height > 1,
        };
      }
      // A truncated Request below a fully visible call does not obscure the call.
      if (lines.length === bodyRoom) break;
      lines.push(
        ...(served === null
          ? []
          : [
              [],
              ...wrap(
                [
                  seg("For", "muted", true),
                  seg("  ", "muted"),
                  ageSegment(served.openedAt, context.now),
                  seg(
                    ` · from ${served.requester === "human" ? "you" : served.requester}`,
                    "muted",
                  ),
                ],
                1,
              ),
              ...wrapText(served.excerpt ?? served.firstLine, room),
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
        ...wrap([...title, seg(" · ", "muted"), age, seg(" ago", "muted")], 2),
        ...(row.path === null ? [] : wrap([seg(row.path, "muted")], 1)),
        [],
      );
      if (described(row, context.details)) textAt = lines.length;
      lines.push(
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
            seg(`  ${KIND_WORDS[row.what]} · `, "muted"),
            age,
            seg(" ago", "muted"),
          ],
          2,
        ),
        [],
      );
      textAt = lines.length;
      lines.push(
        ...wrap([seg(flat(row.item?.summary ?? ""))]),
        ...wrap([seg(flat(row.item?.hint ?? ""), "muted")]),
      );
    }
  }
  // Its keys always show: the text gives way first, its last line ending in `…` where it is cut.
  const body =
    lines.length <= bodyRoom
      ? lines
      : [
          ...lines.slice(0, bodyRoom - 1),
          [...clipLine(lines[bodyRoom - 1] ?? [], room - 1), seg("…", "muted")],
        ].slice(0, bodyRoom);
  return {
    allow,
    legible: textAt < bodyRoom,
    lines: [...body, ...keyLines]
      .slice(0, height)
      .map((line) => (line.length === 0 ? [] : [seg(" "), ...line])),
  };
};
