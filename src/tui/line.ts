/**
 * Cell-measured lines (spec `docs/research/tui-redesign.md`, Layout and Testing): a line is a list
 * of styled segments, and the pure functions here fit and clip one to a width in terminal cells,
 * as `string-width` (which Ink uses) measures them, never `.length`. A wide glyph takes two cells
 * and is kept or dropped whole. `TextLine` is the one component that draws a line.
 */
import { Text } from "ink";
import { createElement as h } from "react";
import stringWidth from "string-width";
import { type Role, theme } from "./theme.ts";

/** A run of text in one style. */
export interface Seg {
  readonly text: string;
  readonly role?: Role;
  readonly bold?: boolean;
}

export type Line = ReadonlyArray<Seg>;

export const seg = (text: string, role?: Role, bold?: boolean): Seg => ({
  text,
  ...(role === undefined ? {} : { role }),
  ...(bold === undefined ? {} : { bold }),
});

/** The terminal cells a text or line takes. Escape sequences take none. */
export const cells = (text: string | Line): number =>
  typeof text === "string"
    ? stringWidth(text)
    : text.reduce((sum, { text: part }) => sum + stringWidth(part), 0);

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** The longest start of `text` that takes at most `width` cells. */
const clipText = (text: string, width: number) => {
  let kept = "";
  let used = 0;
  for (const { segment } of graphemes.segment(text)) {
    const size = stringWidth(segment);
    if (used + size > width) break;
    kept += segment;
    used += size;
  }
  return kept;
};

export interface ClipOptions {
  /** End a clipped line in `…`, styled as the character before it. */
  readonly ellipsis?: boolean;
}

/** The line cut to at most `width` cells; a line that fits comes back as it is. */
export const clipLine = (line: Line, width: number, options: ClipOptions = {}): Line => {
  if (cells(line) <= width) return line;
  if (width <= 0) return [];
  const mark = options.ellipsis === true ? "…" : "";
  let room = width - cells(mark);
  const kept: Array<Seg> = [];
  for (const part of line) {
    const size = cells(part.text);
    if (size <= room) {
      if (part.text !== "") kept.push(part);
      room -= size;
      continue;
    }
    const start = clipText(part.text, room);
    const last = kept.at(-1);
    // Cut at a segment's start, the mark ends the segment before, as Ink's `truncate-end` does.
    if (start === "" && last !== undefined)
      kept[kept.length - 1] = { ...last, text: last.text + mark };
    else kept.push({ ...part, text: start + mark });
    break;
  }
  return kept;
};

/** The line clipped to `width` cells, then padded with spaces to exactly `width`. */
export const fitLine = (line: Line, width: number, options: ClipOptions = {}): Line => {
  const clipped = clipLine(line, width, options);
  const room = Math.max(0, width) - cells(clipped);
  return room === 0 ? clipped : [...clipped, seg(" ".repeat(room))];
};

/** `text` padded with spaces to at least `width` cells, as `padEnd` pads characters. */
export const padCells = (text: string, width: number) =>
  text + " ".repeat(Math.max(0, width - cells(text)));

export interface TextLineProps {
  readonly line: Line;
  /** The cells the line may take; it is clipped to them. Without it, the line wraps instead. */
  readonly width?: number;
  readonly ellipsis?: boolean;
  /** A role for the whole line, under its segments' own. */
  readonly role?: Role;
  readonly bold?: boolean;
}

/** Draws a line: one Ink `Text` of its segments, on one row unless it has no width to keep to. */
export const TextLine = ({ line, width, ellipsis, role, bold }: TextLineProps) =>
  h(
    Text,
    {
      ...(role === undefined ? {} : theme[role]),
      ...(bold === undefined ? {} : { bold }),
      wrap: width === undefined ? "wrap" : "truncate-end",
    },
    ...(width === undefined
      ? line
      : clipLine(line, width, ellipsis === true ? { ellipsis } : {})
    ).map((part) =>
      h(
        Text,
        {
          ...(part.role === undefined ? {} : theme[part.role]),
          ...(part.bold === undefined ? {} : { bold: part.bold }),
        },
        part.text,
      ),
    ),
  );
