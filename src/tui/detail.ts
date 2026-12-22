/**
 * The detail area (spec `docs/research/tui-redesign.md`, Layout and Detail): the selected row, as
 * a pane beside the list or a strip under it. The list wins on a short screen, as lazygit's
 * portrait rule weighs height as well as width.
 */
import { causeIdOf, type AttentionItemView } from "../attention/attention.ts";
import { ageSegment } from "./age.ts";
import { isArchived } from "../fleet/scope.ts";
import type { TurnState } from "../headless/readModel.ts";
import { commandLine, durationText } from "../waits/waits.ts";
import { attachStatusOf, type FleetThread, isNew, type ThreadRow } from "./fleetModel.ts";
import {
  breakingWords,
  cells,
  clipLine,
  clipMiddle,
  flat,
  type Line,
  seg,
  wrapLine,
  wrapText,
} from "./line.ts";
import { type GlyphStyle, linkedSeg, numberSeg, PR_GLYPHS, PR_ROLES } from "./pullRequestBadge.ts";
import { NEW_MARK, STATE_GLYPHS, STATE_ROLES } from "./rows.ts";

const PANE_FROM = 120;
const STRIP_FROM = 72;
/** The rows the list keeps before any detail shows. */
const LIST_MIN_ROWS = 8;
/** The pane's share of the width, and its bounds in cells, the `│` before it not counted. */
const PANE_SHARE = 0.34;
const PANE_MIN = 40;
const PANE_MAX = 52;

export type DetailLayout =
  | { readonly kind: "pane"; readonly listWidth: number; readonly paneWidth: number }
  | { readonly kind: "strip" }
  | { readonly kind: "none" };

export interface LayoutModel {
  readonly columns: number;
  /** The rows the list would have with no detail, at a list width: a wrapped status takes more. */
  readonly rowsAt: (listWidth: number) => number;
  /** The rows the strip would take, its rule included. */
  readonly stripLines: number;
  /**
   * The narrowest width the strip shows at: 72 for a Thread, whose row shows its Request from
   * there; the Inbox's rows cut an item's text at every width, so its strip shows at any.
   */
  readonly stripFrom?: number;
}

/** Where the detail goes at this size: a pane, a strip, or nowhere. */
export const detailLayout = ({
  columns,
  rowsAt,
  stripLines,
  stripFrom = STRIP_FROM,
}: LayoutModel): DetailLayout => {
  if (columns >= PANE_FROM) {
    const paneWidth = Math.min(PANE_MAX, Math.max(PANE_MIN, Math.round(columns * PANE_SHARE)));
    const listWidth = columns - paneWidth - 1;
    return rowsAt(listWidth) >= LIST_MIN_ROWS
      ? { kind: "pane", listWidth, paneWidth }
      : { kind: "none" };
  }
  if (columns >= stripFrom && rowsAt(columns) - stripLines >= LIST_MIN_ROWS) {
    return { kind: "strip" };
  }
  return { kind: "none" };
};

/** What the detail reads beside the selected row. */
export interface DetailContext {
  /** Epoch milliseconds, for the Request's age. */
  readonly now: number;
  /** Every open attention item; a Thread's are those with its id. */
  readonly attention: ReadonlyArray<AttentionItemView>;
  /** How a pull request's state is drawn. Defaults to its Nerd Font glyph. */
  readonly glyphs?: GlyphStyle;
  /** A prompt can be reviewed here, even when its CLI command would be cut short. */
  readonly chat?: boolean;
}

const STATE_WORDS: Readonly<Record<TurnState, string>> = {
  working: "working",
  waiting: "waiting",
  idle: "idle",
  "cut-off": "cut off",
  "blocked-on-approval": "needs approval",
};

/** The Thread's name in bold, then its state's glyph and word in the state's colour. */
const nameLine = (thread: FleetThread): Line => {
  const state: Line = isArchived(thread)
    ? [seg(`${STATE_GLYPHS[thread.turnState]} archived`, "faint")]
    : [
        seg(
          `${STATE_GLYPHS[thread.turnState]} ${STATE_WORDS[thread.turnState]}`,
          STATE_ROLES[thread.turnState],
        ),
      ];
  return [seg(thread.name, undefined, true), seg("  "), ...state];
};

/** An isolated workspace's branch; a shared one has none of its own. */
const branchOf = (thread: FleetThread): string | null =>
  thread.workspace.provider === "shared" ? null : thread.workspace.branch;

const joined = (parts: ReadonlyArray<string | null>) =>
  parts.filter((part): part is string => part !== null && part !== "").join(" · ");

const attachOf = (thread: FleetThread): Line => {
  switch (attachStatusOf(thread)) {
    case null:
      return [seg("headless", "muted")];
    case "running":
      return [seg("◆ attached in Rex", "accent")];
    case "closing":
      return [seg("◇ closing in Rex", "muted")];
    default:
      return [seg("◇ opening in Rex", "muted")];
  }
};

/** The requester as the user reads it: `you` for the human. */
const requesterOf = (requester: string) => (requester === "human" ? "you" : requester);

const itemsOf = (thread: FleetThread, context: DetailContext) =>
  context.attention.filter((each) => each.threadId === thread.id);

const bang = (each: AttentionItemView): Line => [
  seg("!", each.kind === "approval-pending" ? "err" : "warn", true),
  ...(isNew(each) ? [seg(NEW_MARK, "accent", true)] : []),
  seg(" "),
];

const heading = (text: string): Line => [seg(text, "muted", true)];

/** Each line after a one-space margin; a blank line stays empty. */
const inPane = (lines: ReadonlyArray<Line>): ReadonlyArray<Line> =>
  lines.map((line) => (line.length === 0 ? [] : [seg(" "), ...line]));

/**
 * How far the pane wraps: the spec's line counts, then without gaps and with one line of the
 * Request, then one line each, then without the items' hints, then with fewer items and a line that
 * says how many more the Inbox has. The Request takes whatever height its form leaves (#853).
 */
interface PaneForm {
  /** The lines kept for the Request. */
  readonly request: number;
  readonly item: number;
  /** Blank lines between the sections. */
  readonly gaps: boolean;
  readonly hints: boolean;
  /** The most items shown. */
  readonly items: number;
}

const FULL: PaneForm = {
  request: 3,
  item: 2,
  gaps: true,
  hints: true,
  items: Number.POSITIVE_INFINITY,
};
const TIGHT: PaneForm = { ...FULL, request: 1, gaps: false };
const COMPACT: PaneForm = { ...TIGHT, item: 1 };

/** Shells, whose single-letter flags take no value but `-o`'s, and whose `-c` runs a script. */
const SHELLS = new Set(["sh", "bash", "zsh", "dash"]);
/** Runtimes recognised only as `<runtime> <script> [args]`; any option before the script and the
 * command reads as it is. */
const RUNTIMES = new Set(["node", "bun", "python", "python3", "ruby", "perl"]);

const baseName = (word: string) => word.replace(/\/+$/u, "").split("/").at(-1) || word;

/**
 * What a wait is on, as its pane line names it: `land.sh 764` for `sh /abs/path/land.sh 764`, the
 * script of `sh -c "<script>"` with its leading absolute path's directory dropped, or the
 * program's basename and its arguments. An invocation it doesn't recognise keeps its arguments.
 */
export const waitLabel = (argv: ReadonlyArray<string>): string => {
  const [program, ...rest] = argv;
  if (program === undefined) return "";
  const name = baseName(program);
  let at = 0;
  if (SHELLS.has(name)) {
    for (; at < rest.length && /^-[a-np-z]+$/u.test(rest[at]!); at++) {
      const script = rest[at + 1];
      if (rest[at]!.endsWith("c") && script !== undefined) {
        return flat(script).replace(/^\/\S*\//u, "");
      }
    }
  }
  const script = rest[at];
  if ((SHELLS.has(name) || RUNTIMES.has(name)) && script !== undefined && !script.startsWith("-")) {
    return commandLine([baseName(script), ...rest.slice(at + 1)]);
  }
  return commandLine([name, ...rest]);
};

/** A wait's line: its glyph, what it is on, then its age and timeout, which a long command never hides. */
const waitLine = (
  wait: NonNullable<FleetThread["waits"]>[number],
  now: number,
  room: number,
): Line => {
  const glyph = `${STATE_GLYPHS.waiting} `;
  const age = [
    seg(" · ", "muted"),
    ageSegment(wait.startedAt, now),
    ...(wait.timeoutMs === null ? [] : [seg(` of ${durationText(wait.timeoutMs)}`, "muted")]),
  ];
  const label = clipMiddle(waitLabel(wait.command), room - cells(glyph) - cells(age));
  return clipLine(
    [seg(glyph, STATE_ROLES.waiting), ...(label === "" ? [] : [seg(label)]), ...age],
    room,
    { ellipsis: true },
  );
};

/** An item's lines at a form: its summary, then its hint if the form keeps hints. */
type ItemLines = (each: AttentionItemView, form: PaneForm) => ReadonlyArray<Line>;

/**
 * Wraps each item once per wrapping it is asked for, since the pane tries several forms and each
 * draws every item it keeps.
 */
const itemLinesIn = (room: number): ItemLines => {
  const wrapped = new Map<AttentionItemView, Map<string, ReadonlyArray<Line>>>();
  return (each, form) => {
    const key = `${form.item}:${form.hints}`;
    const forItem = wrapped.get(each) ?? new Map<string, ReadonlyArray<Line>>();
    wrapped.set(each, forItem);
    const known = forItem.get(key);
    if (known !== undefined) return known;
    const indent = [seg("  ")];
    const lines = [
      ...wrapLine([...bang(each), seg(flat(each.summary))], room, { maxLines: form.item, indent }),
      ...(form.hints
        ? wrapLine([seg("  "), seg(flat(each.hint), "muted")], room, {
            maxLines: form.item,
            indent,
          })
        : []),
    ];
    forItem.set(key, lines);
    return lines;
  };
};

const threadPane = (
  thread: FleetThread,
  context: DetailContext,
  room: number,
  form: PaneForm,
  itemLines: ItemLines,
): ReadonlyArray<Line> => {
  const wrap = (line: Line, maxLines: number, indent: Line = []) =>
    wrapLine(line, room, { maxLines, indent });
  const gap: ReadonlyArray<Line> = form.gaps ? [[]] : [];
  const branch = branchOf(thread);
  const served = thread.servedRequest;
  const request: ReadonlyArray<Line> =
    served === null
      ? []
      : [
          ...gap,
          ...wrap(
            [
              ...heading("Request"),
              seg(`  from ${requesterOf(served.requester)} · `, "muted"),
              ageSegment(served.openedAt, context.now),
            ],
            1,
          ),
          ...wrapText(served.excerpt ?? served.firstLine, room, form.request),
        ];
  const items = itemsOf(thread, context);
  const needs: ReadonlyArray<Line> =
    items.length === 0
      ? []
      : [
          ...gap,
          [
            seg("Needs You", "warn", true),
            seg("  "),
            seg("i", "accent", true),
            seg(" to act", "muted"),
          ],
          ...items.slice(0, form.items).flatMap((each) => itemLines(each, form)),
          ...(items.length > form.items
            ? wrap([seg(`+${items.length - form.items} more`, "muted")], 1)
            : []),
        ];
  const pulls = thread.pullRequests ?? [];
  const pullRequests: ReadonlyArray<Line> =
    pulls.length === 0
      ? []
      : [
          ...gap,
          heading("Pull requests"),
          ...pulls.flatMap((pull) => [
            ...wrap(
              [
                seg(PR_GLYPHS[context.glyphs ?? "nerd"][pull.state], PR_ROLES[pull.state]),
                seg(` ${pull.repo} `),
                numberSeg(pull, PR_ROLES[pull.state]),
                seg(` ${pull.state}`, PR_ROLES[pull.state]),
              ],
              2,
              [seg("  ")],
            ),
            // The whole URL, broken across lines rather than cut: the fallback for a link that
            // can't be clicked.
            ...wrapLine(
              breakingWords([linkedSeg(pull.url, pull, "muted")], room - 2),
              room - 2,
            ).map((line) => [seg("  "), ...line]),
          ]),
        ];
  const waits = thread.waits ?? [];
  const waiting: ReadonlyArray<Line> =
    waits.length === 0
      ? []
      : [
          ...gap,
          [
            ...heading("Waits"),
            seg("  "),
            seg("c", "accent", true),
            seg(waits.length === 1 ? " to cancel" : " cancels the oldest", "muted"),
          ],
          ...waits.map((wait) => waitLine(wait, context.now, room)),
        ];
  return [
    ...wrap(nameLine(thread), 1),
    ...wrap(
      [
        seg(
          joined([
            thread.role,
            thread.harness,
            thread.model,
            // Only when set (#808): none is the harness's own default.
            thread.effort == null ? null : `${thread.effort} effort`,
          ]),
          "muted",
        ),
      ],
      1,
    ),
    ...wrap([...attachOf(thread), ...(branch === null ? [] : [seg(`  ⎇ ${branch}`, "muted")])], 1),
    ...pullRequests,
    ...request,
    ...needs,
    ...waiting,
  ];
};

/**
 * The most items, of `count`, that fit, or none when even none does. Without hints each item takes
 * one line, and the `+N more` that replaces the dropped ones takes one, so keeping fewer never
 * takes more lines: a search by halves finds what trying each count from the most would, in
 * log(count) tries rather than count, each of which draws the pane.
 */
const mostKept = (count: number, fits: (items: number) => boolean) => {
  let low = 0;
  let high = count;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle - 1;
  }
  return low;
};

/**
 * The pane's lines for the selected row, at most `width - 1` cells each and `height` lines. Too
 * tall as the spec wraps them, they give way as `PaneForm` says, so what needs you still shows.
 */
export const paneLines = (
  selected: ThreadRow,
  context: DetailContext,
  width: number,
  height = Number.POSITIVE_INFINITY,
): ReadonlyArray<Line> => {
  // A cell of margin each side.
  const room = Math.max(1, width - 2);
  const count = itemsOf(selected.thread, context).length;
  const itemLines = itemLinesIn(room);
  const linesIn = (form: PaneForm) => threadPane(selected.thread, context, room, form, itemLines);
  const fits = (form: PaneForm) => linesIn(form).length <= height;
  const keeping = (items: number) => ({ ...COMPACT, hints: false, items });
  const form =
    [FULL, TIGHT, COMPACT].find(fits) ?? keeping(mostKept(count, (n) => fits(keeping(n))));
  const free = height - linesIn({ ...form, request: 0 }).length;
  return inPane(linesIn({ ...form, request: Math.max(1, free) })).slice(0, height);
};

/**
 * The strip's lines for the selected row, at most `width - 1` cells each: the name, state, and
 * `role · harness · branch`, then the first item that needs you, or else the Request, if any.
 */
export const stripLines = (
  selected: ThreadRow,
  context: DetailContext,
  width: number,
): ReadonlyArray<Line> => {
  const room = Math.max(0, width - 1);
  const fit = (line: Line): Line => clipLine([seg(" "), ...line], room, { ellipsis: true });
  const { thread } = selected;
  const facts = joined([thread.role, thread.harness, branchOf(thread)]);
  const first = fit([
    ...nameLine(thread),
    ...(facts === "" ? [] : [seg("  "), seg(facts, "muted")]),
  ]);
  const [item] = itemsOf(thread, context);
  if (item !== undefined) {
    const id = !context.chat
      ? null
      : item.kind === "question-unanswered"
        ? causeIdOf(item.id, "question-unanswered")
        : item.kind === "approval-pending"
          ? causeIdOf(item.id, "approval")
          : null;
    // Keep ids and full CLI commands in the wide pane. A cut-off command
    // in the strip gives the reader no usable way to review the request.
    const summary = flat(item.summary);
    return [
      first,
      fit([
        ...bang(item),
        seg(id ? summary.replace(" (" + id + ")", "").replace(" " + id + " ", " ") : summary),
      ]),
      fit([seg("  "), seg(id ? "C review in chat · i inbox" : flat(item.hint), "muted")]),
    ];
  }
  const served = thread.servedRequest;
  if (served === null) return [first];
  return [
    first,
    fit([
      seg(`${requesterOf(served.requester)} · `, "muted"),
      ageSegment(served.openedAt, context.now),
      seg("  "),
      seg(flat(served.firstLine)),
    ]),
  ];
};
