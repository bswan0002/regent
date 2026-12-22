/**
 * Lines of styled segments, measured in terminal cells by `string-width`, as Ink measures them,
 * never by `.length`. A wide glyph takes two cells and is kept or dropped whole.
 */
import chalk from "chalk";
import { Text } from "ink";
import { createElement as h, type ReactElement, useContext } from "react";
import stringWidth from "string-width";
import { Age } from "./age.ts";
import { isHex, type Role, type Theme, ThemeContext } from "./theme.ts";

export interface Seg {
  readonly text: string;
  /** The visible age, updated independently of this line. */
  readonly age?: (now: number) => string;
  readonly role?: Role;
  readonly bold?: boolean;
  readonly underline?: boolean;
  readonly italic?: boolean;
  /** A role under the segment's own, such as the hover's tint on a header tab (#788). */
  readonly tint?: Role;
  /**
   * A URL the segment links to with OSC 8 (#792), so a terminal such as Rex opens it on Cmd-click.
   * Only a checked URL: it is written into the escape as it is.
   */
  readonly link?: string;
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

/** The text wrapped in an OSC 8 hyperlink to `url`, which takes no cells. */
const hyperlink = (url: string, text: string): string =>
  `\u001B]8;;${url}\u0007${text}\u001B]8;;\u0007`;

/** Chat's rows have already been measured. Format them with the same styles
 * Ink uses, without mounting another React Text per word on each stream update. */
export const formattedLine = (line: Line, plain: boolean, theme: Theme) =>
  line
    .map((part) => {
      if (plain || !part.text) return part.text;
      const style = theme[part.role ?? "text"];
      const background = (part.tint && theme[part.tint].backgroundColor) ?? style.backgroundColor;
      let paint = chalk;
      if (style.color) paint = isHex(style.color) ? paint.hex(style.color) : paint[style.color];
      if (background) paint = paint.bgHex(background);
      if (style.inverse) paint = paint.inverse;
      if (style.dimColor) paint = paint.dim;
      if (part.bold) paint = paint.bold;
      if (part.underline) paint = paint.underline;
      if (part.italic) paint = paint.italic;
      return paint(part.link ? hyperlink(part.link, part.text) : part.text);
    })
    .join("");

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

/**
 * Plain text cut to at most `width` cells by dropping its middle for `…`, so both ends still
 * show: a command's program and its last argument.
 */
export const clipMiddle = (text: string, width: number): string => {
  if (stringWidth(text) <= width) return text;
  if (width <= 0) return "";
  const parts = [...graphemes.segment(text)].map(({ segment }) => segment);
  const room = width - 1;
  const head = clipText(text, Math.ceil(room / 2));
  let tail = "";
  let used = 0;
  for (const part of parts.toReversed()) {
    const size = stringWidth(part);
    if (used + size > Math.floor(room / 2)) break;
    tail = part + tail;
    used += size;
  }
  return `${head}…${tail}`;
};

// Keep a partially visible age within its cut even when its digits change.
const cut = (part: Seg, start: string, mark: string): Seg => {
  const { age, ...style } = part;
  const text = start + mark;
  if (!age || start.length === 0) return { ...style, text };
  return { ...style, text, age: (now) => age(now).slice(0, start.length) + mark };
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
      kept[kept.length - 1] = cut(last, last.text, mark);
    else kept.push(cut(part, start, mark));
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

/**
 * The line with each word wider than `widest` cells split into pieces that fit, so `wrapLine`
 * breaks it rather than cutting it: what is shown is whole.
 */
export const breakingWords = (line: Line, widest: number): Line =>
  line.flatMap((part) =>
    part.text.split(/( +)/).flatMap((token) => {
      if (token === "") return [];
      if (cells(token) <= widest) return [{ ...part, text: token }];
      const pieces: Array<Seg> = [];
      let piece = "";
      for (const { segment } of graphemes.segment(token)) {
        if (piece !== "" && cells(piece) + cells(segment) > widest) {
          pieces.push({ ...part, text: piece });
          piece = "";
        }
        piece += segment;
      }
      return [...pieces, { ...part, text: piece }];
    }),
  );

export interface WrapOptions {
  /** The most lines to take. The last one ends in `…` when words are left over. */
  readonly maxLines?: number;
  /** What each line after the first starts with, such as spaces that hang it under the first. */
  readonly indent?: Line;
}

/**
 * The line wrapped at spaces into lines of at most `width` cells, each segment keeping its style.
 * A word too long for a line is cut. Spaces at a break are dropped.
 */
export const wrapLine = (
  line: Line,
  width: number,
  options: WrapOptions = {},
): ReadonlyArray<Line> => wrapResult(line, width, options).lines;

/** The caller can distinguish an omitted argument from an ellipsis in the input. */
export const wrapResult = (line: Line, width: number, options: WrapOptions = {}) => {
  const maxLines = options.maxLines ?? Number.POSITIVE_INFINITY;
  const indent = options.indent ?? [];
  const tokens = line.flatMap((part) =>
    part.text
      .split(/( +)/)
      .filter((text) => text !== "")
      .map((text) => ({ ...part, text })),
  );
  const lines: Array<Line> = [];
  let current: Array<Seg> = [];
  let clipped = false;
  const emit = () => {
    const visible = clipLine(current, width, { ellipsis: true });
    if (visible !== current) clipped = true;
    lines.push(visible);
  };
  // The current line has no word yet, so the next goes on it however long.
  let empty = true;
  // Spaces wait for the word after them, so a line never ends in them.
  let spaces: Array<Seg> = [];
  for (const token of tokens) {
    if (token.text.startsWith(" ")) {
      spaces.push(token);
      continue;
    }
    if (empty || cells(current) + cells(spaces) + cells(token.text) <= width) {
      current.push(...spaces, token);
      empty = false;
      spaces = [];
      continue;
    }
    if (lines.length + 1 >= maxLines) {
      // Words are left over, so the last line ends in `…`, in its last word's style.
      lines.push([...clipLine(current, width - 1), cut(current.at(-1)!, "", "…")]);
      return { lines, clipped: true };
    }
    emit();
    current = [...indent, token];
    spaces = [];
  }
  emit();
  return { lines, clipped };
};

/** Daemon text on one line: a body, summary, or hint may hold newlines. */
export const flat = (text: string): string => text.replace(/\s+/g, " ").trim();

/**
 * Daemon text wrapped with its line breaks kept, and a run of blank lines drawn as one. A word too
 * long for a line is broken, not cut. The last line ends in `…` when text is left over.
 */
export const wrapText = (
  text: string,
  width: number,
  maxLines = Number.POSITIVE_INFINITY,
): ReadonlyArray<Line> => {
  const lines = text
    .trim()
    .replace(/\n\s*\n/g, "\n\n")
    .split("\n")
    .flatMap((line) => wrapLine(breakingWords([seg(flat(line))], width), width));
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines);
  while (kept.at(-1)?.length === 0) kept.pop();
  const last = kept.pop();
  return last === undefined ? [] : [...kept, [...clipLine(last, width - 1), seg("…")]];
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
export const TextLine = ({ line, width, ellipsis, role, bold }: TextLineProps): ReactElement => {
  const theme = useContext(ThemeContext);
  return h(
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
          ...(part.tint === undefined ? {} : theme[part.tint]),
          ...(part.role === undefined ? (role === undefined ? theme.text : {}) : theme[part.role]),
          ...(part.bold === undefined ? {} : { bold: part.bold }),
          ...(part.underline === undefined ? {} : { underline: part.underline }),
          ...(part.italic === undefined ? {} : { italic: part.italic }),
        },
        part.age
          ? h(Age, { age: part.age, text: part.text })
          : part.link === undefined || part.text === ""
            ? part.text
            : hyperlink(part.link, part.text),
      ),
    ),
  );
};

/** Where a rule meets the `│` that splits the body, and the junction drawn there. */
export interface Split {
  /** The cells before the junction. */
  readonly at: number;
  readonly junction: "┬" | "┴";
}

/** A full-width rule, with a junction where the body's split meets it. */
export const Rule = ({
  width,
  split,
  marked = 0,
}: {
  readonly width: number;
  readonly split?: Split | null;
  /** Its first cells drawn `━` in the accent: a move's insertion line above the list's top row. */
  readonly marked?: number;
}): ReactElement => {
  const all = Math.max(0, width);
  const text =
    split == null || split.at >= all
      ? "─".repeat(all)
      : `${"─".repeat(split.at)}${split.junction}${"─".repeat(all - split.at - 1)}`;
  const mark = Math.min(Math.max(0, marked), all, split == null ? all : split.at);
  const line: Line =
    mark === 0
      ? [seg(text, "faint")]
      : [seg("━".repeat(mark), "accent", true), seg(text.slice(mark), "faint")];
  return h(TextLine, { line, width });
};
