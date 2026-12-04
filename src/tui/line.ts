/**
 * Lines of styled segments, measured in terminal cells by `string-width`, as Ink measures them,
 * never by `.length`. A wide glyph takes two cells and is kept or dropped whole.
 */
import { Text } from "ink";
import { createElement as h, type ReactElement } from "react";
import stringWidth from "string-width";
import { type Role, theme } from "./theme.ts";

export interface Seg {
  readonly text: string;
  readonly role?: Role;
  readonly bold?: boolean;
  readonly underline?: boolean;
  readonly italic?: boolean;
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

/** CSI and OSC escape sequences, which `string-width` gives no cells. */
const ESCAPE = /(\u001B\[[0-?]*[ -/]*[@-~]|\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\))/;

/**
 * The longest start of `text` that takes at most `width` cells. Escape sequences are kept whole,
 * those after the cut too, so a style opened is still closed.
 */
const clipText = (text: string, width: number) => {
  let kept = "";
  let used = 0;
  let full = false;
  for (const piece of text.split(ESCAPE)) {
    if (ESCAPE.test(piece)) {
      kept += piece;
      continue;
    }
    for (const { segment } of graphemes.segment(piece)) {
      const size = stringWidth(segment);
      if (full || used + size > width) {
        full = true;
        break;
      }
      kept += segment;
      used += size;
    }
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
    if (cells(start) === 0 && last !== undefined)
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
export const padCells = (text: string, width: number): string =>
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
export const TextLine = ({ line, width, ellipsis, role, bold }: TextLineProps): ReactElement =>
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
          ...(part.underline === undefined ? {} : { underline: part.underline }),
          ...(part.italic === undefined ? {} : { italic: part.italic }),
        },
        part.text,
      ),
    ),
  );

/** A full-width rule. */
export const Rule = ({ width }: { readonly width: number }): ReactElement =>
  h(TextLine, { line: [seg("─".repeat(Math.max(0, width)), "faint")], width });
