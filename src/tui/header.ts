/**
 * The TUI's header section (spec `docs/research/tui-redesign.md`, Header). Each group is fitted
 * whole, never cut, as Ben's pi style footer and pi's own footer treat theirs
 * (`~/Dev/pi-package/extensions/style/index.ts:273–306`, pi's `footer.js:149–249`). Only the scope
 * is ever clipped, once nothing else is left.
 */
import { createElement as h, Fragment, type ReactElement } from "react";
import type { TurnState } from "../headless/readModel.ts";
import { isInPlay } from "../fleet/scope.ts";
import { projectHeading } from "../threads/vocabulary.ts";
import { STATE_GLYPHS, STATE_ROLES } from "./rows.ts";
import type { FleetThread } from "./fleetModel.ts";
import {
  type CellSpan,
  cells,
  clipLine,
  type Line,
  Rule,
  type Seg,
  seg,
  type Split,
  TextLine,
  tintCells,
} from "./line.ts";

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

/** How many Threads are in each state, leaving out settled and archived ones. Empty while none are. */
export const talliesOf = (threads: ReadonlyArray<FleetThread>): Tallies => {
  const counts: Partial<Record<TurnState, number>> = {};
  for (const thread of threads) {
    if (!isInPlay(thread)) continue;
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
 * The tab under the pointer, `hovered`, is tinted over its whole area (`tabArea`, #817); it takes
 * no more cells.
 */
export const headerLine = (
  model: HeaderModel,
  width: number,
  hovered: HeaderView | null = null,
): Line => {
  const line = fittedLine(model, width);
  const area = hovered === null ? null : areaIn(line, width, hovered);
  if (area === null) return line;
  // A tab that ends the line has an area past its last cell: blanks drawn there take the tint.
  const room = area.end - 1 - cells(line);
  return tintCells(room > 0 ? [...line, seg(" ".repeat(room))] : line, area, "hover");
};

const fittedLine = (model: HeaderModel, width: number): Line => {
  const tab = (view: HeaderView, label: string, active: boolean): Line => [
    onTab(
      view,
      active ? { text: label, role: "accent", bold: true, underline: true } : seg(label, "muted"),
    ),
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
  const lefts: ReadonlyArray<Line> = [
    [...brand, ...archived, ...tabs],
    [...brand, ...tabs],
    [...brand, ...archived],
    brand,
  ];
  const rights =
    model.view === "inbox"
      ? model.summary === undefined || model.summary.length === 0
        ? []
        : [model.summary]
      : tallyForms(model.tallies);
  for (const left of lefts) {
    for (const right of rights) {
      const room = width - MARGIN - cells(left) - cells(right);
      if (room >= GAP) return [...left, seg(" ".repeat(room)), ...right];
    }
    if (cells(left) <= width) return left;
  }
  return clipLine(brand, width, { ellipsis: true });
};

/** The most blank cells a tab's hit area takes on each side of its text (#800). */
const TAB_PADDING = 2;

/** A drawn stretch of the header's line, 1-based and end-exclusive: a tab's, or another part's. */
interface Span {
  readonly start: number;
  readonly end: number;
  readonly view: HeaderView | null;
}

/** A tab's segments (Inbox and its count) make one span; other parts' edge blanks are gaps. */
const spansOf = (line: Line): ReadonlyArray<Span> => {
  const spans: Array<Span> = [];
  let start = 1;
  for (const part of line) {
    const end = start + cells(part.text);
    const view = TABS.get(part);
    const last = spans.at(-1);
    if (view !== undefined) {
      if (last?.view === view && last.end === start) spans[spans.length - 1] = { ...last, end };
      else spans.push({ start, end, view });
    } else {
      const lead = cells(part.text) - cells(part.text.trimStart());
      const trail = cells(part.text) - cells(part.text.trimEnd());
      if (lead + trail < cells(part.text)) {
        spans.push({ start: start + lead, end: end - trail, view: null });
      }
    }
    start = end;
  }
  return spans;
};

/** Each tab's area on a fitted line: its text, and up to `TAB_PADDING` blanks on each side. */
const areasOf = (
  line: Line,
  width: number,
): ReadonlyArray<CellSpan & { readonly view: HeaderView }> => {
  const spans = spansOf(line);
  return spans.flatMap((span, at) => {
    if (span.view === null) return [];
    const before = spans[at - 1];
    const after = spans[at + 1];
    const left = before === undefined ? span.start - 1 : Math.floor((span.start - before.end) / 2);
    const right =
      after === undefined ? width + 1 - span.end : Math.floor((after.start - span.end) / 2);
    return [
      {
        view: span.view,
        start: span.start - Math.min(TAB_PADDING, left),
        end: span.end + Math.min(TAB_PADDING, right),
      },
    ];
  });
};

const areaIn = (line: Line, width: number, view: HeaderView): CellSpan | null =>
  areasOf(line, width).find((area) => area.view === view) ?? null;

/**
 * A tab's area on the header fitted to `width`, 1-based and end-exclusive, or null while the tab
 * is not drawn: the cells a click on either header row hits it at (#800), and the cells its hover
 * tints on both (#817). It reaches `TAB_PADDING` blank cells past the tab's text on each side, but
 * never past the midpoint of the gap to its neighbour.
 */
export const tabArea = (model: HeaderModel, width: number, view: HeaderView): CellSpan | null =>
  areaIn(fittedLine(model, width), width, view);

/** The tab at a 1-based cell of the header fitted to `width`, or null off the tabs' areas. */
export const tabAt = (
  model: HeaderModel,
  width: number,
  column: number,
  row = 1,
): HeaderView | null => {
  if (row < 1 || row > HEADER_LINES) return null;
  const area = areasOf(fittedLine(model, width), width).find(
    ({ start, end }) => column >= start && column < end,
  );
  return area?.view ?? null;
};

export interface HeaderProps extends HeaderModel {
  readonly columns: number;
  /** Where the body's split meets the rule, with the detail pane shown. */
  readonly split?: Split | null;
  /** The tab under the pointer (#788). */
  readonly hovered?: HeaderView | null;
}

export const Header = ({ columns, split, hovered, ...model }: HeaderProps): ReactElement =>
  h(
    Fragment,
    {},
    h(TextLine, { line: headerLine(model, columns, hovered ?? null), width: columns }),
    h(Rule, {
      width: columns,
      split: split ?? null,
      hoverSpan: hovered == null ? null : tabArea(model, columns, hovered),
    }),
  );
