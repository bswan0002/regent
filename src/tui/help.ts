/**
 * The TUI's help overlay (`?`, spec `docs/research/tui-redesign.md`, Help): a key map in place of
 * the body, read from the binding table and grouped into Move, Act on the selected Thread, Menu, View,
 * and Inbox, with a legend of every glyph. It takes two columns from 64 columns and one below, as
 * Gemini CLI's shortcuts help reflows (`ShortcutsHelp.tsx`). Taller than the body, it scrolls.
 */
import { Box, type DOMElement } from "ink";
import { createElement as h, type ReactElement, type Ref } from "react";
import { HELP_GROUPS, type HelpEntry } from "./bindings.ts";
import { cells, clipLine, type Line, padCells, seg, TextLine } from "./line.ts";
import { type GlyphStyle, PR_GLYPHS, PR_ROLES } from "./pullRequestBadge.ts";
import { NEW_MARK } from "./rows.ts";
import type { Role } from "./theme.ts";

/** Two columns from this width. */
const TWO_COLUMNS_FROM = 64;

interface LegendEntry {
  readonly glyph: string;
  readonly role: Role;
  readonly text: string;
}

/** Every glyph the TUI draws, and what it means. */
const LEGEND: ReadonlyArray<LegendEntry> = [
  { glyph: "●", role: "ok", text: "working" },
  { glyph: "◐", role: "info", text: "waiting on a Reply or a wait" },
  { glyph: "○", role: "muted", text: "idle" },
  { glyph: "◌", role: "warn", text: "cut off" },
  { glyph: "■", role: "err", text: "needs approval" },
  { glyph: "✓", role: "faint", text: "settled" },
  { glyph: "◆", role: "accent", text: "attached in Rex" },
  { glyph: "!2", role: "warn", text: "open items in your inbox" },
  { glyph: NEW_MARK, role: "accent", text: "new: you have yet to see it" },
  { glyph: "»", role: "accent", text: "a Message to you" },
  { glyph: "?", role: "info", text: "a question for you" },
];

/** A pull request's states (#792), drawn as the rows draw them. */
const pullRequestLegend = (glyphs: GlyphStyle): ReadonlyArray<LegendEntry> =>
  (["open", "draft", "merged", "closed"] as const).map((state) => ({
    glyph: PR_GLYPHS[glyphs][state],
    role: PR_ROLES[state],
    text: `pull request ${state}`,
  }));

/** A line of the box before it is wrapped to a column. */
type Row =
  | { readonly kind: "title"; readonly text: string }
  | {
      readonly kind: "entry";
      readonly keys: string;
      readonly role: Role;
      /** The cells the keys column takes, its gap included. */
      readonly keyWidth: number;
      readonly text: string;
    }
  | { readonly kind: "blank" };

type Section = ReadonlyArray<Row>;

/** The binding table's groups, then the legend. */
const sectionsOf = (entries: ReadonlyArray<HelpEntry>, glyphs: GlyphStyle) => {
  const keyWidth = Math.max(0, ...entries.map((each) => cells(each.keys))) + 2;
  const groups = HELP_GROUPS.flatMap((group) => {
    const inGroup = entries.filter((each) => each.group === group);
    if (inGroup.length === 0) return [];
    const rows: Section = [
      { kind: "title", text: group },
      ...inGroup.map((each): Row => ({
        kind: "entry",
        keys: each.keys,
        role: "accent",
        keyWidth,
        text: each.text,
      })),
    ];
    return [{ group, rows }];
  });
  const entriesOfLegend = [...LEGEND, ...pullRequestLegend(glyphs)];
  const glyphWidth = Math.max(...entriesOfLegend.map((each) => cells(each.glyph))) + 1;
  const legend: Section = [
    { kind: "title", text: "Legend" },
    ...entriesOfLegend.map((each): Row => ({
      kind: "entry",
      keys: each.glyph,
      role: each.role,
      keyWidth: glyphWidth,
      text: each.text,
    })),
  ];
  return { groups, legend };
};

/** Sections one under another, a blank line between. */
const stack = (sections: ReadonlyArray<Section>): Section =>
  sections.flatMap((section, at) =>
    at === 0 ? section : [{ kind: "blank" } as const, ...section],
  );

/** Words packed into lines of at most `width` cells; a word longer than that is cut. */
const wrapWords = (text: string, width: number): ReadonlyArray<string> => {
  const lines: Array<string> = [];
  let current = "";
  for (const word of text.split(" ")) {
    const next = current === "" ? word : `${current} ${word}`;
    if (current !== "" && cells(next) > width) {
      lines.push(current);
      current = word;
    } else current = next;
  }
  lines.push(current);
  return lines;
};

/**
 * A row as lines of at most `width` cells: an entry's text wraps at spaces, each line after the
 * first indented past the keys.
 */
const linesOf = (row: Row, width: number): ReadonlyArray<Line> => {
  switch (row.kind) {
    case "blank":
      return [[]];
    case "title":
      return [clipLine([seg(row.text, undefined, true)], width)];
    case "entry": {
      const keyWidth = Math.min(row.keyWidth, Math.max(0, width - 1));
      return wrapWords(row.text, Math.max(1, width - keyWidth)).map((text, at) =>
        clipLine(
          [
            at === 0
              ? seg(padCells(row.keys, keyWidth), row.role, true)
              : seg(" ".repeat(keyWidth)),
            seg(text),
          ],
          width,
        ),
      );
    }
  }
};

const widest = (rows: Section) =>
  Math.max(
    0,
    ...rows.flatMap((row) => linesOf(row, Number.MAX_SAFE_INTEGER).map((line) => cells(line))),
  );

/** The line padded with spaces to `width` cells. */
const padLine = (line: Line, width: number): Line =>
  cells(line) >= width ? line : [...line, seg(" ".repeat(width - cells(line)))];

/** Between the columns. */
const COLUMN_GAP = 2;

/**
 * The overlay's lines at `width` columns: a `Keys` box of `entries` and the legend, then how to
 * close it. Two columns are as wide as they need, up to the width; one column fills it. Pure, so
 * tests read it without a frame.
 */
export const helpLines = (
  entries: ReadonlyArray<HelpEntry>,
  width: number,
  glyphs: GlyphStyle = "nerd",
): ReadonlyArray<Line> => {
  const { groups, legend } = sectionsOf(entries, glyphs);
  // Inside the box: two cells of border and two of padding, and a cell of margin each side.
  const maxInner = Math.max(1, width - 6);
  let inner: number;
  let body: ReadonlyArray<Line>;
  if (width >= TWO_COLUMNS_FROM) {
    // Move, Act, and View on the left; Menu, Inbox, and the legend on the right.
    const onRight = (group: string) => group === "Menu" || group === "Inbox";
    const left = stack(groups.filter((each) => !onRight(each.group)).map((each) => each.rows));
    const right = stack([
      ...groups.filter((each) => onRight(each.group)).map((each) => each.rows),
      legend,
    ]);
    const leftNatural = widest(left) + COLUMN_GAP;
    const rightNatural = widest(right);
    inner = Math.min(leftNatural + rightNatural, maxInner);
    // Short of room, each column gives up its share.
    const leftWidth =
      inner === leftNatural + rightNatural
        ? leftNatural
        : Math.round((inner * leftNatural) / (leftNatural + rightNatural));
    const leftLines = left.flatMap((row) => linesOf(row, leftWidth - COLUMN_GAP));
    const rightLines = right.flatMap((row) => linesOf(row, inner - leftWidth));
    body = Array.from({ length: Math.max(leftLines.length, rightLines.length) }, (_, at) => [
      ...padLine(leftLines[at] ?? [], leftWidth),
      ...(rightLines[at] ?? []),
    ]);
  } else {
    inner = maxInner;
    body = stack([...groups.map((each) => each.rows), legend]).flatMap((row) =>
      linesOf(row, inner),
    );
  }
  const box = inner + 4;
  const indent = " ".repeat(Math.max(0, Math.floor((width - box) / 2)));
  const title = "╭─ Keys ";
  return [
    [seg(indent), seg(`${title}${"─".repeat(Math.max(0, box - cells(title) - 1))}╮`, "faint")],
    ...body.map((line) => [
      seg(indent),
      seg("│ ", "faint"),
      ...padLine(line, inner),
      seg(" │", "faint"),
    ]),
    [seg(indent), seg(`╰${"─".repeat(Math.max(0, box - 2))}╯`, "faint")],
    [seg(`${indent}  `), seg("? or Esc closes", "muted")],
  ];
};

/** What the overlay shows, and where it is scrolled to. */
export interface HelpProps {
  readonly entries: ReadonlyArray<HelpEntry>;
  readonly columns: number;
  /** The first line shown. */
  readonly offset: number;
  /** The lines there is room for. */
  readonly height: number;
  /** The overlay's box, which the app measures for its height. */
  readonly boxRef: Ref<DOMElement>;
  /** How the legend draws a pull request's state. Defaults to its Nerd Font glyph. */
  readonly glyphs?: GlyphStyle;
}

/** The furthest the overlay scrolls: its last line at the bottom. */
export const helpScrollMax = (
  entries: ReadonlyArray<HelpEntry>,
  columns: number,
  height: number,
  glyphs: GlyphStyle = "nerd",
): number => Math.max(0, helpLines(entries, columns, glyphs).length - height);

/** The overlay, from `offset` but never past its end, in place of the body. */
export const Help = ({
  entries,
  columns,
  offset,
  height,
  boxRef,
  glyphs,
}: HelpProps): ReactElement => {
  const lines = helpLines(entries, columns, glyphs);
  // A resize reflows the overlay, so an offset from before it may be past the end.
  const first = Math.min(offset, Math.max(0, lines.length - height));
  return h(
    Box,
    {
      ref: boxRef,
      flexDirection: "column",
      flexGrow: 1,
      flexShrink: 1,
      flexBasis: 0,
      overflow: "hidden",
    },
    ...lines
      .slice(first, first + height)
      .map((line, at) => h(TextLine, { key: String(at), line, width: columns })),
  );
};
