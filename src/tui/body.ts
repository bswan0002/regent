/**
 * The TUI's body section: the fleet's tree, one glyph-first row per project heading and Thread
 * (`rows.ts`), at every width. The selected row gets the accent bar and the
 * selection tint across the list's width.
 */
import { Box, type DOMElement } from "ink";
import { createElement as h, type ReactElement, type Ref, useContext } from "react";
import { type FleetThread, type Row } from "./fleetModel.ts";
import type { ListLine } from "./inbox.ts";
import { fitLine, type Line, seg, TextLine } from "./line.ts";
import type { GlyphStyle } from "./pullRequestBadge.ts";
import type { MoveMarks } from "./move.ts";
import { markedLines, rowLines } from "./rows.ts";
import { ThemeContext } from "./theme.ts";

/** A run of the list's lines, from `from` up to `to`, counted from the first one shown. */
export interface Thumb {
  readonly from: number;
  readonly to: number;
}

export interface BodyProps {
  /** Every row of the tree; facts such as the harness align across them all. */
  readonly rows: ReadonlyArray<Row>;
  /** The fleet's Threads, for the attention a fold hides. */
  readonly threads: ReadonlyArray<FleetThread>;
  /** The Threads with an item the user has yet to see, by id. */
  readonly fresh: ReadonlySet<string>;
  readonly firstShown: number;
  /** The rows the list has room for. */
  readonly listHeight: number;
  /** The lines marked to say how far down the list is (#868), or null when every row shows. */
  readonly thumb: Thumb | null;
  /** The selected Thread's id. */
  readonly selected: string | null;
  /** The key, from `hoverKeyOf`, of the row under the pointer (#788). */
  readonly hovered: string | null;
  readonly columns: number;
  /** Epoch milliseconds, for the served Requests' ages. */
  readonly now: number;
  /** How a pull request's state is drawn. */
  readonly glyphs: GlyphStyle;
  /** What the body says in place of the tree (`states.ts`), when it has none to show. */
  readonly notice: ReadonlyArray<Line>;
  /** The tree is the last one before the Daemon was lost, so it is dimmed. */
  readonly dimmed: boolean;
  /** What to mark while a Thread moves in the tree, or null. */
  readonly marks: MoveMarks | null;
  /** The list, which the app measures for its height. */
  readonly listRef: Ref<DOMElement>;
}

/** A row's key for the hover: a Thread's id, or a project heading's, which a click folds. */
export const hoverKeyOf = (row: Row): string =>
  row.kind === "project" ? `project:${row.project}` : row.thread.id;

export const Body = ({
  rows,
  threads,
  fresh,
  selected,
  hovered,
  columns,
  now,
  glyphs,
  marks,
  ...list
}: BodyProps): ReactElement => {
  const drawn = rowLines(rows, { width: columns, now, selected, threads, fresh, glyphs });
  const lines = marks
    ? markedLines(drawn, rows, marks, {
        firstShown: list.firstShown,
        height: list.listHeight,
        width: columns,
      })
    : drawn;
  const at = hovered === null ? -1 : rows.findIndex((row) => hoverKeyOf(row) === hovered);
  return h(ListBody, {
    ...list,
    lines: rows.map((row, at) => ({
      key: row.kind === "project" ? null : row.thread.id,
      line: lines[at]!,
    })),
    selected,
    hovered: at === -1 ? null : at,
    columns,
  });
};

export interface ListBodyProps {
  /** The list's lines; a null key is a heading, which can't be selected. */
  readonly lines: ReadonlyArray<ListLine>;
  readonly firstShown: number;
  readonly listHeight: number;
  /** Drawn in the last cell, which a list that passes it leaves free. */
  readonly thumb?: Thumb | null;
  /** The selected line's key. */
  readonly selected: string | null;
  /** The index, among `lines`, of the line under the pointer (#788). */
  readonly hovered: number | null;
  readonly columns: number;
  /** What the body says in place of the list, when it has nothing to show. */
  readonly notice: ReadonlyArray<Line>;
  /** The lines are the last ones before the Daemon was lost, so they are dimmed. */
  readonly dimmed: boolean;
  readonly listRef: Ref<DOMElement>;
}

/**
 * A body's list, the Fleet's tree or the Inbox's groups: the lines that fit, the selected one
 * tinted across the list's width, and the one under the pointer, when another, in the fainter
 * hover tint.
 */
export const ListBody = ({
  lines,
  firstShown,
  listHeight,
  thumb,
  selected,
  hovered,
  columns,
  notice,
  dimmed,
  listRef,
}: ListBodyProps): ReactElement => {
  const shown = lines.slice(firstShown, firstShown + listHeight).map(({ key, line: text }, at) => {
    const line =
      thumb != null && at >= thumb.from && at < thumb.to
        ? [...fitLine(text, columns - 1), seg("┃", "faint")]
        : text;
    const id = key ?? `heading:${firstShown + at}`;
    // The tint spans the list's width, so the selected line is padded to it.
    if (key !== null && key === selected) {
      return h(TextLine, {
        key: id,
        line: fitLine(line, columns),
        width: columns,
        role: "selection",
      });
    }
    // The hover's tint is under each segment, so a dimmed line stays dimmed.
    const drawn =
      firstShown + at === hovered
        ? fitLine(line, columns).map((part) => ({ ...part, tint: "hover" as const }))
        : line;
    return h(TextLine, {
      key: id,
      line: drawn,
      width: columns,
      ...(dimmed ? { role: "faint" as const } : {}),
    });
  });
  return h(
    Box,
    {
      ref: listRef,
      flexDirection: "column",
      flexGrow: 1,
      flexShrink: 1,
      flexBasis: 0,
      overflow: "hidden",
    },
    ...notice.map((line, at) => h(TextLine, { key: `notice:${at}`, line, width: columns })),
    ...shown,
  );
};

/**
 * The detail pane (`detail.ts`), behind a dim `│` that runs the body's height. Lines past its
 * height are cut, as the list's are.
 */
export const Pane = ({
  lines,
  width,
}: {
  readonly lines: ReadonlyArray<Line>;
  /** Its width in cells, the `│` not counted. */
  readonly width: number;
}): ReactElement => {
  const { faint } = useContext(ThemeContext);
  return h(
    Box,
    {
      flexDirection: "column",
      width: width + 1,
      flexShrink: 0,
      overflow: "hidden",
      borderStyle: "single",
      borderTop: false,
      borderRight: false,
      borderBottom: false,
      borderColor: faint.color,
      borderDimColor: faint.dimColor,
    },
    // An empty Ink `Text` takes no row, so a blank line is a space.
    ...lines.map((line, at) =>
      h(TextLine, { key: at, line: line.length === 0 ? [seg(" ")] : line, width }),
    ),
  );
};
