/**
 * `regent tui` (#54): a live, read-only tree of the fleet. One tree per Project, Children under
 * their Parent, a row per Thread with its Role, Harness, Mode, turn state, Inbox and held counts,
 * Attention marker, and the Request it serves, and a footer with the open Attention count.
 *
 * It is a pure client of the Daemon socket: everything it shows comes from the `fleet` stream
 * (`feed`), and Enter opens Peek through the Rex executor port (`peek`). It changes nothing.
 *
 * Written with `createElement`, not JSX, because Node runs regent's `.ts` files by stripping
 * types (ADR-0009), and type stripping does not transform JSX.
 */
import { Box, Text, useApp, useInput } from "ink";
import { createElement as h, useEffect, useMemo, useState } from "react";
import { ageOf } from "../fleet/age.ts";
import type { TurnState } from "../headless/readModel.ts";
import type { FleetEvent } from "../fleet/fleetStream.ts";
import {
  applyFleetEvent,
  emptyFleet,
  type FleetState,
  type FleetThread,
  projectsOf,
  type Row,
  treeRows,
} from "./fleetModel.ts";

/** The `fleet` stream, as the app follows it. */
export interface FleetFeed {
  /**
   * Follows the fleet, archived Threads included or not, until the returned function is called.
   * `onEnd` gets why the stream ended, unless it was stopped.
   */
  readonly follow: (
    archived: boolean,
    onEvent: (event: FleetEvent<FleetThread>) => void,
    onEnd: (reason: string) => void,
  ) => () => void;
}

export interface AppProps {
  readonly feed: FleetFeed;
  /** Opens Peek on the Thread beside the TUI. Resolves with a status line, or rejects. */
  readonly peek: (thread: FleetThread) => Promise<string>;
  /** Epoch milliseconds, for the served Requests' ages. */
  readonly now: () => number;
  /** How often the ages refresh, in milliseconds; 0 never. */
  readonly refreshMs?: number;
}

const STATE_COLORS: Readonly<Record<TurnState, string>> = {
  working: "green",
  waiting: "cyan",
  "cut-off": "yellow",
  "blocked-on-approval": "red",
  idle: "gray",
};

const colorOf = (state: TurnState) => ({ color: STATE_COLORS[state] });

const HINTS = "↑↓ move  ←→ collapse  space toggle  p project  a archived  ⏎ peek  q quit";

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

const cellsOf = (row: Extract<Row, { kind: "thread" }>, now: number): Cells => {
  const { thread } = row;
  const branch = row.children === 0 ? "  " : row.collapsed ? "▸ " : "▾ ";
  const served = thread.servedRequest;
  return {
    name: `${"  ".repeat(row.depth)}${branch}${thread.name}${row.collapsed ? ` (+${row.children})` : ""}`,
    role: thread.role ?? "",
    harness: thread.harness,
    mode: thread.archivedAt === null ? thread.mode : "archived",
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
          `${served.firstLine} · ${ageOf(served.openedAt, now)} from ${served.requester === "ben" ? "you" : served.requester}`,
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

/** An isolated Workspace's branch, and its state unless it is ready; blank for a shared one. */
const workspaceOf = (thread: FleetThread) => {
  const { workspace } = thread;
  if (workspace.provider === "shared") return "";
  const name = workspace.branch ?? workspace.provider;
  return workspace.state === "ready" ? name : `${name} (${workspace.state})`;
};

export const App = ({ feed, peek, now, refreshMs = 5_000 }: AppProps) => {
  const { exit } = useApp();
  const [fleet, setFleet] = useState<FleetState>(emptyFleet);
  const [archived, setArchived] = useState(false);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [project, setProject] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [status, setStatus] = useState<string>("");
  const [ended, setEnded] = useState<string | null>(null);
  const [clock, setClock] = useState(now);

  useEffect(() => {
    setFleet(emptyFleet);
    setEnded(null);
    return feed.follow(
      archived,
      (event) => setFleet((state) => applyFleetEvent(state, event)),
      (reason) => setEnded(reason),
    );
  }, [feed, archived]);

  useEffect(() => {
    if (refreshMs <= 0) return;
    // @effect-diagnostics-next-line globalTimers:off -- A React effect's timer, cleared on unmount; no Effect runtime runs here.
    const timer = setInterval(() => setClock(now()), refreshMs);
    return () => clearInterval(timer);
  }, [now, refreshMs]);

  const rows = useMemo(() => treeRows(fleet, { collapsed, project }), [fleet, collapsed, project]);
  const threadRows = rows.filter(
    (row): row is Extract<Row, { kind: "thread" }> => row.kind === "thread",
  );
  const index = Math.max(
    0,
    threadRows.findIndex((row) => row.thread.id === selected),
  );
  const current = threadRows[index];

  const toggle = (id: string, collapse: boolean) =>
    setCollapsed((set) => {
      const next = new Set(set);
      if (collapse) next.add(id);
      else next.delete(id);
      return next;
    });

  useInput((input, key) => {
    if (input === "q" || key.escape || (key.ctrl && input === "c")) return exit();
    const move = (by: number) => {
      const next = threadRows[Math.min(threadRows.length - 1, Math.max(0, index + by))];
      if (next !== undefined) setSelected(next.thread.id);
    };
    if (key.upArrow || input === "k") return move(-1);
    if (key.downArrow || input === "j") return move(1);
    if (input === "a") {
      setArchived((shown) => !shown);
      return setStatus("");
    }
    if (input === "p") {
      const projects = projectsOf(fleet);
      const at = project === null ? -1 : projects.indexOf(project);
      return setProject(at + 1 < projects.length ? projects[at + 1]! : null);
    }
    if (current === undefined) return;
    if (key.leftArrow || input === "h") {
      if (current.children > 0 && !current.collapsed) return toggle(current.thread.id, true);
      if (current.thread.parent !== null) return setSelected(current.thread.parent);
      return;
    }
    if (key.rightArrow || input === "l") {
      if (current.collapsed) toggle(current.thread.id, false);
      return;
    }
    if (input === " ") {
      if (current.children > 0) toggle(current.thread.id, !current.collapsed);
      return;
    }
    if (key.return) {
      const thread = current.thread;
      setStatus(`Opening Peek on ${thread.name}…`);
      peek(thread).then(
        (message) => setStatus(message),
        (error: unknown) =>
          setStatus(`Peek failed: ${error instanceof Error ? error.message : String(error)}`),
      );
    }
  });

  const cells = threadRows.map((row) => cellsOf(row, clock));
  const widths = Object.fromEntries(
    COLUMNS.map((column) => [
      column,
      Math.max(HEADINGS[column].length, ...cells.map((cell) => cell[column].length)),
    ]),
  ) as Record<(typeof COLUMNS)[number], number>;
  // The Workspace column shows only when some row has an isolated Workspace.
  const shown = COLUMNS.filter(
    (column) => column !== "workspace" || cells.some((cell) => cell.workspace !== ""),
  );
  const line = (cell: Readonly<Record<keyof Cells, string>>) =>
    shown.map((column) => cell[column].padEnd(widths[column])).join("  ");

  const scope = project === null ? "all Projects" : `Project ${project}`;
  const attentionCount = fleet.attention.length;
  let threadIndex = -1;
  return h(
    Box,
    { flexDirection: "column" },
    h(Text, { bold: true }, `regent fleet · ${scope}${archived ? " · archived shown" : ""}`),
    ended === null ? null : h(Text, { color: "red" }, `Disconnected: ${ended}`),
    !fleet.loaded && ended === null ? h(Text, { dimColor: true }, "Connecting…") : null,
    fleet.loaded && rows.length === 0 ? h(Text, { dimColor: true }, "No Threads.") : null,
    rows.length === 0
      ? null
      : h(
          Text,
          { dimColor: true, wrap: "truncate-end" },
          `  ${line(HEADINGS)}  ${HEADINGS.request}`,
        ),
    ...rows.map((row) => {
      if (row.kind === "project") {
        return h(
          Text,
          { key: `project:${row.project}`, bold: true, color: "blue" },
          `${row.project} (${row.threads})`,
        );
      }
      threadIndex++;
      const cell = cells[threadIndex]!;
      const isSelected = threadIndex === index;
      return h(
        Text,
        { key: row.thread.id, inverse: isSelected, wrap: "truncate-end" },
        isSelected ? "› " : "  ",
        h(Text, {}, cell.name.padEnd(widths.name)),
        "  ",
        h(Text, { dimColor: true }, cell.role.padEnd(widths.role)),
        "  ",
        cell.harness.padEnd(widths.harness),
        "  ",
        h(Text, { dimColor: cell.mode === "archived" }, cell.mode.padEnd(widths.mode)),
        "  ",
        h(Text, colorOf(cell.state), cell.state.padEnd(widths.state)),
        "  ",
        cell.inbox.padEnd(widths.inbox),
        "  ",
        ...(shown.includes("workspace")
          ? [
              h(
                Text,
                cell.workspace.endsWith("(kept)") ? { color: "yellow" } : { dimColor: true },
                cell.workspace.padEnd(widths.workspace),
              ),
              "  ",
            ]
          : []),
        h(Text, { color: "yellow", bold: true }, cell.attention.padEnd(widths.attention)),
        "  ",
        h(Text, { dimColor: true }, cell.request),
      );
    }),
    h(Text, {}, " "),
    h(
      Text,
      { wrap: "truncate-end" },
      h(
        Text,
        attentionCount > 0 ? { color: "yellow", bold: true } : {},
        `Attention: ${attentionCount} open`,
      ),
      h(Text, { dimColor: true }, `  ·  ${HINTS}`),
    ),
    status === "" ? null : h(Text, { dimColor: true }, status),
  );
};
