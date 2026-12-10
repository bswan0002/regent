/**
 * The TUI's states (spec `docs/research/tui-redesign.md`, States): what the body says while the TUI
 * connects or the scope has no Threads, and the line under the header once the Daemon is lost.
 * Each says what to do next.
 */
import { createElement as h, type ReactElement } from "react";
import { NO_PROJECT } from "../threads/vocabulary.ts";
import { cells, clipLine, type Line, seg, TextLine } from "./line.ts";

/** Why the fleet stream ended, and when the feed tries the Daemon again. */
export interface Lost {
  readonly reason: string;
  /** Whole seconds until the next try, or 0 while it tries. */
  readonly retryIn: number;
}

export interface NoticeModel {
  /** The first snapshot has arrived. */
  readonly loaded: boolean;
  /** Why the fleet stream ended, or null while it runs. */
  readonly lost: Lost | null;
  /** The rows the tree has. */
  readonly rows: number;
  /** The one project shown, or null for every project. */
  readonly project: string | null;
}

const INDENT = "   ";

/** `regent create` for the scope shown, which may not be the cwd's project (`regent tui --project`). */
const newCommand = (project: string | null) =>
  project === null || project === NO_PROJECT
    ? `regent create --name <name> "<task>"`
    : `regent create --project ${project} --name <name> "<task>"`;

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
 * The line under the header once the fleet stream has ended: why, and when the feed tries again.
 * One row, its reason folded onto it, so a click's screen row still maps to the tree's row. A long
 * reason is cut, not the countdown, which says what happens next.
 */
const lostLine = ({ reason, retryIn }: Lost, columns: number): Line => {
  const head: Line = [seg(" "), seg("✗", "err"), seg(" Lost the Daemon")];
  const tail = seg(retryIn > 0 ? `  · retrying in ${retryIn}s` : "  · reconnecting…", "muted");
  const room = columns - cells(head) - cells(": ") - cells([tail]);
  const why = reason.replace(/\s+/g, " ").trim();
  // A reason that fits shows whole. One cut to too few cells would say nothing, so none shows.
  if (cells(why) > room && room < MIN_REASON) return [...head, tail];
  return [...head, seg(": "), ...clipLine([seg(why)], room, { ellipsis: true }), tail];
};

/** The fewest cells a cut reason is shown in. */
const MIN_REASON = 12;

/** The screen rows the lost line takes under the header. */
export const lostLines = (lost: Lost | null): number => (lost === null ? 0 : 1);

export const DaemonLost = ({
  lost,
  columns,
}: {
  readonly lost: Lost | null;
  readonly columns: number;
}): ReactElement | null =>
  lost === null
    ? null
    : h(TextLine, { line: lostLine(lost, columns), width: columns, ellipsis: true });
