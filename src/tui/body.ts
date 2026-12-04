/**
 * The TUI's body section: the fleet's tree, one glyph-first row per project heading, Thread, and
 * settled fold line (`rows.ts`), at every width. The selected row gets the accent bar and the
 * selection tint across the list's width.
 */
import { Box, type DOMElement } from "ink";
import { createElement as h, type ReactElement, type Ref } from "react";
import { type FleetThread, type Row, rowKey } from "./fleetModel.ts";
import type { ListLine } from "./inbox.ts";
import { fitLine, type Line, seg, TextLine } from "./line.ts";
import { rowLines } from "./rows.ts";
import { theme } from "./theme.ts";

export interface BodyProps {
  /** Every row of the tree; facts such as the harness align across them all. */
  readonly rows: ReadonlyArray<Row>;
  /** The fleet's Threads, for the attention a fold hides. */
  readonly threads: ReadonlyArray<FleetThread>;
  readonly firstShown: number;
  /** The rows the list has room for. */
  readonly listHeight: number;
  /** The selected row's key, from `rowKey`. */
  readonly selected: string | null;
  readonly columns: number;
  /** Epoch milliseconds, for the served Requests' ages. */
  readonly now: number;
  /** What the body says in place of the tree (`states.ts`), when it has none to show. */
  readonly notice: ReadonlyArray<Line>;
  /** The tree is the last one before the Daemon was lost, so it is dimmed. */
  readonly dimmed: boolean;
  /** The list, which the app measures for its height. */
  readonly listRef: Ref<DOMElement>;
}

export const Body = ({
  rows,
  threads,
  firstShown,
  listHeight,
  selected,
  columns,
  now,
  notice,
  dimmed,
  listRef,
}: BodyProps): ReactElement => {
  const lines = rowLines(rows, { width: columns, now, selected, threads });
  const shown = rows.slice(firstShown, firstShown + listHeight).map((row, at) => {
    const line = lines[firstShown + at]!;
    const key = row.kind === "project" ? `project:${row.project}` : rowKey(row);
    const chosen = row.kind !== "project" && key === selected;
    // The tint spans the list's width, so the selected row is padded to it.
    return chosen
      ? h(TextLine, { key, line: fitLine(line, columns), width: columns, role: "selection" })
      : h(TextLine, { key, line, width: columns, ...(dimmed ? { role: "faint" as const } : {}) });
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

export interface InboxBodyProps {
  /** The Inbox's lines: group headings and items (`inbox.ts`). */
  readonly lines: ReadonlyArray<ListLine>;
  readonly firstShown: number;
  readonly listHeight: number;
  /** The selected item's key. */
  readonly selected: string | null;
  readonly columns: number;
  /** What the body says in place of the Inbox, when it has nothing to list. */
  readonly notice: ReadonlyArray<Line>;
  /** The items are the last ones before the Daemon was lost, so they are dimmed. */
  readonly dimmed: boolean;
  readonly listRef: Ref<DOMElement>;
}

/** The Inbox view's body: its groups and items, the selected one tinted across the list's width. */
export const InboxBody = ({
  lines,
  firstShown,
  listHeight,
  selected,
  columns,
  notice,
  dimmed,
  listRef,
}: InboxBodyProps): ReactElement => {
  const shown = lines.slice(firstShown, firstShown + listHeight).map(({ key, line }, at) => {
    const id = key ?? `heading:${firstShown + at}`;
    return key !== null && key === selected
      ? h(TextLine, { key: id, line: fitLine(line, columns), width: columns, role: "selection" })
      : h(TextLine, {
          key: id,
          line,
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
}): ReactElement =>
  h(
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
      borderColor: theme.faint.color,
      borderDimColor: theme.faint.dimColor,
    },
    // An empty Ink `Text` takes no row, so a blank line is a space.
    ...lines.map((line, at) =>
      h(TextLine, { key: at, line: line.length === 0 ? [seg(" ")] : line, width }),
    ),
  );
