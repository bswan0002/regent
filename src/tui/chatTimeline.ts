/**
 * Reading and following are distinct, as in t3code's timelineScrollAnchoring.
 * In a terminal the anchor is a message and a source offset, not distance to the end.
 */
import type { ConversationRow } from "../chat/conversation.ts";
import {
  barred,
  chatMarkdown,
  type MarkdownRow,
  safeChatText,
  type TextMode,
} from "./chatMarkdown.ts";
import {
  breakingWords,
  cells,
  clipLine,
  flat,
  type Line,
  type Seg,
  seg,
  wrapLine,
} from "./line.ts";
import type { Role } from "./theme.ts";

export interface Anchor {
  readonly id: string;
  readonly offset: number;
  readonly at: number;
}

/** A Message this Chat sent and the Daemon has not taken says why, and what to do. */
export type TimelineRow = ConversationRow & { readonly failure?: readonly string[] };

export interface ChatLine extends Anchor, MarkdownRow {
  readonly aliases?: readonly string[];
  readonly unread?: string;
}

const clock = (at: number) => {
  // @effect-diagnostics-next-line globalDate:off -- Format a recorded timestamp in the local terminal's time zone.
  const date = new Date(at);
  const hours = date.getHours();
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${hours % 12 || 12}:${minutes} ${hours < 12 ? "AM" : "PM"}`;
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

interface Speaker {
  readonly label: string;
  readonly role: Role;
  readonly mode: TextMode;
  /** Sent to the Thread, not its own words. */
  readonly sent: boolean;
}

const speakerOf = ({ kind, author }: ConversationRow, name: string, human: boolean): Speaker => {
  // A native user role alone cannot distinguish a person from an agent or a hook. The harness's
  // own record of a person does (#883).
  if (kind === "user" && author !== "human")
    return { label: "Prompt", role: "human", mode: "prompt", sent: true };
  if (kind !== "message" && kind !== "user")
    return { label: name, role: "text", mode: "markdown", sent: false };
  if (author === undefined || author === "human")
    return { label: human ? "You" : "Human", role: "human", mode: "prompt", sent: true };
  // Regent quotes a command's output after a wait.
  if (author === "regent") return { label: author, role: "muted", mode: "output", sent: true };
  return { label: flat(safeChatText(author)), role: "agent", mode: "markdown", sent: true };
};

const BAR = "┃ ";

const entryLines = (
  entry: TimelineRow,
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
    const { label, role, mode, sent } = speakerOf(entry, name, human);
    const details: Seg[] = [];
    if (entry.unread) details.push(seg(" ●", "info"));
    if (kind === "reply") details.push(seg("  Inbox", "info"));
    if (entry.question) details.push(seg("  Answer", "info"));
    // Reaching the Thread is expected of what a person typed. Only trouble needs a word.
    const expected =
      kind === "message" &&
      entry.author === "human" &&
      (status === "pending" || status === "delivering");
    if (status && status !== "delivered" && status !== "streaming" && !expected)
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
    const bar = sent && width >= 24 ? BAR : "";
    const room = width - cells(bar);
    const push = (row: MarkdownRow, unread?: string) =>
      result.push({
        ...base,
        ...(bar ? barred(row, bar, role) : row),
        ...(unread ? { unread } : {}),
      });
    const tag = [seg(label, role, true), ...details];
    const time = seg("  " + clock(at), "muted");
    if (cells([...tag, time]) <= room) tag.push(time);
    push({ line: clipLine(tag, room, { ellipsis: true }), offset: -1 });
    // A blank end shows nothing in Markdown. What was typed or printed stays whole.
    for (const item of chatMarkdown(mode === "markdown" ? text.trimEnd() : text, room, mode))
      push(item, entry.unread);
    for (const [at, reason] of (entry.failure ?? []).entries())
      for (const line of wrapLine(
        breakingWords(
          [seg((at ? "" : "× ") + flat(safeChatText(reason)), at ? "muted" : "err")],
          room,
        ),
        room,
      ))
        push({ line, offset: Number.MAX_SAFE_INTEGER, decoration: "label" });
  }
  return result;
};

interface Cached {
  readonly row: TimelineRow;
  readonly after: ConversationRow["kind"] | undefined;
  readonly lines: readonly ChatLine[];
}

// Conversation rows with aliases are reallocated at the live/transcript seam.
// Compare only what is drawn. Never serialize the entire history on every token.
const matches = (a: TimelineRow, b: TimelineRow) =>
  a === b ||
  (a.kind === b.kind &&
    a.at === b.at &&
    a.status === b.status &&
    a.author === b.author &&
    a.unread === b.unread &&
    a.text === b.text &&
    a.question === b.question &&
    a.failure?.join("\n") === b.failure?.join("\n") &&
    a.aliases?.length === b.aliases?.length &&
    (a.aliases === b.aliases || a.aliases?.every((alias, i) => alias === b.aliases?.[i])));

export const makeTimeline = () => {
  let saved = new Map<string, Cached>();
  let layout = "";
  return (
    rows: readonly TimelineRow[],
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

/** The activity row brings its own blank row, so one that ends the conversation would double it. */
export const withoutBlankEnd = (lines: readonly ChatLine[]): readonly ChatLine[] =>
  lines.slice(
    0,
    1 + lines.findLastIndex(({ line }) => line.some((part) => part.text.trim() !== "")),
  );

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
    if (index < a.row || index > b.row || decoration === "label" || decoration === "spacer")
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
