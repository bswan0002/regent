/**
 * Reading and following are distinct, as in t3code's timelineScrollAnchoring.
 * In a terminal the anchor is a message and a source offset, not distance to the end.
 */
import type { ConversationRow } from "../chat/conversation.ts";
import { barred, chatMarkdown, type MarkdownRow, safeChatText } from "./chatMarkdown.ts";
import { cells, clipLine, flat, type Line, type Seg, seg } from "./line.ts";
import type { Role } from "./theme.ts";

export interface Anchor {
  readonly id: string;
  readonly offset: number;
  readonly at: number;
}

export interface ChatLine extends Anchor, MarkdownRow {
  readonly aliases?: readonly string[];
  readonly unread?: string;
}

const clock = (at: number) => {
  // @effect-diagnostics-next-line globalDate:off -- Format a recorded timestamp in the local terminal's time zone.
  const date = new Date(at);
  return [date.getHours(), date.getMinutes()].map((n) => String(n).padStart(2, "0")).join(":");
};

const tool = (entry: ConversationRow): Line => {
  const [icon, role] = ((): [string, Role] => {
    switch (entry.status) {
      case "running":
        return ["◌", "info"];
      case "done":
        return ["✓", "ok"];
      case "failed":
        return ["×", "err"];
      case "incomplete":
        return ["?", "warn"];
      default:
        return ["·", "muted"];
    }
  })();
  return [
    seg("↳ Tool · ", "muted"),
    seg(flat(safeChatText(entry.text)), "muted"),
    ...(entry.status
      ? [seg("  " + icon + (entry.status === "done" ? "" : " " + entry.status), role)]
      : []),
  ];
};

const identify = (entry: ConversationRow, name: string, human: boolean) => {
  // A native user role alone cannot distinguish a person from an agent or a hook.
  if (entry.kind === "user") return "Prompt";
  if (entry.kind === "message") {
    const author = entry.author ?? "human";
    return author === "human" ? (human ? "You" : "Human") : flat(safeChatText(author));
  }
  return name;
};

/** What a person typed, and the command output that Regent quotes after a wait, stay as written. */
const writing = ({ kind, author = "human" }: ConversationRow) =>
  kind === "user" || (kind === "message" && author === "human")
    ? true
    : kind === "message" && author === "regent"
      ? "output"
      : false;

const BAR = "┃ ";

/** A receipt needs some of the Message on screen, so a bar or a gutter alone is not enough. */
const hasText = ({ line, decoration }: MarkdownRow) =>
  line.slice(decoration === "gutter" ? 1 : 0).some((part) => part.text.trim());

const entryLines = (
  entry: ConversationRow,
  prior: ConversationRow | undefined,
  width: number,
  name: string,
  human: boolean,
) => {
  const result: ChatLine[] = [];
  const { id, at, status, kind, text, aliases } = entry;
  const base = { id, at, ...(aliases ? { aliases } : {}) };
  const add = (line: Line, offset: number) =>
    result.push({ ...base, offset, line: clipLine(line, width, { ellipsis: true }) });
  if (kind === "tool") {
    if (prior && prior.kind !== "tool") add([], -2);
    add(width < 24 ? tool(entry) : [seg("  "), ...tool(entry)], 0);
  } else if (kind === "notice") {
    add([seg("· " + flat(safeChatText(text || "Turn " + (status ?? "ended"))), "muted")], 0);
  } else {
    const incoming = kind === "assistant" || kind === "reply";
    const label = identify(entry, name, human);
    const details: Seg[] = [];
    if (entry.unread) details.push(seg(" ●", "info"));
    if (kind === "reply") details.push(seg("  Inbox", "info"));
    if (entry.question) details.push(seg("  Answer", "info"));
    if (status && status !== "delivered" && status !== "streaming")
      details.push(seg("  " + flat(safeChatText(status)), status === "failed" ? "err" : "warn"));
    if (status === "streaming") details.push(seg("  ◌", "info"));
    if (entry.question) {
      if (prior) add([], -32770);
      add([seg("Question · " + name, "muted", true)], -32769);
      for (const part of chatMarkdown(entry.question, width))
        result.push({ ...base, ...part, offset: part.offset - 32768 });
    }
    if (entry.question || prior) add([], -2);
    // The bar tells what was sent to the Thread from its own words, even without colour.
    const role = incoming
      ? "text"
      : label === "regent"
        ? "muted"
        : kind === "message" && entry.author && entry.author !== "human"
          ? "accent"
          : "info";
    const bar = !incoming && width >= 24 ? BAR : "";
    const tag = [...(bar ? [seg(bar, role)] : []), seg(label, role, true), ...details];
    if (cells(tag) + 7 <= width) tag.push(seg("  " + clock(at), "muted"));
    add(tag, -1);
    for (const item of chatMarkdown(text.trimEnd(), width - cells(bar), writing(entry)))
      result.push({
        ...base,
        ...(bar ? barred(item, bar, role) : item),
        ...(entry.unread && hasText(item) ? { unread: entry.unread } : {}),
      });
  }
  return result;
};

interface Cached {
  readonly row: ConversationRow;
  readonly after: ConversationRow["kind"] | undefined;
  readonly lines: readonly ChatLine[];
}

// Conversation rows with aliases are reallocated at the live/transcript seam.
// Compare only what is drawn. Never serialize the entire history on every token.
const matches = (a: ConversationRow, b: ConversationRow) =>
  a === b ||
  (a.kind === b.kind &&
    a.at === b.at &&
    a.status === b.status &&
    a.author === b.author &&
    a.unread === b.unread &&
    a.text === b.text &&
    a.question === b.question &&
    a.aliases?.length === b.aliases?.length &&
    (a.aliases === b.aliases || a.aliases?.every((alias, i) => alias === b.aliases?.[i])));

export const makeTimeline = () => {
  let saved = new Map<string, Cached>();
  let layout = "";
  return (
    rows: readonly ConversationRow[],
    width: number,
    name: string,
    human: boolean,
  ): readonly ChatLine[] => {
    const key = JSON.stringify([width, name, human]);
    const next = new Map<string, Cached>();
    const result: ChatLine[] = [];
    let prior: ConversationRow | undefined;
    for (const row of rows) {
      let cached = layout === key ? saved.get(row.id) : undefined;
      if (!cached || cached.after !== prior?.kind || !matches(cached.row, row)) {
        cached = { row, after: prior?.kind, lines: entryLines(row, prior, width, name, human) };
      }
      next.set(row.id, cached);
      for (const line of cached.lines) result.push(line);
      prior = row;
    }
    saved = next;
    layout = key;
    return result;
  };
};

export const anchorAt = (lines: readonly ChatLine[], index: number): Anchor | null => {
  const row = lines[Math.max(0, index)];
  return row ? { id: row.id, offset: row.offset, at: row.at } : null;
};

export const topIndex = (lines: readonly ChatLine[], height: number, anchor: Anchor | null) => {
  const end = Math.max(0, lines.length - height);
  if (!anchor) return end;
  let match = -1;
  for (let index = 0; index < lines.length; index++) {
    const row = lines[index]!;
    if (row.id === anchor.id || row.aliases?.includes(anchor.id)) {
      if (row.offset > anchor.offset && match >= 0) break;
      match = index;
    } else if (match >= 0) break;
  }
  // A branch switch or a disappearing tool can remove the anchored row.
  const found = match >= 0 ? match : lines.findIndex((row) => row.at >= anchor.at);
  return found < 0 ? end : Math.min(end, found);
};

export interface Point {
  readonly row: number;
  readonly col: number;
}

const glyphs = new Intl.Segmenter(undefined, { granularity: "grapheme" });
/** Select from the first touched cell through the last, including either half of a wide glyph. */
export const selectText = (lines: readonly ChatLine[], from: Point, to: Point) => {
  const [a, b] =
    from.row < to.row || (from.row === to.row && from.col <= to.col) ? [from, to] : [to, from];
  const parts: string[] = [];
  const selected = lines.map(({ line, join, decoration, tabs, offset }, index) => {
    // Like t3code's markdown-clipboard, copy only the selected content of a code block.
    if (index < a.row || index > b.row || decoration === "language" || decoration === "spacer")
      return line;
    let col = 0;
    let text = "";
    const row: Seg[] = [];
    for (const part of line) {
      if (decoration === "gutter" && part === line[0]) {
        row.push(part);
        col += cells(part.text);
        continue;
      }
      let kept = "";
      let marked = false;
      const push = () => {
        if (kept)
          row.push(marked ? { ...part, text: kept, tint: "selection" } : { ...part, text: kept });
      };
      for (const { segment } of glyphs.segment(part.text)) {
        const end = col + cells(segment);
        const selected = (index !== a.row || end > a.col) && (index !== b.row || col <= b.col);
        if (selected !== marked) {
          push();
          kept = "";
          marked = selected;
        }
        kept += segment;
        if (marked) text += tabs?.has(offset) ? "\t" : segment;
        offset += segment.length;
        col = end;
      }
      push();
    }
    if (parts.length) parts.push(join ?? "\n");
    parts.push(text);
    return row;
  });
  // A tab may run across two rows. Only restore a fully selected tab.
  const text = parts
    .join("")
    .replace(/\t {0,3}/g, (s) => (s.length === 4 ? "\t" : " ".repeat(s.length)));
  return { lines: selected, text };
};
