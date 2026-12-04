/**
 * The TUI's states (spec `docs/research/tui-redesign.md`, States): what the body says while the TUI
 * connects or the scope has no Threads, and the line under the header once the Daemon is lost.
 * Each says what to do next. Reconnecting is #549's.
 */
import { createElement as h, type ReactElement } from "react";
import { NO_PROJECT } from "../threads/vocabulary.ts";
import { type Line, seg, TextLine } from "./line.ts";

export interface NoticeModel {
  /** The first snapshot has arrived. */
  readonly loaded: boolean;
  /** Why the fleet stream ended, or null while it runs. */
  readonly lost: string | null;
  /** The rows the tree has. */
  readonly rows: number;
  /** The one project shown, or null for every project. */
  readonly project: string | null;
}

const INDENT = "   ";

/** `regent new` for the scope shown, which may not be the cwd's project (`regent tui --project`). */
const newCommand = (project: string | null) =>
  project === null || project === NO_PROJECT
    ? `regent new --name <name> "<task>"`
    : `regent new --project ${project} --name <name> "<task>"`;

/** Where Threads are missing from: the project, or no project. */
const missingFrom = (project: string | null) =>
  project === null
    ? "No Threads yet."
    : project === NO_PROJECT
      ? "No Threads outside a project yet."
      : `No Threads in ${project} yet.`;

/**
 * The body's lines in place of the tree, or none while it has a tree to show. A lost Daemon says so
 * under the header instead, so the body keeps the last tree or stays empty.
 */
export const noticeLines = ({ loaded, lost, rows, project }: NoticeModel): ReadonlyArray<Line> => {
  if (!loaded) return lost === null ? [[seg(`${INDENT}◌ Connecting to the Daemon…`, "muted")]] : [];
  if (rows > 0) return [];
  return [
    [seg(`${INDENT}${missingFrom(project)}`)],
    [seg(`${INDENT}Start one with `, "muted"), seg(newCommand(project))],
    // With one project shown, `p` shows every project; with every one shown, there is nowhere to go.
    ...(project === null
      ? []
      : [
          [
            seg(`${INDENT}or press `, "muted"),
            seg("p", "accent", true),
            seg(" to see every project.", "muted"),
          ],
        ]),
  ];
};

/**
 * The line under the header once the fleet stream has ended. One row, its reason folded onto it,
 * so a click's screen row still maps to the tree's row.
 */
const lostLine = (reason: string): Line => [
  seg(" "),
  seg("✗", "err"),
  seg(` Lost the Daemon: ${reason.replace(/\s+/g, " ").trim()}`),
];

/** The screen rows the lost line takes under the header. */
export const lostLines = (lost: string | null): number => (lost === null ? 0 : 1);

export const DaemonLost = ({
  reason,
  columns,
}: {
  readonly reason: string | null;
  readonly columns: number;
}): ReactElement | null =>
  reason === null ? null : h(TextLine, { line: lostLine(reason), width: columns, ellipsis: true });
