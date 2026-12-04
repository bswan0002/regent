/**
 * The TUI's body section: the fleet's tree, a row per project, Thread, and settled fold line. A
 * wide terminal gets a table, a Thread's role, harness, mode, turn state, inbox and held counts,
 * workspace, attention marker, and the Request it serves under a heading line; a narrow pane gets
 * one compact line per Thread. The rows ticket (#544) replaces both with glyph-first rows.
 */
import { Box, type DOMElement } from "ink";
import { createElement as h, type Ref } from "react";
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

const STATE_ROLES: Readonly<Record<TurnState, Role>> = {
  working: "ok",
  waiting: "info",
  "cut-off": "warn",
  "blocked-on-approval": "err",
  idle: "muted",
};

const STATE_GLYPHS: Readonly<Record<TurnState, string>> = {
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

/** The screen rows above the list: the table's heading line, when there is one. */
export const bodyHeadingLines = (narrow: boolean, rows: number) => (narrow || rows === 0 ? 0 : 1);

export interface BodyProps {
  /** Every row of the tree; the table's columns fit them all. */
  readonly rows: ReadonlyArray<Row>;
  /** The index of the first row shown. */
  readonly firstShown: number;
  /** The rows the list has room for. */
  readonly listHeight: number;
  /** The selected row's key, from `rowKey`. */
  readonly selected: string | null;
  readonly narrow: boolean;
  readonly columns: number;
  /** Epoch milliseconds, for the served Requests' ages. */
  readonly now: number;
  /** A notice in place of the rows, as while connecting. */
  readonly notice: string | null;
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
  listRef,
}: BodyProps) => {
  const isSelected = (key: string) => key === selected;
  const shownRows = rows.slice(firstShown, firstShown + listHeight);
  const row = (key: string, line: Line, role?: Role, bold?: boolean) =>
    h(TextLine, {
      key,
      line,
      width: columns,
      ellipsis: true,
      ...(role === undefined ? {} : { role }),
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

  const narrowRow = (thread: ThreadRow) => {
    const { thread: shown } = thread;
    const chosen = isSelected(rowKey(thread));
    const attention = shown.attentionCount === 0 ? "" : ` !${shown.attentionCount}`;
    const prefix = `${chosen ? "› " : "  "}${branchOf(thread)}`;
    const room = Math.max(1, columns - cells(prefix) - 2 - cells(attention));
    const name = clipLine([seg(shown.name)], room, { ellipsis: true })
      .map((part) => part.text)
      .join("");
    const settledOrArchived = shown.archivedAt !== null || hiddenAsSettled(shown);
    const mode = modeLabel(shown);
    return row(
      shown.id,
      [
        seg(prefix),
        seg(name, settledOrArchived ? "faint" : undefined),
        seg(" "),
        seg(STATE_GLYPHS[shown.turnState], STATE_ROLES[shown.turnState]),
        seg(attention, "warn", true),
        ...(settledOrArchived ? [seg(" "), seg(mode, modeRole(mode))] : []),
      ],
      chosen ? "selection" : undefined,
    );
  };

  const threadRows = rows.filter((each): each is ThreadRow => each.kind === "thread");
  const table = new Map(threadRows.map((each) => [each.thread.id, cellsOf(each, now)]));
  const allCells = [...table.values()];
  const widths = Object.fromEntries(
    COLUMNS.map((column) => [
      column,
      Math.max(cells(HEADINGS[column]), ...allCells.map((cell) => cells(cell[column]))),
    ]),
  ) as Record<(typeof COLUMNS)[number], number>;
  // The workspace column shows only when some row has an isolated workspace.
  const shownColumns = COLUMNS.filter(
    (column) => column !== "workspace" || allCells.some((cell) => cell.workspace !== ""),
  );
  const wideRow = (thread: ThreadRow) => {
    const cell = table.get(thread.thread.id)!;
    const chosen = isSelected(thread.thread.id);
    const pad = (column: (typeof COLUMNS)[number]) => padCells(cell[column], widths[column]);
    return row(
      thread.thread.id,
      [
        seg(chosen ? "› " : "  "),
        seg(pad("name"), hiddenAsSettled(thread.thread) ? "faint" : undefined),
        seg("  "),
        seg(pad("role"), "faint"),
        seg("  "),
        seg(pad("harness")),
        seg("  "),
        seg(pad("mode"), modeRole(cell.mode)),
        seg("  "),
        seg(pad("state"), STATE_ROLES[cell.state]),
        seg("  "),
        seg(pad("inbox")),
        seg("  "),
        ...(shownColumns.includes("workspace")
          ? [seg(pad("workspace"), cell.workspace.endsWith("(kept)") ? "warn" : "faint"), seg("  ")]
          : []),
        seg(pad("attention"), "warn", true),
        seg("  "),
        seg(cell.request, "faint"),
      ],
      chosen ? "selection" : undefined,
    );
  };
  const heading = shownColumns
    .map((column) => padCells(HEADINGS[column], widths[column]))
    .join("  ");

  return h(
    Box,
    { flexDirection: "column", flexGrow: 1, flexShrink: 1, flexBasis: 0 },
    ...(bodyHeadingLines(narrow, rows.length) === 0
      ? []
      : [row("heading", [seg(`  ${heading}  ${HEADINGS.request}`)], "faint")]),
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
      ...(notice === null ? [] : [row("notice", [seg(notice)], "faint")]),
      ...shownRows.map((shown) => {
        if (shown.kind === "project") return projectRow(shown);
        if (shown.kind === "settled") return settledRow(shown);
        return narrow ? narrowRow(shown) : wideRow(shown);
      }),
    ),
  );
};
