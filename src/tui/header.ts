/**
 * The TUI's header section (spec `docs/research/tui-redesign.md`, Header). Each group is fitted
 * whole, never cut, as Ben's pi style footer and pi's own footer treat theirs
 * (`~/Dev/pi-package/extensions/style/index.ts:273–306`, pi's `footer.js:149–249`). Only the scope
 * is ever clipped, once nothing else is left.
 */
import { createElement as h, Fragment, type ReactElement } from "react";
import type { TurnState } from "../headless/readModel.ts";
import { isLive } from "../fleet/scope.ts";
import { projectHeading } from "../threads/vocabulary.ts";
import { STATE_GLYPHS, STATE_ROLES } from "./rows.ts";
import type { FleetThread } from "./fleetModel.ts";
import { cells, clipLine, type Line, Rule, type Seg, seg, type Split, TextLine } from "./line.ts";

/** The header's line, then its rule. */
export const HEADER_LINES = 2;

/** The states the header tallies, in order, and each one's word. An idle Thread isn't counted. */
const TALLIED: ReadonlyArray<readonly [TurnState, string]> = [
  ["working", "working"],
  ["waiting", "waiting"],
  ["cut-off", "cut off"],
  ["blocked-on-approval", "approval"],
];

export type Tallies = Readonly<Partial<Record<TurnState, number>>>;

/** How many Threads are in each state, leaving out archived ones. Empty while none are. */
export const talliesOf = (threads: ReadonlyArray<FleetThread>): Tallies => {
  const counts: Partial<Record<TurnState, number>> = {};
  for (const thread of threads) {
    if (!isLive(thread)) continue;
    counts[thread.turnState] = (counts[thread.turnState] ?? 0) + 1;
  }
  return counts;
};

/** The tallies' forms, longest first: `● 3 working  ◐ 1 waiting`, then `●3 ◐1`. None when all are 0. */
const tallyForms = (tallies: Tallies): ReadonlyArray<Line> => {
  const shown = TALLIED.filter(([state]) => (tallies[state] ?? 0) > 0);
  if (shown.length === 0) return [];
  const form = (part: (state: TurnState, count: number, word: string) => string, gap: string) =>
    shown.flatMap(([state, word], at) => [
      ...(at === 0 ? [] : [seg(gap)]),
      seg(STATE_GLYPHS[state], STATE_ROLES[state]),
      seg(part(state, tallies[state]!, word)),
    ]);
  return [
    form((_state, count, word) => ` ${count} ${word}`, "  "),
    form((_state, count) => String(count), " "),
  ];
};

export type HeaderView = "fleet" | "inbox";

export interface HeaderModel {
  /** The one project shown, or null for every project. */
  readonly project: string | null;
  readonly archived: boolean;
  readonly view: HeaderView;
  /** The open items in the Inbox, counted on its tab when not 0. */
  readonly inbox: number;
  /** How many of them the user has yet to see, shown beside the count when not 0 (#869). */
  readonly unseen?: number;
  /** The fleet's tallies, its right side in the Fleet view: none while it connects or has none. */
  readonly tallies: Tallies;
  /**
   * The Inbox's right side in its view, `2 Messages · 2 to answer · 2 problems`, or nothing
   * (`summaryLine`).
   */
  readonly summary?: Line;
}

/** At least this many spaces between the left groups and the tallies. */
const GAP = 3;
/** The cells kept free after the tallies, as the line's leading space keeps one before `Regent`. */
const MARGIN = 1;

/** Each tab's segment, to its view, so a click finds a tab by what is drawn, not by its text. */
const TABS = new WeakMap<object, HeaderView>();

/** A tab's segment, marked as its view's. */
const onTab = (view: HeaderView, part: Seg): Seg => {
  TABS.set(part, view);
  return part;
};

/**
 * The header's line, fitted to `width` cells: its groups whole, the tallies at the right margin.
 * The tab under the pointer, `hovered`, is tinted as a button: its label's text, the same span
 * `tabAt` clicks (`buttonsOf`).
 */
export const headerLine = (
  model: HeaderModel,
  width: number,
  hovered: HeaderView | null = null,
): Line => {
  const line = fittedLine(model, width);
  if (hovered === null) return line;
  const button = buttonsOf(line).find(({ view }) => view === hovered);
  return button === undefined ? line : tinted(line, button);
};

/** The label of the tab the screen is on. Chat's way back looks the same (#872). */
export const activeTab = (label: string): Seg => ({
  text: label,
  role: "accent",
  bold: true,
  underline: true,
});

const fittedLine = (model: HeaderModel, width: number): Line => {
  const tab = (view: HeaderView, label: string, active: boolean): Line => [
    onTab(view, active ? activeTab(label) : seg(label, "muted")),
  ];
  const brand: Line = [
    seg(" "),
    seg("Regent", "accent", true),
    seg(" · "),
    seg(model.project === null ? "all projects" : projectHeading(model.project)),
  ];
  const archived: Line = model.archived ? [seg(" +archived", "muted")] : [];
  const tabs: Line = [
    seg("   "),
    ...tab("fleet", "Fleet", model.view === "fleet"),
    seg("  "),
    ...tab("inbox", "Inbox", model.view === "inbox"),
    // Its count is part of the tab, for a click.
    ...(model.inbox === 0 ? [] : [onTab("inbox", seg(` ${model.inbox}`, "warn", true))]),
  ];
  const unseen: Line =
    model.unseen === undefined || model.unseen === 0
      ? []
      : [onTab("inbox", seg(` · ${model.unseen} new`, "accent", true))];
  // Each group of lefts differs only in the new count, which gives way to the right side.
  const lefts: ReadonlyArray<ReadonlyArray<Line>> = [
    [
      [...brand, ...archived, ...tabs, ...unseen],
      [...brand, ...archived, ...tabs],
    ],
    [
      [...brand, ...tabs, ...unseen],
      [...brand, ...tabs],
    ],
    [[...brand, ...archived]],
    [brand],
  ];
  const rights =
    model.view === "inbox"
      ? model.summary === undefined || model.summary.length === 0
        ? []
        : [model.summary]
      : tallyForms(model.tallies);
  for (const forms of lefts) {
    for (const left of forms) {
      for (const right of rights) {
        const room = width - MARGIN - cells(left) - cells(right);
        if (room >= GAP) return [...left, seg(" ".repeat(room)), ...right];
      }
    }
    const alone = forms.find((left) => cells(left) <= width);
    if (alone !== undefined) return alone;
  }
  return clipLine(brand, width, { ellipsis: true });
};

/** A stretch of the header's row, in 1-based cells, end-exclusive. */
interface Span {
  readonly start: number;
  readonly end: number;
}

/** A tab drawn as a button: the stretch both its click and its hover tint cover. */
interface Button extends Span {
  readonly view: HeaderView;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * Each tab's button on a fitted line: its label's text, Inbox's count included (#824). The one
 * source of a tab's click area and of its hover tint.
 */
const buttonsOf = (line: Line): ReadonlyArray<Button> => {
  const buttons: Array<Button> = [];
  let start = 1;
  for (const part of line) {
    const end = start + cells(part.text);
    const view = TABS.get(part);
    const last = buttons.at(-1);
    if (view !== undefined) {
      if (last?.view === view && last.end === start) buttons[buttons.length - 1] = { ...last, end };
      else buttons.push({ start, end, view });
    }
    start = end;
  }
  return buttons;
};

/** The line with the cells of `span` tinted as hovered. */
const tinted = (line: Line, span: Span): Line => {
  const out: Array<Seg> = [];
  let start = 1;
  for (const part of line) {
    // Split the part at the span's edges, which fall between graphemes.
    let piece = "";
    let pieceTinted: boolean | null = null;
    const flush = () => {
      if (piece !== "")
        out.push(
          pieceTinted === true ? { ...part, text: piece, tint: "hover" } : { ...part, text: piece },
        );
      piece = "";
    };
    for (const { segment } of graphemes.segment(part.text)) {
      const inside = start >= span.start && start < span.end;
      if (pieceTinted !== null && inside !== pieceTinted) flush();
      pieceTinted = inside;
      piece += segment;
      start += cells(segment);
    }
    flush();
  }
  return out;
};

/**
 * The tab whose button is at a 1-based cell of the header fitted to `width`, or null off the
 * buttons. Only the tab row (row 1) has buttons; the rule below it has none (#822).
 */
export const tabAt = (
  model: HeaderModel,
  width: number,
  column: number,
  row = 1,
): HeaderView | null => {
  if (row !== 1) return null;
  const button = buttonsOf(fittedLine(model, width)).find(
    ({ start, end }) => column >= start && column < end,
  );
  return button?.view ?? null;
};

export interface HeaderProps extends HeaderModel {
  readonly columns: number;
  /** Where the body's split meets the rule, with the detail pane shown. */
  readonly split?: Split | null;
  /** The tab under the pointer (#788). */
  readonly hovered?: HeaderView | null;
  /** The rule's first cells that draw a move's insertion line above the list's top row. */
  readonly marked?: number;
}

export const Header = ({
  columns,
  split,
  hovered,
  marked = 0,
  ...model
}: HeaderProps): ReactElement =>
  h(
    Fragment,
    {},
    h(TextLine, { line: headerLine(model, columns, hovered ?? null), width: columns }),
    h(Rule, { width: columns, split: split ?? null, marked }),
  );
