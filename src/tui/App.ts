/**
 * `regent tui` (#54, #161): a live tree of the fleet, scoped to its own project or every one. One
 * tree per project, children under their parent. A wide terminal gets a row per Thread with its
 * role, harness, mode, turn state, inbox and held counts, attention marker, and the Request it
 * serves; a narrow pane gets one compact line per Thread. The footer counts open attention items,
 * and while any are open the TUI reports Rex Program Status `blocked` (`programStatus.ts`).
 *
 * It is a pure client of the daemon socket: everything it shows comes from the `fleet` stream
 * (`feed`). Enter or a click attaches a Thread (`attach`), a click on a project collapses it, and
 * `v` opens peek through the Rex executor port (`peek`). Settled Threads fold away (#514): `s`
 * settles the selected Thread and moves on to the next one in play, and `u` unsettles it
 * (`settle`). Attaching, settling, and unsettling are the only changes it makes (spec #156,
 * reversing #44). The frame fills the screen (`screen.ts`), so a click's screen row is a frame
 * line.
 *
 * Written with `createElement`, not JSX, because Node runs regent's `.ts` files by stripping
 * types (ADR-0009), and type stripping does not transform JSX.
 */
import { Box, type DOMElement, measureElement, Text, useApp, useInput, useWindowSize } from "ink";
import { createElement as h, useEffect, useMemo, useRef, useState } from "react";
import { ageOf } from "../fleet/age.ts";
import type { TurnState } from "../headless/readModel.ts";
import { modeLabel, projectHeading, scopeHeading } from "../threads/vocabulary.ts";
import type { FleetEvent } from "../fleet/fleetStream.ts";
import type { AttachStatus } from "./attach.ts";
import {
  applyFleetEvent,
  attachFailures,
  emptyFleet,
  fleetIn,
  type FleetState,
  type FleetThread,
  nextUnsettled,
  type ProjectRow,
  rowKey,
  type SettledRow,
  type ThreadRow,
  treeRows,
} from "./fleetModel.ts";
import { useClicks } from "./mouse.ts";
import { useProgramStatus } from "./programStatus.ts";
import type { SettleStatus } from "./settle.ts";
import { hiddenAsSettled } from "../threads/operations.ts";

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
  /** Attaches the Thread, resolving with what the status line says. */
  readonly attach: (thread: FleetThread) => Promise<AttachStatus>;
  /** Opens peek on the Thread. Resolves with a status line, or rejects with why it did not. */
  readonly peek: (thread: FleetThread) => Promise<string>;
  /** Settles the Thread unless it is busy, resolving with what the status line says (`s`). */
  readonly settle: (thread: FleetThread) => Promise<SettleStatus>;
  /** Unsettles the Thread, resolving with what the status line says (`u`). */
  readonly unsettle: (thread: FleetThread) => Promise<SettleStatus>;
  /** The TUI's own project: `--project`, or the one whose directory holds its cwd. */
  readonly home: string | null;
  /** Start with every project shown (`--all`); outside any project, every one is. */
  readonly all: boolean;
  /** Epoch milliseconds, for the served Requests' ages. */
  readonly now: () => number;
  /** How often the ages refresh, in milliseconds; 0 never. */
  readonly refreshMs?: number;
  /** How long the fleet may lag an attach's reply, in milliseconds. */
  readonly openingGraceMs?: number;
}

const STATE_COLORS: Readonly<Record<TurnState, string>> = {
  working: "green",
  waiting: "cyan",
  "cut-off": "yellow",
  "blocked-on-approval": "red",
  idle: "gray",
};

const STATE_GLYPHS: Readonly<Record<TurnState, string>> = {
  working: "●",
  waiting: "◐",
  "cut-off": "◌",
  "blocked-on-approval": "■",
  idle: "○",
};

const colorOf = (state: TurnState) => ({ color: STATE_COLORS[state] });

const HINTS =
  "⏎ open  v peek  s settle  u unsettle  ↑↓ move  ←→ space fold  a archived  p scope  q quit";

/** Below about this many columns, each Thread gets one compact line instead of a table row. */
const NARROW_BELOW = 60;

/** A Thread's tree prefix: its depth, and whether it has a subtree, open or collapsed. */
const branchOf = (row: ThreadRow) =>
  `${"  ".repeat(row.depth)}${row.children === 0 ? "  " : row.collapsed ? "▸ " : "▾ "}`;

/** A settled line (#514): `▸ 3 settled` under a parent, `▸ settled (2)` for a project's roots. */
const settledLineOf = (row: SettledRow) =>
  `${"  ".repeat(row.depth)}${row.collapsed ? "▸ " : "▾ "}${row.parent === null ? `settled (${row.count})` : `${row.count} settled`}`;

/**
 * The first list row shown: the last one unless the selection has left the `height` rows shown
 * from it, and never so far down that rows go unused.
 */
const firstShownFor = (last: number, selected: number, height: number, count: number) => {
  const first = Math.min(last, Math.max(0, count - height));
  if (selected < first) return Math.max(0, selected);
  if (selected >= first + height) return selected - height + 1;
  return first;
};

const toggled = (set: ReadonlySet<string>, id: string, collapse: boolean) => {
  const next = new Set(set);
  if (collapse) next.add(id);
  else next.delete(id);
  return next;
};

/** An attach whose layout is still running, and may yet fail. */
interface Opening {
  readonly threadId: string;
  readonly name: string;
  /** The status line's message, which its end replaces unless another message has. */
  readonly message: string;
  /** The `attach-failed` items open when it was asked, which are not its outcome. */
  readonly earlierFailures: ReadonlySet<string>;
  /**
   * The fleet has caught up with the attach's reply: it showed the attach in progress, or
   * `openingGraceMs` passed. Until then a headless Thread may be the fleet lagging the reply.
   */
  readonly caughtUp: boolean;
}

/** An older Daemon that leaves `attach` out (#210) shows only the Thread's mode. */
const attachPhaseOf = (thread: FleetThread | undefined) => {
  if (thread === undefined || thread.archivedAt !== null) return "gone";
  if (thread.attach === undefined) return thread.mode === "attached" ? "in-progress" : "headless";
  if (thread.attach === null) return "headless";
  // `closing` is not the end: a layout's failure may yet follow it.
  return thread.attach.status === "running" ? "running" : "in-progress";
};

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
const modeStyle = (mode: string) =>
  mode === "archived" || mode === "settled"
    ? { dimColor: true }
    : mode.startsWith("archived")
      ? { color: "yellow" }
      : {};

/** An isolated workspace's branch, and its state unless it is ready; blank for a shared one. */
const workspaceOf = (thread: FleetThread) => {
  const { workspace } = thread;
  if (workspace.provider === "shared") return "";
  const name = workspace.branch ?? workspace.provider;
  return workspace.state === "ready" ? name : `${name} (${workspace.state})`;
};

export const App = ({
  feed,
  attach,
  peek,
  settle,
  unsettle,
  home,
  all,
  now,
  refreshMs = 5_000,
  openingGraceMs = 2_000,
}: AppProps) => {
  const { exit } = useApp();
  const { columns, rows: screenRows } = useWindowSize();
  const [fleet, setFleet] = useState<FleetState>(emptyFleet);
  const [archived, setArchived] = useState(false);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [collapsedProjects, setCollapsedProjects] = useState<ReadonlySet<string>>(new Set());
  const [expandedSettled, setExpandedSettled] = useState<ReadonlySet<string>>(new Set());
  const [everyProject, setEveryProject] = useState(all || home === null);
  const [selected, setSelected] = useState<string | null>(null);
  // The selection as the latest input left it, for a settle that resolves after the user moved.
  const selectedNow = useRef(selected);
  selectedNow.current = selected;
  const [status, setStatus] = useState<string>("");
  const [ended, setEnded] = useState<string | null>(null);
  const [clock, setClock] = useState(now);
  const [opening, setOpening] = useState<Opening | null>(null);
  const project = everyProject ? null : home;
  const narrow = columns < NARROW_BELOW;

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

  // A layout fails after the daemon's reply, so its failure arrives as an attention item.
  useEffect(() => {
    if (opening === null) return;
    const failed = attachFailures(fleet, opening.threadId).find(
      (id) => !opening.earlierFailures.has(id),
    );
    if (failed !== undefined) {
      setOpening(null);
      setStatus(fleet.attention.find((item) => item.id === failed)!.summary);
      return;
    }
    const phase = attachPhaseOf(fleet.threads.find((thread) => thread.id === opening.threadId));
    if (phase === "in-progress") {
      if (!opening.caughtUp) setOpening({ ...opening, caughtUp: true });
      return;
    }
    if (phase === "headless" && !opening.caughtUp) return;
    setOpening(null);
    const next = phase === "running" ? `Opened ${opening.name}.` : "";
    setStatus((shown) => (shown === opening.message ? next : shown));
  }, [fleet, opening]);

  useEffect(() => {
    if (opening === null || opening.caughtUp) return;
    // @effect-diagnostics-next-line globalTimers:off -- A React effect's timer, cleared on unmount; no Effect runtime runs here.
    const timer = setTimeout(
      () => setOpening((shown) => (shown === opening ? { ...opening, caughtUp: true } : shown)),
      openingGraceMs,
    );
    return () => clearTimeout(timer);
  }, [opening, openingGraceMs]);

  const rows = useMemo(
    () => treeRows(fleet, { collapsed, collapsedProjects, expandedSettled, project }),
    [fleet, collapsed, collapsedProjects, expandedSettled, project],
  );
  // The rows the selection moves over: Threads and settled lines.
  const selectable = rows.filter(
    (row): row is ThreadRow | SettledRow => row.kind === "thread" || row.kind === "settled",
  );
  const threadRows = rows.filter((row): row is ThreadRow => row.kind === "thread");
  const index = Math.max(
    0,
    selectable.findIndex((row) => rowKey(row) === selected),
  );
  const current = selectable[index];

  const toggle = (id: string, collapse: boolean) =>
    setCollapsed((set) => toggled(set, id, collapse));
  const toggleSettled = (row: SettledRow, collapse: boolean) =>
    setExpandedSettled((set) => toggled(set, row.key, !collapse));

  // Measured once laid out: the rows the header and footer leave the list.
  const list = useRef<DOMElement>(null);
  const [listHeight, setListHeight] = useState(screenRows);
  useEffect(() => {
    if (list.current === null) return;
    const { height } = measureElement(list.current);
    if (height !== listHeight) setListHeight(height);
  });
  const [lastFirstShown, setFirstShown] = useState(0);
  const selectedRow = current === undefined ? 0 : rows.indexOf(current);
  const firstShown = firstShownFor(lastFirstShown, selectedRow, listHeight, rows.length);
  if (firstShown !== lastFirstShown) setFirstShown(firstShown);
  // The lines above the list, one screen row each; `screen` counts them as it renders.
  let listStart = 0;

  const open = (thread: FleetThread) => {
    setOpening(null);
    setStatus(`Opening ${thread.name}…`);
    const earlierFailures = new Set(attachFailures(fleet, thread.id));
    void attach(thread).then((result) => {
      setStatus(result.message);
      if (result.opening) {
        setOpening({
          threadId: thread.id,
          name: thread.name,
          message: result.message,
          earlierFailures,
          caughtUp: false,
        });
      }
    });
  };

  useInput((input, key) => {
    if (input === "q" || key.escape || (key.ctrl && input === "c")) return exit();
    const move = (by: number) => {
      const next = selectable[Math.min(selectable.length - 1, Math.max(0, index + by))];
      if (next !== undefined) setSelected(rowKey(next));
    };
    if (key.upArrow || input === "k") return move(-1);
    if (key.downArrow || input === "j") return move(1);
    if (input === "a") {
      setArchived((shown) => !shown);
      return setStatus("");
    }
    if (input === "p") {
      if (home === null) {
        return setStatus(
          "regent tui is not in a project's directory, so it shows every project. Run regent tui --project <name> to show one.",
        );
      }
      setEveryProject((every) => !every);
      return setStatus("");
    }
    if (current === undefined) return;
    if (current.kind === "settled") {
      if (key.leftArrow || input === "h") {
        if (!current.collapsed) return toggleSettled(current, true);
        if (current.parent !== null) return setSelected(current.parent);
        return;
      }
      if (key.rightArrow || input === "l") return toggleSettled(current, false);
      if (input === " " || key.return) return toggleSettled(current, !current.collapsed);
      return;
    }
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
    if (key.return) return open(current.thread);
    if (input === "s") {
      const thread = current.thread;
      // Planned before the settle, and followed only once it succeeds and only if the user has
      // not moved meanwhile, as t3code's `attemptSettle` (`Sidebar.tsx:1693-1733`) does (#514).
      const next = nextUnsettled(rows, thread.id);
      const from = selected;
      setStatus(`Settling ${thread.name}…`);
      void settle(thread).then((result) => {
        setStatus(result.message);
        if (result.done && next !== null && selectedNow.current === from) setSelected(next);
      });
      return;
    }
    if (input === "u") {
      const thread = current.thread;
      setStatus(`Unsettling ${thread.name}…`);
      void unsettle(thread).then((result) => setStatus(result.message));
      return;
    }
    if (input === "v") {
      const thread = current.thread;
      setStatus(`Opening peek on ${thread.name}…`);
      peek(thread).then(
        (message) => setStatus(message),
        (error: unknown) =>
          setStatus(`Peek failed: ${error instanceof Error ? error.message : String(error)}`),
      );
    }
  });

  // After `useInput`, so Ink's stdin listener is in place before this one.
  useClicks(({ row: screenRow }) => {
    const line = screenRow - 1 - listStart;
    if (line < 0 || line >= listHeight) return;
    const row = rows[firstShown + line];
    if (row === undefined) return;
    if (row.kind === "project") {
      return setCollapsedProjects((set) => toggled(set, row.project, !row.collapsed));
    }
    setSelected(rowKey(row));
    if (row.kind === "settled") return toggleSettled(row, !row.collapsed);
    open(row.thread);
  });

  const attentionCount = fleetIn(fleet, project).attention.length;
  useProgramStatus(fleet.loaded ? attentionCount : undefined);
  const attentionLine = h(
    Text,
    attentionCount > 0 ? { color: "yellow", bold: true } : {},
    `Attention: ${attentionCount} open`,
  );
  const listNotices = [
    !fleet.loaded && ended === null ? h(Text, { dimColor: true }, "Connecting…") : null,
    fleet.loaded && rows.length === 0 ? h(Text, { dimColor: true }, "No Threads.") : null,
  ];
  const disconnected = ended === null ? null : h(Text, { color: "red" }, `Disconnected: ${ended}`);
  // Wrapped, not truncated: it may be the only place a failure's reason shows.
  const statusLine = status === "" ? null : h(Text, { dimColor: true }, status);
  const projectRow = (row: ProjectRow) =>
    h(
      Text,
      { key: `project:${row.project}`, bold: true, color: "blue", wrap: "truncate-end" },
      `${row.collapsed ? "▸" : "▾"} ${projectHeading(row.project)} (${row.threads})`,
    );
  const isCurrent = (key: string) => current !== undefined && rowKey(current) === key;
  const settledRow = (row: SettledRow) =>
    h(
      Text,
      { key: row.key, inverse: isCurrent(row.key), dimColor: true, wrap: "truncate-end" },
      `${isCurrent(row.key) ? "› " : "  "}${settledLineOf(row)}`,
    );
  const shownRows = rows.slice(firstShown, firstShown + listHeight);

  const screen = (
    above: ReadonlyArray<ReturnType<typeof h>>,
    listed: ReadonlyArray<ReturnType<typeof h>>,
    footer: ReadonlyArray<ReturnType<typeof h> | null>,
  ) => {
    listStart = above.length;
    return h(
      Box,
      { flexDirection: "column", width: columns, height: screenRows },
      h(Box, { flexDirection: "column", flexShrink: 0 }, ...above),
      h(
        Box,
        {
          ref: list,
          flexDirection: "column",
          flexGrow: 1,
          flexShrink: 1,
          flexBasis: 0,
          overflow: "hidden",
        },
        ...listNotices,
        ...listed,
      ),
      h(Box, { flexDirection: "column", flexShrink: 0 }, h(Text, {}, " "), disconnected, ...footer),
    );
  };

  if (narrow) {
    return screen(
      [
        h(
          Text,
          { bold: true, wrap: "truncate-end" },
          `Regent · ${project === null ? "all" : projectHeading(project)}${archived ? " +archived" : ""}`,
        ),
      ],
      shownRows.map((row) => {
        if (row.kind === "project") return projectRow(row);
        if (row.kind === "settled") return settledRow(row);
        const { thread } = row;
        const isSelected = isCurrent(thread.id);
        const attention = thread.attentionCount === 0 ? "" : ` !${thread.attentionCount}`;
        const glyph = STATE_GLYPHS[thread.turnState];
        const prefix = `${isSelected ? "› " : "  "}${branchOf(row)}`;
        const room = Math.max(1, columns - prefix.length - 2 - attention.length);
        const name = thread.name.length > room ? `${thread.name.slice(0, room - 1)}…` : thread.name;
        return h(
          Text,
          { key: thread.id, inverse: isSelected, wrap: "truncate-end" },
          prefix,
          h(Text, { dimColor: thread.archivedAt !== null || hiddenAsSettled(thread) }, name),
          " ",
          h(Text, colorOf(thread.turnState), glyph),
          h(Text, { color: "yellow", bold: true }, attention),
          ...(thread.archivedAt === null && !hiddenAsSettled(thread)
            ? []
            : [" ", h(Text, modeStyle(modeLabel(thread)), modeLabel(thread))]),
        );
      }),
      [attentionLine, statusLine],
    );
  }

  const cells = new Map(threadRows.map((row) => [row.thread.id, cellsOf(row, clock)]));
  const allCells = [...cells.values()];
  const widths = Object.fromEntries(
    COLUMNS.map((column) => [
      column,
      Math.max(HEADINGS[column].length, ...allCells.map((cell) => cell[column].length)),
    ]),
  ) as Record<(typeof COLUMNS)[number], number>;
  // The workspace column shows only when some row has an isolated workspace.
  const shown = COLUMNS.filter(
    (column) => column !== "workspace" || allCells.some((cell) => cell.workspace !== ""),
  );
  const line = (cell: Readonly<Record<keyof Cells, string>>) =>
    shown.map((column) => cell[column].padEnd(widths[column])).join("  ");

  const scope = project === null ? "all projects" : scopeHeading(project);
  return screen(
    [
      h(
        Text,
        { bold: true, wrap: "truncate-end" },
        `Regent fleet · ${scope}${archived ? " · archived shown" : ""}`,
      ),
      ...(rows.length === 0
        ? []
        : [
            h(
              Text,
              { dimColor: true, wrap: "truncate-end" },
              `  ${line(HEADINGS)}  ${HEADINGS.request}`,
            ),
          ]),
    ],
    shownRows.map((row) => {
      if (row.kind === "project") return projectRow(row);
      if (row.kind === "settled") return settledRow(row);
      const cell = cells.get(row.thread.id)!;
      const isSelected = isCurrent(row.thread.id);
      return h(
        Text,
        { key: row.thread.id, inverse: isSelected, wrap: "truncate-end" },
        isSelected ? "› " : "  ",
        h(Text, { dimColor: hiddenAsSettled(row.thread) }, cell.name.padEnd(widths.name)),
        "  ",
        h(Text, { dimColor: true }, cell.role.padEnd(widths.role)),
        "  ",
        cell.harness.padEnd(widths.harness),
        "  ",
        h(Text, modeStyle(cell.mode), cell.mode.padEnd(widths.mode)),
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
    [
      h(
        Text,
        { wrap: "truncate-end" },
        attentionLine,
        h(Text, { dimColor: true }, `  ·  ${HINTS}`),
      ),
      statusLine,
    ],
  );
};
