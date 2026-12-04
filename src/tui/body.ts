/**
 * The TUI's body section: the fleet's tree, a row per project, Thread, and settled fold line. A
 * wide terminal gets a table, a Thread's role, harness, mode, turn state, inbox and held counts,
 * workspace, attention marker, and the Request it serves under a heading line; a narrow pane gets
 * one compact line per Thread. The rows ticket (#544) replaces both with glyph-first rows.
 */
import { Box, type DOMElement } from "ink";
import { createElement as h, type ReactElement, type Ref } from "react";
import { ageOf } from "../fleet/age.ts";
import type { TurnState } from "../headless/readModel.ts";
import { hiddenAsSettled } from "../threads/operations.ts";
import { modeLabel, projectHeading } from "../threads/vocabulary.ts";
import {
  type FleetThread,
  type ProjectRow,
  type Row,
  rowKey,
  type SettledRow,
  type ThreadRow,
} from "./fleetModel.ts";
import { cells, clipLine, type Line, padCells, seg, TextLine } from "./line.ts";
import type { Role } from "./theme.ts";

export const STATE_ROLES: Readonly<Record<TurnState, Role>> = {
  working: "ok",
  waiting: "info",
  "cut-off": "warn",
  "blocked-on-approval": "err",
  idle: "muted",
};

export const STATE_GLYPHS: Readonly<Record<TurnState, string>> = {
  working: "●",
  waiting: "◐",
  "cut-off": "◌",
  "blocked-on-approval": "■",
  idle: "○",
};

/** A Thread's tree prefix: its depth, and whether it has a subtree, open or collapsed. */
const branchOf = (row: ThreadRow) =>
  `${"  ".repeat(row.depth)}${row.children === 0 ? "  " : row.collapsed ? "▸ " : "▾ "}`;

/** A settled line (#514): `▸ 3 settled` under a parent, `▸ settled (2)` for a project's roots. */
const settledLineOf = (row: SettledRow) =>
  `${"  ".repeat(row.depth)}${row.collapsed ? "▸ " : "▾ "}${row.parent === null ? `settled (${row.count})` : `${row.count} settled`}`;

interface Cells {
  readonly name: string;
  readonly role: string;
  readonly harness: string;
  readonly mode: string;
  readonly state: TurnState;
  readonly inbox: string;
  readonly workspace: string;
  readonly attention: string;
  readonly request: string;
}

/** An isolated workspace's branch, and its state unless it is ready; blank for a shared one. */
const workspaceOf = (thread: FleetThread) => {
  const { workspace } = thread;
  if (workspace.provider === "shared") return "";
  const name = workspace.branch ?? workspace.provider;
  return workspace.state === "ready" ? name : `${name} (${workspace.state})`;
};

const cellsOf = (row: ThreadRow, now: number): Cells => {
  const { thread } = row;
  const served = thread.servedRequest;
  return {
    name: `${branchOf(row)}${thread.name}${row.collapsed ? ` (+${row.children})` : ""}`,
    role: thread.role ?? "",
    harness: thread.harness,
    mode: modeLabel(thread),
    state: thread.turnState,
    inbox:
      thread.heldCount === 0
        ? String(thread.inboxCount)
        : `${thread.inboxCount} (${thread.heldCount} held)`,
    workspace: workspaceOf(thread),
    attention: thread.attentionCount === 0 ? "" : `!${thread.attentionCount}`,
    request:
      served === null
        ? ""
        : // The TUI is the human's, so their own Requests are from "you".
          `${served.firstLine} · ${ageOf(served.openedAt, now)} from ${served.requester === "human" ? "you" : served.requester}`,
  };
};

const HEADINGS: Readonly<Record<keyof Cells, string>> = {
  name: "THREAD",
  role: "ROLE",
  harness: "HARNESS",
  mode: "MODE",
  state: "STATE",
  inbox: "INBOX",
  workspace: "WORKSPACE",
  attention: "!",
  request: "SERVING",
};

const COLUMNS = [
  "name",
  "role",
  "harness",
  "mode",
  "state",
  "inbox",
  "workspace",
  "attention",
] as const;

/** An archived Thread the fleet keeps because it waits on the user stands out; the rest are history. */
const modeRole = (mode: string): Role | undefined =>
  mode === "archived" || mode === "settled"
    ? "faint"
    : mode.startsWith("archived")
      ? "warn"
      : undefined;

type Column = (typeof COLUMNS)[number];

/** Each column's style in a Thread's row. */
const COLUMN_STYLES: Readonly<
  Record<Column, (cell: Cells, thread: FleetThread) => { role?: Role; bold?: boolean }>
> = {
  name: (_cell, thread) => (hiddenAsSettled(thread) ? { role: "faint" } : {}),
  role: () => ({ role: "faint" }),
  harness: () => ({}),
  mode: (cell) => {
    const role = modeRole(cell.mode);
    return role === undefined ? {} : { role };
  },
  state: (cell) => ({ role: STATE_ROLES[cell.state] }),
  inbox: () => ({}),
  workspace: (cell) => ({ role: cell.workspace.endsWith("(kept)") ? "warn" : "faint" }),
  attention: () => ({ role: "warn", bold: true }),
};

/** The wide table: its heading, and a Thread's row, with columns as wide as every row needs. */
const tableOf = (rows: ReadonlyArray<Row>, now: number) => {
  const threadRows = rows.filter((each): each is ThreadRow => each.kind === "thread");
  const table = new Map(threadRows.map((each) => [each.thread.id, cellsOf(each, now)]));
  const allCells = [...table.values()];
  const widths = Object.fromEntries(
    COLUMNS.map((column) => [
      column,
      Math.max(cells(HEADINGS[column]), ...allCells.map((cell) => cells(cell[column]))),
    ]),
  ) as Record<Column, number>;
  // The workspace column shows only when some row has an isolated workspace.
  const shown = COLUMNS.filter(
    (column) => column !== "workspace" || allCells.some((cell) => cell.workspace !== ""),
  );
  return {
    heading: `  ${shown.map((column) => padCells(HEADINGS[column], widths[column])).join("  ")}  ${HEADINGS.request}`,
    line: (row: ThreadRow, chosen: boolean): Line => {
      const cell = table.get(row.thread.id)!;
      return [
        seg(chosen ? "› " : "  "),
        ...shown.flatMap((column) => {
          const { role, bold } = COLUMN_STYLES[column](cell, row.thread);
          return [seg(padCells(cell[column], widths[column]), role, bold), seg("  ")];
        }),
        seg(cell.request, "faint"),
      ];
    },
  };
};

/** The screen rows above the list: the table's heading line, when there is one. */
export const bodyHeadingLines = (narrow: boolean, rows: number): number =>
  narrow || rows === 0 ? 0 : 1;

export interface BodyProps {
  /** Every row of the tree; the table's columns fit them all. */
  readonly rows: ReadonlyArray<Row>;
  readonly firstShown: number;
  /** The rows the list has room for. */
  readonly listHeight: number;
  /** The selected row's key, from `rowKey`. */
  readonly selected: string | null;
  readonly narrow: boolean;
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
  firstShown,
  listHeight,
  selected,
  narrow,
  columns,
  now,
  notice,
  dimmed,
  listRef,
}: BodyProps): ReactElement => {
  const isSelected = (key: string) => key === selected;
  const row = (key: string, line: Line, role?: Role, bold?: boolean) =>
    h(TextLine, {
      key,
      line,
      width: columns,
      ellipsis: true,
      ...(dimmed ? { role: "faint" as const } : role === undefined ? {} : { role }),
      ...(bold === undefined ? {} : { bold }),
    });
  const projectRow = (project: ProjectRow) =>
    row(
      `project:${project.project}`,
      [
        seg(
          `${project.collapsed ? "▸" : "▾"} ${projectHeading(project.project)} (${project.threads})`,
        ),
      ],
      "accent",
      true,
    );
  const settledRow = (settled: SettledRow) =>
    row(
      settled.key,
      [seg(`${isSelected(settled.key) ? "› " : "  "}${settledLineOf(settled)}`, "faint")],
      isSelected(settled.key) ? "selection" : undefined,
    );
  const narrowLine = (thread: ThreadRow, chosen: boolean): Line => {
    const { thread: shown } = thread;
    const attention = shown.attentionCount === 0 ? "" : ` !${shown.attentionCount}`;
    const prefix = `${chosen ? "› " : "  "}${branchOf(thread)}`;
    const room = Math.max(1, columns - cells(prefix) - 2 - cells(attention));
    const name = clipLine([seg(shown.name)], room, { ellipsis: true })
      .map((part) => part.text)
      .join("");
    const settledOrArchived = shown.archivedAt !== null || hiddenAsSettled(shown);
    const mode = modeLabel(shown);
    return [
      seg(prefix),
      seg(name, settledOrArchived ? "faint" : undefined),
      seg(" "),
      seg(STATE_GLYPHS[shown.turnState], STATE_ROLES[shown.turnState]),
      seg(attention, "warn", true),
      ...(settledOrArchived ? [seg(" "), seg(mode, modeRole(mode))] : []),
    ];
  };
  const table = narrow ? null : tableOf(rows, now);
  const threadRow = (thread: ThreadRow) => {
    const chosen = isSelected(rowKey(thread));
    return row(
      thread.thread.id,
      table === null ? narrowLine(thread, chosen) : table.line(thread, chosen),
      chosen ? "selection" : undefined,
    );
  };
  return h(
    Box,
    { flexDirection: "column", flexGrow: 1, flexShrink: 1, flexBasis: 0 },
    ...(table === null || bodyHeadingLines(narrow, rows.length) === 0
      ? []
      : [row("heading", [seg(table.heading)], "faint")]),
    h(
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
      ...rows.slice(firstShown, firstShown + listHeight).map((shown) => {
        if (shown.kind === "project") return projectRow(shown);
        if (shown.kind === "settled") return settledRow(shown);
        return threadRow(shown);
      }),
    ),
  );
};
