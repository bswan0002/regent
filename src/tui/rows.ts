/**
 * The fleet's rows as lines (spec `docs/research/tui-redesign.md`, Rows): pure functions of the
 * tree, the fleet, and a width, so every width is tested without a frame.
 *
 * A Thread's row leads with the selection bar, its tree guides, its state glyph, its name, its pull
 * requests' badges (#792), which give way before the name is cut past use, and its other badges,
 * which always show. Optional facts are then added from the right edge while they fit: the
 * served Request's age, the harness, and the role. The Request's first line takes the space left,
 * and is the only part of a row that ends in `…`. There is one row for every width, as k9s admits
 * columns by predicate (`internal/ui/table.go`) rather than switching layouts.
 */
import { ageOf } from "../fleet/age.ts";
import { isArchived, isSettled } from "../fleet/scope.ts";
import type { TurnState } from "../headless/readModel.ts";
import { projectHeading } from "../threads/vocabulary.ts";
import {
  attachStatusOf,
  type FleetThread,
  type ProjectRow,
  type Row,
  rowKey,
  type SettledRow,
  settledKeyOf,
  type ThreadRow,
} from "./fleetModel.ts";
import { cells, clipLine, type Line, padCells, type Seg, seg } from "./line.ts";
import { type GlyphStyle, pullRequestBadge } from "./pullRequestBadge.ts";
import type { Role } from "./theme.ts";

export const STATE_GLYPHS: Readonly<Record<TurnState, string>> = {
  working: "●",
  waiting: "◐",
  idle: "○",
  "cut-off": "◌",
  "blocked-on-approval": "■",
};

export const STATE_ROLES: Readonly<Record<TurnState, Role>> = {
  working: "ok",
  waiting: "info",
  idle: "muted",
  "cut-off": "warn",
  "blocked-on-approval": "err",
};

export const SETTLED_GLYPH = "✓";

/** List widths from which the harness and the role are admitted, before checking they fit. */
const HARNESS_FROM = 90;
const ROLE_FROM = 110;
/**
 * The Request shows only where the detail area can show it whole (the strip from 72 columns, the
 * pane from 120), since a row cuts it short. Below that, the row keeps to name, badges, and age.
 */
const REQUEST_FROM = 72;
/** The fewest cells the Request text may take. */
const REQUEST_MIN = 14;
/** An age, right-aligned in at least 4 cells: `9m`, `12m`, `2d`. */
const AGE_CELLS = 4;
/** The gap between a row's parts. */
const GAP = "  ";

/** The open attention items a row's `!` badge counts, and whether one is an approval, or new. */
export interface Attention {
  readonly count: number;
  readonly approval: boolean;
  readonly fresh: boolean;
}

const NONE: Attention = { count: 0, approval: false, fresh: false };

/** Follows the glyph of an item, or the badge of a row with one, that the user has yet to see. */
export const NEW_MARK = "•";

const own = (thread: FleetThread, fresh: ReadonlySet<string>): Attention => ({
  count: thread.attentionCount,
  approval:
    thread.attentionCount > 0 &&
    (thread.blockedOnApproval || (thread.attentionKinds ?? []).includes("approval-pending")),
  fresh: thread.attentionCount > 0 && fresh.has(thread.id),
});

const plus = (a: Attention, b: Attention): Attention => ({
  count: a.count + b.count,
  approval: a.approval || b.approval,
  fresh: a.fresh || b.fresh,
});

/**
 * The attention each row's badge counts. A Thread's own, plus, while its subtree is collapsed,
 * every hidden descendant's; a collapsed settled fold counts the Threads it holds. So a fold never
 * hides a request for input, as Agent Deck's tree and Herdr roll state up to a folded group.
 */
const attentionOf = (
  rows: ReadonlyArray<Row>,
  threads: ReadonlyArray<FleetThread>,
  fresh: ReadonlySet<string>,
): ReadonlyMap<string, Attention> => {
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const shown = new Map(
    rows.flatMap((row) => (row.kind === "thread" ? [[row.thread.id, row] as const] : [])),
  );
  const keys = new Set(rows.flatMap((row) => (row.kind === "project" ? [] : [rowKey(row)])));
  const result = new Map<string, Attention>();
  const add = (key: string, attention: Attention) => {
    if (attention.count === 0 || !keys.has(key)) return;
    result.set(key, plus(result.get(key) ?? NONE, attention));
  };
  for (const row of shown.values()) add(row.thread.id, own(row.thread, fresh));
  for (const thread of threads) {
    if (shown.has(thread.id) || thread.attentionCount === 0) continue;
    // The nearest shown ancestor in its project decides which row hides it.
    let parent = thread.parent === null ? undefined : byId.get(thread.parent);
    while (parent !== undefined && parent.project === thread.project && !shown.has(parent.id))
      parent = parent.parent === null ? undefined : byId.get(parent.parent);
    const holder =
      parent === undefined || parent.project !== thread.project ? null : shown.get(parent.id)!;
    add(
      holder === null
        ? settledKeyOf(thread.project, null)
        : holder.collapsed
          ? holder.thread.id
          : settledKeyOf(thread.project, holder.thread.id),
      own(thread, fresh),
    );
  }
  return result;
};

/**
 * Each row's tree guides, two cells a level: `├ ` or `└ ` for its own place among its siblings,
 * after `│ ` or two spaces for each ancestor's. Roots have none.
 */
const guidesOf = (rows: ReadonlyArray<Row>): ReadonlyArray<string> => {
  const depth = (row: Row) => (row.kind === "project" ? -1 : row.depth);
  // Walked from the bottom: a row is its siblings' last unless a sibling follows before its
  // parent's subtree ends.
  const last = Array.from(rows, () => true);
  const siblingBelow: Array<boolean> = [];
  for (let at = rows.length - 1; at >= 0; at--) {
    const own = depth(rows[at]!);
    if (own < 0) {
      siblingBelow.length = 0;
      continue;
    }
    last[at] = siblingBelow[own] !== true;
    siblingBelow.length = own + 1;
    siblingBelow[own] = true;
  }
  // Whether the open ancestor at each depth was its siblings' last.
  const lastAt: Array<boolean> = [];
  return rows.map((row, at) => {
    const own = depth(row);
    if (own < 0) return "";
    lastAt[own] = last[at]!;
    if (own === 0) return "";
    const through = lastAt
      .slice(1, own)
      .map((ended) => (ended ? "  " : "│ "))
      .join("");
    return `${through}${last[at] ? "└ " : "├ "}`;
  });
};

const attachBadge = (thread: FleetThread): Line => {
  const status = attachStatusOf(thread);
  if (status === null) return [];
  return [status === "running" ? seg("◆", "accent") : seg("◇", "muted")];
};

/** `!2`, all of them seen, or `!2•`, with a new one among them. */
const attentionBadge = ({ count, approval, fresh }: Attention): Line =>
  count === 0
    ? []
    : [
        seg(`!${count}`, approval ? "err" : "warn", true),
        ...(fresh ? [seg(NEW_MARK, "accent", true)] : []),
      ];

/** The badges after a name, each after a space: `+N ◆ !N• ⏸N`. */
const badgesOf = (row: ThreadRow, attention: Attention): Line =>
  [
    row.collapsed && row.children > 0 ? [seg(`+${row.children}`, "muted")] : [],
    attachBadge(row.thread),
    attentionBadge(attention),
    row.thread.heldCount > 0 ? [seg(`⏸${row.thread.heldCount}`, "warn")] : [],
  ].flatMap((badge) => (badge.length === 0 ? [] : [seg(" "), ...badge]));

/**
 * The fewest cells of its name a row keeps before its pull request badges give way: enough to tell
 * Threads apart. A shorter name keeps all of itself.
 */
const NAME_KEEPS = 12;

/**
 * The pull request badges that fit after the name, each after a space, in `room` cells for the name
 * and them together. Each is whole or left out, from the last, so the name keeps `NAME_KEEPS`
 * cells; the detail lists every one.
 */
const pullRequestsFit = (
  thread: FleetThread,
  room: number,
  glyphs: GlyphStyle,
  faded: boolean,
): Line => {
  const keep = Math.min(cells(thread.name), NAME_KEEPS);
  const fitting: Array<Seg> = [];
  for (const pull of thread.pullRequests ?? []) {
    const badge = [seg(" "), ...pullRequestBadge(pull, glyphs, faded)];
    if (keep + cells(fitting) + cells(badge) > room) break;
    fitting.push(...badge);
  }
  return fitting;
};

const barOf = (selected: boolean): Line =>
  selected ? [seg("▌", "accent"), seg(" ")] : [seg("  ")];

export interface RowsOptions {
  /** The list's width in cells. A row keeps one cell free at its right edge. */
  readonly width: number;
  /** Epoch milliseconds, for the Requests' ages. */
  readonly now: number;
  /** The selected row's key, from `rowKey`. */
  readonly selected: string | null;
  /** The fleet's Threads, for what folds hide. */
  readonly threads: ReadonlyArray<FleetThread>;
  /** The Threads with an item the user has yet to see, by id (`withNewItems`). None by default. */
  readonly fresh?: ReadonlySet<string>;
  /** How a pull request's state is drawn: a Nerd Font glyph, or a letter. Defaults to the glyph. */
  readonly glyphs?: GlyphStyle;
}

/** The widest harness and role among the Thread rows, which pad to them so they align. */
const widestOf = (rows: ReadonlyArray<Row>, field: (thread: FleetThread) => string) =>
  Math.max(0, ...rows.flatMap((row) => (row.kind === "thread" ? [cells(field(row.thread))] : [])));

interface Widths {
  /** The list's width. */
  readonly width: number;
  readonly glyphs: GlyphStyle;
  readonly harness: number;
  readonly role: number;
  readonly age: number;
}

const threadLine = (
  row: ThreadRow,
  guides: string,
  attention: Attention,
  selected: boolean,
  room: number,
  widths: Widths,
  now: number,
): Line => {
  const { thread } = row;
  const settled = isSettled(thread);
  const archived = isArchived(thread);
  const lead: Line = [
    ...barOf(selected),
    seg(guides, "faint"),
    settled
      ? seg(SETTLED_GLYPH, "faint")
      : seg(STATE_GLYPHS[thread.turnState], archived ? "faint" : STATE_ROLES[thread.turnState]),
    seg(" "),
  ];
  const nameRole = settled || archived ? "faint" : undefined;
  const badges = badgesOf(row, attention);
  const fixed = cells(lead) + cells(badges);
  const pulls = pullRequestsFit(thread, room - fixed, widths.glyphs, settled || archived);
  // A name too long for the row is cut, so glyph and badges still show.
  const name = clipLine(
    [seg(thread.name, nameRole, selected || attention.count > 0)],
    room - fixed - cells(pulls),
    {
      ellipsis: true,
    },
  );
  let free = room - fixed - cells(pulls) - cells(name);
  const right: Array<Seg> = [];
  const served = thread.servedRequest;
  if (free >= GAP.length + widths.age) {
    const age = served === null ? "" : ageOf(served.openedAt, now);
    right.unshift(seg(GAP), seg(" ".repeat(widths.age - cells(age)) + age, "muted"));
    free -= GAP.length + widths.age;
  }
  if (widths.width >= HARNESS_FROM && free >= widths.harness + 12) {
    right.unshift(seg(GAP), seg(padCells(thread.harness, widths.harness), "muted"));
    free -= GAP.length + widths.harness;
  }
  if (widths.width >= ROLE_FROM && widths.role > 0 && free >= widths.role + 12) {
    right.unshift(seg(GAP), seg(padCells(thread.role ?? "", widths.role), "faint"));
    free -= GAP.length + widths.role;
  }
  const request =
    served !== null && widths.width >= REQUEST_FROM && free - GAP.length >= REQUEST_MIN
      ? clipLine([seg(served.summary ?? served.firstLine, "muted")], free - GAP.length, {
          ellipsis: true,
        })
      : [];
  const middle: Line = request.length === 0 ? [] : [seg(GAP), ...request];
  const filler = " ".repeat(Math.max(0, free - cells(middle)));
  const line: Line = [...lead, ...name, ...pulls, ...badges, ...middle, seg(filler), ...right];
  // Nothing after the last visible text: a row with no facts ends at its badges.
  return trimEnd(line);
};

/** The line without trailing spaces, so a row with no facts on its right ends at its text. */
const trimEnd = (line: Line): Line => {
  const kept = [...line];
  while (kept.length > 0) {
    const last = kept.at(-1)!;
    const text = last.text.trimEnd();
    if (text !== "") {
      kept[kept.length - 1] = { ...last, text };
      break;
    }
    kept.pop();
  }
  return kept;
};

/** A settled fold: `└ ▸ 2 settled` under a parent, `▸ settled · 2` at a project's bottom. */
const foldLine = (
  row: SettledRow,
  guides: string,
  attention: Attention,
  selected: boolean,
): Line => {
  const label = `${row.collapsed ? "▸" : "▾"} ${row.parent === null ? `settled · ${row.count}` : `${row.count} settled`}`;
  const badge = row.collapsed ? attentionBadge(attention) : [];
  return [
    ...barOf(selected),
    seg(guides, "faint"),
    { ...seg(label, "faint", selected), italic: true },
    ...(badge.length === 0 ? [] : [seg(" "), ...badge]),
  ];
};

/** A project's heading in the all-projects view: `▾ regent  7  ●3 !3`. */
const projectLine = (
  row: ProjectRow,
  threads: ReadonlyArray<FleetThread>,
  fresh: ReadonlySet<string>,
  room: number,
): Line => {
  const mine = threads.filter((thread) => thread.project === row.project);
  const working = mine.filter(
    (thread) => !isSettled(thread) && thread.turnState === "working",
  ).length;
  const attention = mine.map((thread) => own(thread, fresh)).reduce(plus, NONE);
  const tallies: Line = [
    ...(working === 0 ? [] : [seg(" "), seg(`●${working}`, "ok")]),
    ...(attention.count === 0 ? [] : [seg(" "), ...attentionBadge(attention)]),
  ];
  const lead: Line = [seg(" "), seg(row.collapsed ? "▸ " : "▾ ", "faint")];
  const after: Line = [
    seg(GAP),
    seg(String(row.threads), "muted"),
    ...(tallies.length === 0 ? [] : [seg(" "), ...tallies]),
  ];
  // The name gives way first, so a narrow list still shows the project's `!`.
  const name = clipLine(
    [seg(projectHeading(row.project), "accent", true)],
    room - cells(lead) - cells(after),
    { ellipsis: true },
  );
  return [...lead, ...name, ...after];
};

/**
 * Every row's line, at most `width - 1` cells. Measured in cells, never with `.length`, as Ink
 * measures them (`string-width`).
 */
export const rowLines = (rows: ReadonlyArray<Row>, options: RowsOptions): ReadonlyArray<Line> => {
  const { width, now, selected, threads, fresh = new Set<string>() } = options;
  const room = Math.max(0, width - 1);
  const guides = guidesOf(rows);
  const attention = attentionOf(rows, threads, fresh);
  const widths = {
    width,
    glyphs: options.glyphs ?? "nerd",
    harness: widestOf(rows, (thread) => thread.harness),
    role: widestOf(rows, (thread) => thread.role ?? ""),
    age: Math.max(
      AGE_CELLS,
      widestOf(rows, (thread) =>
        thread.servedRequest === null ? "" : ageOf(thread.servedRequest.openedAt, now),
      ),
    ),
  };
  return rows.map((row, at) => {
    switch (row.kind) {
      case "project":
        return clipLine(projectLine(row, threads, fresh, room), room);
      case "settled":
        return clipLine(
          foldLine(row, guides[at]!, attention.get(row.key) ?? NONE, row.key === selected),
          room,
        );
      case "thread":
        return clipLine(
          threadLine(
            row,
            guides[at]!,
            attention.get(row.thread.id) ?? NONE,
            row.thread.id === selected,
            room,
            widths,
            now,
          ),
          room,
        );
    }
  });
};
