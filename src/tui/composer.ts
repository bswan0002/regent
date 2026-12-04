/**
 * The Inbox's composer (spec `docs/research/tui-redesign.md`, Inbox, "How you act"; #548): one
 * line above the footer's rule, `reply to <name> › <text>`, wrapping under its prompt as the text
 * grows. `r` opens it to reply to a Message, answer a question, or message the Thread an item is
 * about; `d` opens it for a denial's optional reason. `⏎` sends and `Esc` cancels, through the
 * binding table's `compose` view; every other key edits the text (`edited`).
 *
 * Pure functions of the text and a width, so every width is tested without a frame.
 */
import type { Key } from "ink";
import { createElement as h, Fragment, type ReactElement } from "react";
import type { InboxRow } from "./inbox.ts";
import { cells, type Line, Rule, type Seg, seg, type Split, TextLine, wrapLine } from "./line.ts";

/** What the composer's text becomes once sent. */
export type ComposePurpose = "reply" | "answer" | "message" | "deny";

/** What `r` does with the item: answer its question, reply to its Message, or message its Thread. */
export const replyPurpose = (row: InboxRow): "reply" | "answer" | "message" =>
  row.what === "question" ? "answer" : row.what === "message" ? "reply" : "message";

/** The composer, open on an item. */
export interface Composing {
  readonly row: InboxRow;
  readonly purpose: ComposePurpose;
  readonly text: string;
}

/** Whether ⏎ sends: every purpose needs text but a denial, whose reason is optional. */
export const sendable = ({ purpose, text }: Composing): boolean =>
  purpose === "deny" || text.trim() !== "";

const PROMPTS: Readonly<Record<ComposePurpose, (name: string) => string>> = {
  reply: (name) => `reply to ${name}`,
  answer: (name) => `answer ${name}`,
  message: (name) => `message ${name}`,
  deny: (name) => `deny ${name} because`,
};

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** The text with `input` typed or pasted after it: a line break or tab as a space. */
export const withTyped = (text: string, input: string): string =>
  text + input.replace(/\r\n?|\n|\t/g, " ").replace(/[\u0000-\u001F\u007F]/g, "");

/**
 * The text after a key: Backspace drops the last character; typed text is added. Other keys
 * (arrows, Tab, keys with Ctrl or Meta) leave it as it was.
 */
export const edited = (text: string, input: string, key: Key): string => {
  if (key.backspace || key.delete) {
    const kept = [...graphemes.segment(text)].map(({ segment }) => segment);
    return kept.slice(0, -1).join("");
  }
  if (
    key.ctrl ||
    key.meta ||
    key.escape ||
    key.tab ||
    key.upArrow ||
    key.downArrow ||
    key.leftArrow ||
    key.rightArrow ||
    key.pageUp ||
    key.pageDown ||
    key.home ||
    key.end
  ) {
    return text;
  }
  return withTyped(text, input);
};

/**
 * The text as segments, each word too wide for a line split into pieces that fit one, so it
 * wraps whole rather than being cut: what is shown is what is sent.
 */
const textSegs = (text: string, widest: number): Line =>
  text.split(/( +)/).flatMap((token) => {
    if (token === "" || cells(token) <= widest) return token === "" ? [] : [seg(token)];
    const pieces: Array<Seg> = [];
    let piece = "";
    for (const { segment } of graphemes.segment(token)) {
      if (piece !== "" && cells(piece) + cells(segment) > widest) {
        pieces.push(seg(piece));
        piece = "";
      }
      piece += segment;
    }
    return [...pieces, seg(piece)];
  });

/** The cursor: a cell drawn inverse, at the end of the text. */
const CURSOR: Seg = seg(" ", "cursor");

/**
 * The composer's lines at `width`: its prompt and the text, wrapped at `width - 1` cells with
 * each line after the first hung under the text, and the cursor after the text.
 */
export const composerLines = (composing: Composing, width: number): ReadonlyArray<Line> => {
  const prompt: Line = [
    seg(" "),
    seg(PROMPTS[composing.purpose](composing.row.name), "muted"),
    seg(" "),
    seg("›", "accent", true),
    seg(" "),
  ];
  const room = Math.max(1, width - 1);
  const indent: Line = [seg(" ".repeat(Math.min(cells(prompt), Math.max(0, room - 8))))];
  const lines = [
    ...wrapLine([...prompt, ...textSegs(composing.text, room - cells(indent))], room, { indent }),
  ];
  // Wrapping drops the spaces a line ends in, which the cursor comes after.
  const trailing = composing.text === "" ? " " : (/ *$/.exec(composing.text)?.[0] ?? "");
  const last = lines.at(-1) ?? [];
  if (cells(last) + cells(trailing) + 1 <= width) {
    lines[lines.length - 1] = [...last, ...(trailing === "" ? [] : [seg(trailing)]), CURSOR];
  } else {
    lines.push([...indent, CURSOR]);
  }
  return lines;
};

/** The rows the composer takes at `width`, its rule included. */
export const composerRows = (composing: Composing | null, width: number): number =>
  composing === null ? 0 : 1 + composerLines(composing, width).length;

/** The composer's rule, closing the pane with `split` when one is beside the list, then its lines. */
export const Composer = ({
  composing,
  columns,
  split,
}: {
  readonly composing: Composing;
  readonly columns: number;
  readonly split: Split | null;
}): ReactElement =>
  h(
    Fragment,
    {},
    h(Rule, { width: columns, split }),
    ...composerLines(composing, columns).map((line, at) =>
      h(TextLine, { key: at, line, width: columns }),
    ),
  );
