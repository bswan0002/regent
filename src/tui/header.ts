/**
 * The TUI's header section (spec `docs/research/tui-redesign.md`, Header): where you are and how
 * the fleet is doing, then a full-width rule.
 *
 * ` regent · <scope>   Fleet  Inbox 3        ● 3 working  ◐ 1 waiting  ◌ 1 cut off  ■ 1 approval`
 *
 * Each group is fitted whole, never cut, as Ben's pi style footer and pi's own footer treat theirs
 * (`~/Dev/pi-package/extensions/style/index.ts:273–306`, pi's `footer.js:149–249`): the tallies
 * try a long form, then a short one, then go; then the archived mark goes, then the tabs. Only the
 * scope itself is ever clipped, and only when nothing else is left.
 */
import { createElement as h, Fragment, type ReactElement } from "react";
import type { TurnState } from "../headless/readModel.ts";
import { hiddenAsSettled } from "../threads/operations.ts";
import { projectHeading } from "../threads/vocabulary.ts";
import { STATE_GLYPHS, STATE_ROLES } from "./body.ts";
import type { FleetThread } from "./fleetModel.ts";
import { cells, clipLine, type Line, Rule, seg, TextLine } from "./line.ts";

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

/** How many Threads are in each state, leaving out settled and archived ones. */
export const talliesOf = (threads: ReadonlyArray<FleetThread>): Tallies => {
  const counts: Partial<Record<TurnState, number>> = {};
  for (const thread of threads) {
    if (thread.archivedAt !== null || hiddenAsSettled(thread)) continue;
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
  /** The fleet's tallies, or null while there are none to show: connecting, or no Threads. */
  readonly tallies: Tallies | null;
}

/** At least this many spaces between the left groups and the tallies. */
const GAP = 3;
/** The cells kept free after the tallies, as the line's leading space keeps one before `regent`. */
const MARGIN = 1;

const tab = (label: string, active: boolean): Line =>
  active ? [{ text: label, role: "accent", bold: true, underline: true }] : [seg(label, "muted")];

/** The header's line, fitted to `width` cells: its groups whole, the tallies at the right margin. */
export const headerLine = (model: HeaderModel, width: number): Line => {
  const brand: Line = [
    seg(" "),
    seg("regent", "accent", true),
    seg(" · "),
    seg(model.project === null ? "all projects" : projectHeading(model.project)),
  ];
  const archived: Line = model.archived ? [seg(" +archived", "muted")] : [];
  const tabs: Line = [
    seg("   "),
    ...tab("Fleet", model.view === "fleet"),
    seg("  "),
    ...tab("Inbox", model.view === "inbox"),
    ...(model.inbox === 0 ? [] : [seg(` ${model.inbox}`, "warn", true)]),
  ];
  const lefts: ReadonlyArray<Line> = [
    [...brand, ...archived, ...tabs],
    [...brand, ...tabs],
    [...brand, ...archived],
    brand,
  ];
  const rights = model.tallies === null ? [] : tallyForms(model.tallies);
  for (const left of lefts) {
    for (const right of rights) {
      const room = width - MARGIN - cells(left) - cells(right);
      if (room >= GAP) return [...left, seg(" ".repeat(room)), ...right];
    }
    if (cells(left) <= width) return left;
  }
  return clipLine(brand, width, { ellipsis: true });
};

export interface HeaderProps extends HeaderModel {
  readonly columns: number;
}

export const Header = ({ columns, ...model }: HeaderProps): ReactElement =>
  h(
    Fragment,
    {},
    h(TextLine, { line: headerLine(model, columns), width: columns }),
    h(Rule, { width: columns }),
  );
