/**
 * As in t3code's ComposerPromptEditorTiptap, edits replace the current selection and
 * paste is a distinct operation. The terminal has no DOM to supply selection and
 * hit testing. Like pi-tui's Editor, use the same visual rows for drawing and motion.
 */
import * as NodeUtil from "node:util";
import type { Key } from "ink";
import type { Mention } from "../headless/mentions.ts";
import { cells, type Line, seg, type Seg } from "./line.ts";

/** Both ends of the selection are UTF-16 offsets on grapheme boundaries. */
interface Snapshot {
  readonly text: string;
  readonly cursor: number;
  readonly anchor: number;
  /** What the author accepted from the picker, in order. Only `acceptMention` makes one. */
  readonly mentions: ReadonlyArray<Mention>;
}

/** Text with what was selected in it, as a Message keeps it. */
export type Authored = Pick<Snapshot, "text" | "mentions">;

export interface Draft extends Snapshot {
  readonly warning?: string;
  readonly preferredColumn?: number;
  /** Text offset of the previous viewport's first row, so a resize can rewrap it. */
  readonly top: number;
  readonly undo: ReadonlyArray<Snapshot>;
  readonly redo: ReadonlyArray<Snapshot>;
}

export const emptyDraft: Draft = {
  text: "",
  cursor: 0,
  anchor: 0,
  mentions: [],
  top: 0,
  undo: [],
  redo: [],
};

const maxLength = 65_536;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const words = new Intl.Segmenter(undefined, { granularity: "word" });

/** Keep at most 32 prior edits, without retaining their layout or undo history. */
const remembering = (stack: Draft["undo"], { text, anchor, cursor, mentions }: Draft) => [
  { text, anchor, cursor, mentions },
  ...stack.slice(0, 31),
];

const undo = (d: Draft, redo: boolean): Draft => {
  const [prior, ...rest] = redo ? d.redo : d.undo;
  if (!prior) return d;
  return {
    ...prior,
    top: d.top,
    undo: redo ? remembering(d.undo, d) : rest,
    redo: redo ? rest : remembering(d.redo, d),
  };
};

const tooLong = (d: Draft): Draft => ({
  ...d,
  warning: "Edit skipped. Draft limit is 65,536 UTF-16 units.",
});

// Word boundaries can bisect a grapheme. Inserting a joiner between two emoji
// can also leave the insertion point inside what is now one glyph.
const boundary = (text: string, offset: number, left = false) => {
  if (offset === 0 || offset === text.length) return offset;
  const glyph = graphemes.segment(text).containing(offset);
  if (!glyph || glyph.index === offset) return offset;
  return left ? glyph.index : glyph.index + glyph.segment.length;
};

/** Text right after a mention that makes it read as another name, such as `s` or `.bak`. */
const EXTENDS = /^\.*(?:[\p{Script=Latin}\p{M}\p{N}_/\\-]|\u200D)/u;
/** A skill's name can also go on after a colon, as `plugin:name` does. A path's `:12` is a line. */
const EXTENDS_SKILL = /^[.:]*(?:[\p{Script=Latin}\p{M}\p{N}_/\\-]|\u200D)/u;
/** Text right before it that does, as in an email address. */
const PRECEDES = /[\p{L}\p{N}_@/]$/u;

/**
 * The mentions left once `[start, end)` is replaced by `size` units. One whose own text was touched,
 * or now runs into other text, is text again: what is sent is never other than what is read.
 */
const remaining = (d: Draft, start: number, end: number, size: number, text: string) => {
  const by = size - (end - start);
  return d.mentions.flatMap((mention) => {
    if (start < mention.end && end > mention.start) return [];
    const moved =
      mention.start >= end
        ? { ...mention, start: mention.start + by, end: mention.end + by }
        : mention;
    const extended = moved.kind === "skill" ? EXTENDS_SKILL : EXTENDS;
    return extended.test(text.slice(moved.end, moved.end + 64)) ||
      PRECEDES.test(text.slice(Math.max(0, moved.start - 2), moved.start))
      ? []
      : [moved];
  });
};

const replace = (
  d: Draft,
  value: string,
  other = d.anchor,
  added: ReadonlyArray<Mention> = [],
): Draft => {
  const start = Math.min(other, d.cursor);
  const end = Math.max(other, d.cursor);
  if (start === end && !value) return d;
  if (d.text.length - (end - start) + value.length > maxLength) return tooLong(d);
  const text = d.text.slice(0, start) + value + d.text.slice(end);
  const cursor = boundary(text, start + value.length);
  const placed = added.map((mention) => ({
    ...mention,
    start: mention.start + start,
    end: mention.end + start,
  }));
  const mentions = [...remaining(d, start, end, value.length, text), ...placed].sort(
    (a, b) => a.start - b.start,
  );
  return {
    text,
    cursor,
    anchor: cursor,
    mentions,
    top: d.top,
    undo: remembering(d.undo, d),
    redo: [],
  };
};

/** Put a Message taken back before what the draft holds now. */
export const restoreDraft = ({ text, mentions }: Authored, d: Draft = emptyDraft): Draft =>
  replace(replace(emptyDraft, text, 0, mentions), d.text, undefined, d.mentions);

const covers = ({ start, end }: Mention, offset: number) => start <= offset && offset < end;

/** Where the `@` being completed stands, and what follows it up to the cursor. */
export interface Trigger {
  readonly at: number;
  readonly query: string;
}

/**
 * OpenCode's `mentionTriggerIndex`: the last `@` before the cursor that starts a word, with no
 * space after it. `opened` is a directory the picker wrote there, whose name may hold spaces.
 */
export const triggerOf = (d: Draft, opened?: Trigger): Trigger | null => {
  if (d.cursor !== d.anchor) return null;
  const before = d.text.slice(0, d.cursor);
  const unselected = (at: number) => !d.mentions.some((mention) => covers(mention, at));
  if (opened && before.startsWith("@" + opened.query, opened.at) && unselected(opened.at)) {
    const query = before.slice(opened.at + 1);
    if (!/\s/.test(query.slice(opened.query.length))) return { at: opened.at, query };
  }
  const at = before.lastIndexOf("@");
  if (at < 0 || (at > 0 && !/\s/.test(before[at - 1]!)) || !unselected(at)) return null;
  const query = before.slice(at + 1);
  return /\s/.test(query) ? null : { at, query };
};

/** What a mention names, before it has a place in the text. */
export type Selection = Omit<Mention, "start" | "end">;

/** Replace what was typed with the selection, as one step to undo. */
export const acceptMention = (d: Draft, { at }: Trigger, selected: Selection): Draft => {
  const name = "@" + selected.target;
  const space = /^\s/.test(d.text.slice(d.cursor)) ? "" : " ";
  return replace(d, name + space, at, [{ ...selected, start: 0, end: name.length }]);
};

/** Write a directory's path, still as text, to go on searching inside it. */
export const openDirectory = (d: Draft, { at }: Trigger, path: string): Draft =>
  replace(d, "@" + path, at);

/** Put other text in place of the whole draft, as one step to undo. */
export const writeDraft = (d: Draft, text: string): Draft =>
  replace({ ...d, cursor: d.text.length }, text, 0);

/** A paste, including a lone Return, can only insert text. Never silently send a prefix. */
export const pasteDraft = (d: Draft, input: string): Draft => {
  if (input.length > maxLength * 2) return tooLong(d);
  const text = NodeUtil.stripVTControlCharacters(input)
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Bidi_Control}]/gu, "");
  return text ? replace(d, text) : d;
};

interface Glyph {
  readonly offset: number;
  readonly column: number;
  readonly text: string;
}

type Row = ReadonlyArray<Glyph>;
/** Streaming redraws don't remeasure a long paste. A closed draft releases its rows. */
const layouts = new WeakMap<Draft, { width: number; rows: ReadonlyArray<Row> }>();

const layout = (d: Draft, width: number): ReadonlyArray<Row> => {
  const cached = layouts.get(d);
  if (cached?.width === width) return cached.rows;
  const room = Math.max(1, width - 1);
  const tab = " ".repeat(Math.min(4, room));
  // string-width runs its own segmentation. Measure repeated wide glyphs once per layout.
  const widths = new Map<string, number>();
  const measure = (text: string) => {
    if (text.length === 1 && text.charCodeAt(0) < 128) return 1;
    const known = widths.get(text);
    if (known !== undefined) return known;
    const width = cells(text);
    widths.set(text, width);
    return width;
  };
  const rows: Array<Row> = [];
  let row: Array<Glyph> = [];
  let column = 0;
  const flush = () => {
    rows.push(row);
    row = [];
    column = 0;
  };
  const add = (offset: number, value: string) => {
    // Every logical line owns an extra caret position, including the last empty line.
    const end = value === "\n" || value === "";
    let text = end ? " " : value === "\t" ? tab : value;
    let size = measure(text);
    if (size > width || size === 0) {
      text = "�";
      size = 1;
    }
    if (column > 0 && column + size > (end ? width : room)) flush();
    row.push({ offset, column, text });
    column += size;
    if (end) flush();
  };
  if (/^[\x00-\x7f]*$/.test(d.text)) {
    for (let i = 0; i < d.text.length; i++) add(i, d.text[i]!);
  } else {
    for (const { index, segment } of graphemes.segment(d.text)) add(index, segment);
  }
  add(d.text.length, "");
  layouts.set(d, { width, rows });
  return rows;
};

const atColumn = (row: Row, column: number) =>
  (row.findLast((glyph) => glyph.column <= column) ?? row[0]!).offset;

const viewport = (d: Draft, width: number, maxRows: number) => {
  const rows = layout(d, width);
  const height = Math.max(1, maxRows);
  const current = rows.findLastIndex((row) => row[0]!.offset <= d.cursor);
  const previous = rows.findLastIndex((row) => row[0]!.offset <= d.top);
  const above = Math.max(
    0,
    current - height + 1,
    Math.min(previous, current, rows.length - height),
  );
  const column = rows[current]!.find((glyph) => glyph.offset === d.cursor)!.column;
  return { rows, current, column, above, top: rows[above]![0]!.offset };
};

const renderRow = (d: Draft, row: Row): Line => {
  const result: Array<Seg> = [];
  const start = Math.min(d.anchor, d.cursor);
  const end = Math.max(d.anchor, d.cursor);
  for (const { offset, text } of row) {
    const cursor = offset === d.cursor;
    const selected = offset >= start && offset < end;
    const last = result.at(-1);
    if (!cursor && !selected && last && (offset === d.text.length || d.text[offset] === "\n"))
      break;
    const tint = selected ? "selection" : undefined;
    const role = cursor
      ? "cursor"
      : d.mentions.some((mention) => covers(mention, offset))
        ? "link"
        : undefined;
    if (!cursor && last && last.role === role && last.tint === tint) {
      result[result.length - 1] = { ...last, text: last.text + text };
    } else {
      const part = seg(text, role);
      result.push(tint ? { ...part, tint } : part);
    }
  }
  return result;
};

export const editorView = (d: Draft, width: number, maxRows: number) => {
  const { rows, current, column, above } = viewport(d, width, maxRows);
  const lines = rows.slice(above, above + Math.max(1, maxRows)).map((row) => renderRow(d, row));
  return {
    lines,
    above,
    below: rows.length - above - lines.length,
    cursorRow: current - above,
    cursorColumn: column,
  };
};

const move = (
  d: Draft,
  cursor: number,
  extend: boolean,
  top: number,
  preferredColumn?: number,
): Draft => {
  const moved: Draft = {
    ...emptyDraft,
    ...(d.warning ? { warning: d.warning } : {}),
    text: d.text,
    mentions: d.mentions,
    undo: d.undo,
    redo: d.redo,
    anchor: extend ? d.anchor : cursor,
    cursor,
    top,
    ...(preferredColumn === undefined ? {} : { preferredColumn }),
  };
  const cached = layouts.get(d);
  if (cached) layouts.set(moved, cached);
  return moved;
};

/** Zero-based coordinates relative to the editor's visible rectangle. */
export const clickDraft = (
  d: Draft,
  width: number,
  maxRows: number,
  column: number,
  row: number,
  extend = false,
): Draft => {
  const { rows, above, top } = viewport(d, width, maxRows);
  const hit = rows[above + row];
  if (!hit || row < 0 || row >= maxRows) return d;
  return move(d, atColumn(hit, column), extend, top);
};

const adjacent = (d: Draft, left: boolean, word: boolean) => {
  const segments = (word ? words : graphemes).segment(d.text);
  let offset = d.cursor;
  for (;;) {
    const next = segments.containing(left ? offset - 1 : offset);
    if (!next) break;
    offset = left ? next.index : next.index + next.segment.length;
    if (!word || !/^[^\S\n]+$/.test(next.segment)) break;
  }
  return word ? boundary(d.text, offset, left) : offset;
};

/** The owner handles plain Return, Escape and transcript scrolling. */
export const editDraft = (d: Draft, input: string, key: Key, width: number, maxRows = 4): Draft => {
  if (key.eventType === "release" || key.escape || key.pageUp || key.pageDown) return d;
  const ctrl = (letter: string) => key.ctrl && input === letter;
  const meta = (letter: string) => key.meta && input === letter;
  if (ctrl("z") || ctrl("y")) return undo(d, key.shift || ctrl("y"));
  // Ink delivers a legacy Ctrl+J as literal LF and a Kitty Ctrl+J as ctrl+j.
  if (ctrl("j") || (key.return && (key.meta || key.shift))) return replace(d, "\n");
  if (key.return) return d;
  if (key.upArrow || key.downArrow || ctrl("p") || ctrl("n")) {
    const { rows, current, column, top } = viewport(d, width, maxRows);
    const target = rows[current + (key.upArrow || ctrl("p") ? -1 : 1)];
    const preferred = d.preferredColumn ?? column;
    return target ? move(d, atColumn(target, preferred), key.shift, top, preferred) : d;
  }
  const go = (cursor: number) => move(d, cursor, key.shift, viewport(d, width, maxRows).top);
  const erase = (to: number) => replace(d, "", d.cursor === d.anchor ? to : d.anchor);
  if (key.home || ctrl("a") || ctrl("u")) {
    const start = d.text.slice(0, d.cursor).lastIndexOf("\n") + 1;
    if (ctrl("u")) return erase(start === d.cursor ? Math.max(0, start - 1) : start);
    return go(key.home && key.ctrl ? 0 : start);
  }
  if (key.end || ctrl("e") || ctrl("k")) {
    const next = d.text.indexOf("\n", d.cursor);
    const end = next < 0 ? d.text.length : next;
    if (ctrl("k")) return erase(next === d.cursor ? next + 1 : end);
    return go(key.end && key.ctrl ? d.text.length : end);
  }
  if (key.backspace || key.delete || ctrl("w") || ctrl("d") || ctrl("h") || meta("d")) {
    const left = key.backspace || ctrl("w") || ctrl("h");
    return erase(
      adjacent(d, left, key.meta || ctrl("w") || (key.ctrl && (key.backspace || key.delete))),
    );
  }
  const left = key.leftArrow || ctrl("b") || meta("b");
  if (left || key.rightArrow || ctrl("f") || meta("f")) {
    if (!key.shift && d.cursor !== d.anchor)
      return go((left ? Math.min : Math.max)(d.cursor, d.anchor));
    return go(adjacent(d, left, key.meta || (key.ctrl && (key.leftArrow || key.rightArrow))));
  }
  if (key.ctrl || key.meta || key.super || key.hyper) return d;
  if (key.tab) return key.shift ? d : replace(d, "\t");
  return pasteDraft(d, input);
};
