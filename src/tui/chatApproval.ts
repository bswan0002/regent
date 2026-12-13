/**
 * A pending call, drawn where the conversation stops. Like t3code's
 * TimelinePendingApprovalRow it is a card in the timeline, whatever the composer holds.
 * The full request comes first, so that what runs and where end beside the choices.
 */
import { type ApprovalView, callDetail } from "../approvals/approvals.ts";
import { barred, chatMarkdown, type MarkdownRow } from "./chatMarkdown.ts";
import type { ChatLine } from "./chatTimeline.ts";
import { cells, clipLine, flat, type Line, seg } from "./line.ts";
import type { Role } from "./theme.ts";

/** Spell out what a terminal would hide or act on. */
export const literal = (value: string) =>
  value.replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, (ch) =>
    ch === "\n" ? ch : "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"),
  );

/** The most Chat lays out for one decision or Question. */
export const fitsReview = (text: string) =>
  text.length <= 65_536 && text.split("\n", 2049).length <= 2048;

export interface CallText {
  readonly tool: string;
  readonly body: string;
  /** Where in `body` the short card starts: the operation, then its directory. */
  readonly operation: number;
  readonly directory: number;
  /** False when the request had to stand in for an operation. */
  readonly named: boolean;
  /** The operation goes on, in the request above it. */
  readonly shortened: boolean;
}

const HEAD_CHARS = 1024;
const HEAD_LINES = 8;

/** A row of text that reads only one way, with no escape, line break or space at its edge. */
const unmistakable = (value: unknown): value is string =>
  typeof value === "string" &&
  value !== "" &&
  value.trim() === value &&
  !value.includes("\n") &&
  !value.includes("\\u") &&
  literal(value) === value;

/** Whether the operation and directory already say everything the request holds. */
const complete = (input: unknown, head: string) =>
  typeof input === "object" &&
  input !== null &&
  "command" in input &&
  input.command === head &&
  unmistakable(head) &&
  Object.entries(input).every(
    ([key, value]) =>
      key === "command" || (key === "cwd" && unmistakable(value) && value.startsWith("/")),
  );

/** The whole request, or null when it is too large to review here. */
export const callText = (
  { tool, input, title, reason }: Pick<ApprovalView, "tool" | "input" | "title" | "reason">,
  cwd: string | null,
): CallText | null => {
  const full = JSON.stringify(input, null, 2) ?? "";
  const name = flat(literal(tool));
  if (!fitsReview(full) || name.length > 512) return null;
  const detail = callDetail(input, title);
  // Without a command, path or title, the request is its own description.
  const unnamed = detail === JSON.stringify(input) || detail.trim() === "";
  // The row beside the directory has to say something, so leave blank lines at either end to
  // the request. A space at the edge of a name is part of it, so show it quoted.
  const lines = detail.split("\n");
  const first = lines.findIndex((line) => line.trim());
  const some = lines.slice(first, first + HEAD_LINES);
  const head = some
    .slice(0, some.findLastIndex((line) => line.trim()) + 1)
    .join("\n")
    .slice(0, HEAD_CHARS);
  const operation = !head.includes("\n") && head.trim() !== head ? JSON.stringify(head) : head;
  const before = [
    title && title !== detail && (unnamed || !title.includes(detail)) ? literal(title) : null,
    reason ? literal(reason) : null,
  ].filter((part) => part !== null);
  const request = unnamed || !complete(input, head) ? literal(full) : null;
  const start = [...before, ...(unnamed || !request ? [] : [request])].join("\n");
  const shown = unnamed ? literal(full) : literal(operation);
  const body = start ? start + "\n" + shown : shown;
  // A title or reason can be long too.
  if (body.length > 80_000) return null;
  return {
    tool: name,
    body: cwd ? body + "\nIn  " + literal(unmistakable(cwd) ? cwd : JSON.stringify(cwd)) : body,
    operation: start ? start.length + 1 : 0,
    directory: body.length + 1,
    named: !unnamed,
    shortened: !unnamed && head !== detail,
  };
};

// Offsets below the text's own, which start at 0. A tool name takes at most 512 units.
const TITLE = -8192;
const TOOL = -4096;

/** Whether part of the card, under its title, is above this line. */
export const cardContinues = ({ offset }: ChatLine) => offset > TITLE;

/** Whether the line is some of the operation itself, not the card's frame or the request. */
export const showsOperation = (line: ChatLine, id: string, call: CallText | string) =>
  typeof call !== "string" &&
  line.id === id &&
  line.offset >= call.operation &&
  line.offset < call.directory;

/** The index of the operation's last row, which its directory follows. */
export const operationEnd = (lines: readonly ChatLine[], id: string, call: CallText | string) =>
  lines.findLastIndex((line) => showsOperation(line, id, call));

/** End a row with a mark that more was left out, on the row itself so that it cannot wrap away. */
const unfinished = (row: MarkdownRow, width: number, mark = " …"): MarkdownRow => ({
  ...row,
  line: [...clipLine(row.line, Math.max(0, width - cells(mark))), seg(mark, "muted")],
});

/** The short card's rows for each part, the last one marked when there is more. */
const short = (rows: readonly MarkdownRow[], most: number, width: number) =>
  rows.length <= most ? rows : [...rows.slice(0, most - 1), unfinished(rows[most - 1]!, width)];

export interface Card {
  readonly id: string;
  readonly width: number;
  /** " 1 of 2", when several calls wait. */
  readonly place: string;
  /** What to say instead, while there is no request to show. */
  readonly call: CallText | string;
  /** The choices are under the card, so it shows everything. */
  readonly deciding: boolean;
  readonly stale: boolean;
  /** How to reach the choices, while the composer holds something else. */
  readonly footer: string;
}

export const approvalCard = (card: Card): readonly ChatLine[] => {
  const { id, width, deciding, stale } = card;
  const call = typeof card.call === "string" ? null : card.call;
  const tool = call?.tool;
  const role: Role = stale ? "muted" : "warn";
  const base = { id, at: Number.MAX_SAFE_INTEGER };
  const room = Math.max(1, width - 2);
  const edge = (corner: string, text: string): Line => {
    const line = clipLine([seg(corner + " ", role), seg(text, role, true)], width, {
      ellipsis: true,
    });
    const fill = width - cells(line) - 1;
    return corner === "┌" && fill > 0
      ? [...line, seg(" " + "─".repeat(fill), stale ? "faint" : role)]
      : line;
  };
  const plainTitle = "Approval" + card.place + (stale ? " · no longer open" : "");
  const title = tool ? plainTitle + " · " + tool : plainTitle;
  const longTool = tool !== undefined && cells(title) > room;
  const rows = chatMarkdown(
    typeof card.call === "string" ? card.call : card.call.body,
    room,
    "literal",
  );
  const last = call
    ? rows.findLastIndex(({ offset }) => offset >= call.operation && offset < call.directory)
    : -1;
  const named = rows.map((row, index) => {
    if (!call?.named || row.offset < call.operation || row.offset >= call.directory) return row;
    const bold = { ...row, line: row.line.map((part) => ({ ...part, bold: true })) };
    return call.shortened && index === last
      ? unfinished(bold, room, room < 40 ? " …" : " … whole above")
      : bold;
  });
  const shown =
    deciding || !call
      ? named
      : [
          ...short(
            named.filter(({ offset }) => offset >= call.operation && offset < call.directory),
            3,
            room,
          ),
          ...short(
            named.filter(({ offset }) => offset >= call.directory),
            2,
            room,
          ),
        ];
  const toolRows = longTool
    ? chatMarkdown("Tool  " + JSON.stringify(tool), room, "literal").map((row) => ({
        ...row,
        offset: row.offset + TOOL,
      }))
    : [];
  return [
    { ...base, line: [], offset: TITLE - 1 },
    { ...base, line: edge("┌", longTool ? plainTitle : title), offset: TITLE },
    ...[...toolRows, ...shown].map((row): ChatLine => ({
      ...base,
      ...barred(row, "│ ", role),
    })),
    ...(deciding
      ? []
      : [
          {
            ...base,
            line: edge("└", card.footer),
            offset: Number.MAX_SAFE_INTEGER,
            decoration: "language" as const,
          },
        ]),
  ];
};
