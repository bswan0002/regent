/**
 * `regent tui` (#54, #161): a live tree of the fleet, scoped to its own project or every one. One
 * tree per project, children under their parent. Each Thread gets a glyph-first row that reads at
 * any width: its state glyph, name, and badges, then its Request, role, harness, and age as width
 * allows (`rows.ts`). The footer fits the selected row's key hints and the open attention count
 * to the width, and `?` opens help in place of the body (`help.ts`). While attention items are
 * open the TUI reports Rex Program Status `blocked` (`programStatus.ts`).
 *
 * It is a pure client of the daemon socket: everything it shows comes from the `fleet` stream
 * (`feed`). When the stream ends, the last tree stays, dimmed, under a line that says why, while the
 * feed tries the Daemon again with backoff; `r` tries at once (#549). `n` and `N` select the next
 * and previous Thread that needs you, opening the folds it is behind (`nextNeedingYou`). Enter or a click attaches a Thread (`attach`), a click on a project collapses it, and
 * `v` opens peek through the Rex executor port (`peek`). Settled Threads fold away (#514): `s`
 * settles the selected Thread and moves on to the next one in play, and `u` unsettles it
 * (`settle`). Attaching, settling, and unsettling are the only changes it makes (spec #156,
 * reversing #44). The frame fills the screen (`screen.ts`), so a click's screen row is a frame
 * line.
 *
 * The app holds the state and lays out the sections, each in its own module: the header
 * (`header.ts`), the body (`body.ts`), the strip (`strip.ts`), the status line (`statusLine.ts`),
 * and the footer (`footer.ts`), with the selected row's detail (`detail.ts`) in the strip or in a pane
 * beside the list. The pane runs from the header's rule to the footer's, so in its layout the
 * lost-Daemon line and the status line keep to the list's column. Keys dispatch through the one binding table (`bindings.ts`), which
 * the footer and help read too; lines are measured in cells (`line.ts`), and colours come from
 * theme roles (`theme.ts`).
 *
 * Written with `createElement`, not JSX, because Node runs regent's `.ts` files by stripping
 * types (ADR-0009), and type stripping does not transform JSX.
 */
import { Box, type DOMElement, measureElement, useApp, useInput, useWindowSize } from "ink";
import { createElement as h, useEffect, useMemo, useRef, useState } from "react";
import type { FleetEvent } from "../fleet/fleetStream.ts";
import {
  applyFleetEvent,
  attachFailures,
  emptyFleet,
  fleetIn,
  type FleetState,
  type FleetThread,
  needsYou,
  nextNeedingYou,
  nextUnsettled,
  rowKey,
  type SettledRow,
  treeRows,
} from "./fleetModel.ts";
import {
  type BindingContext,
  dispatch,
  type FleetActions,
  helpEntries,
  hintsFor,
  keyOf,
  type Selected,
} from "./bindings.ts";
import { Body, Pane } from "./body.ts";
import { detailLayout, paneLines, stripLines } from "./detail.ts";
import { FOOTER_LINES, Footer, withAttention } from "./footer.ts";
import { HEADER_LINES, Header, talliesOf } from "./header.ts";
import { Help, helpScrollMax } from "./help.ts";
import { Rule } from "./line.ts";
import { useClicks } from "./mouse.ts";
import { useProgramStatus } from "./programStatus.ts";
import type { SettleStatus } from "./settle.ts";
import { DaemonLost, type Lost, lostLines, noticeLines } from "./states.ts";
import { afterKey, busy, err, ok, type Status, StatusLine, statusLines } from "./statusLine.ts";
import { Strip } from "./strip.ts";

/** What the app hears from the `fleet` stream. */
export interface FeedListener {
  readonly onEvent: (event: FleetEvent<FleetThread>) => void;
  /**
   * The stream ended, unless it was stopped, and the feed is trying the Daemon again: called
   * again as it counts down, and once more as it tries. The next event says it is back.
   */
  readonly onLost: (lost: Lost) => void;
}

/** A fleet followed. */
export interface Following {
  /** Stops following it. */
  readonly stop: () => void;
  /** Tries the Daemon again now, while the feed waits to. */
  readonly retry: () => void;
}

/** The `fleet` stream, as the app follows it. */
export interface FleetFeed {
  /** Follows the fleet, archived Threads included or not, until `stop`. */
  readonly follow: (archived: boolean, listener: FeedListener) => Following;
}

export interface AppProps {
  readonly feed: FleetFeed;
  /** Attaches the Thread, resolving with what the status line says: busy while it opens. */
  readonly attach: (thread: FleetThread) => Promise<Status>;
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
  /** The attach's reply on the status line, which its end replaces unless another status has. */
  readonly status: Status;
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
  const [status, setStatus] = useState<Status | null>(null);
  const [lost, setLost] = useState<Lost | null>(null);
  const following = useRef<Following | null>(null);
  const [clock, setClock] = useState(now);
  const [opening, setOpening] = useState<Opening | null>(null);
  const [help, setHelp] = useState(false);
  const [helpOffset, setHelpOffset] = useState(0);
  const project = everyProject ? null : home;

  useEffect(() => {
    setFleet(emptyFleet);
    setLost(null);
    // Until the stream is back, the last tree stays, dimmed.
    const followed = feed.follow(archived, {
      onEvent: (event) => {
        setLost(null);
        setFleet((state) => applyFleetEvent(state, event));
      },
      onLost: setLost,
    });
    following.current = followed;
    return () => {
      following.current = null;
      followed.stop();
    };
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
      // A failure shows over any other status: its reason may show nowhere else.
      setStatus(err(fleet.attention.find((item) => item.id === failed)!.summary));
      return;
    }
    const phase = attachPhaseOf(fleet.threads.find((thread) => thread.id === opening.threadId));
    if (phase === "in-progress") {
      if (!opening.caughtUp) setOpening({ ...opening, caughtUp: true });
      return;
    }
    if (phase === "headless" && !opening.caughtUp) return;
    setOpening(null);
    const next = phase === "running" ? ok(`Opened ${opening.name}.`) : null;
    setStatus((shown) => (shown === opening.status || shown === null ? next : shown));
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
  const shown = fleetIn(fleet, project);
  const context: BindingContext = {
    everyProject,
    needsYou: shown.threads.some(needsYou),
    lost: lost !== null,
  };
  // The rows the selection moves over: Threads and settled lines.
  const selectable = rows.filter(
    (row): row is Selected => row.kind === "thread" || row.kind === "settled",
  );
  const index = Math.max(
    0,
    selectable.findIndex((row) => rowKey(row) === selected),
  );
  const current = selectable[index];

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
  // The screen rows above the list.
  const listStart = HEADER_LINES + lostLines(lost);

  /**
   * Puts an action's outcome up in place of `asked`, its busy status, or of nothing once a key
   * cleared that, but never over another action's status, unless the outcome is a failure.
   */
  const follow = (asked: Status, next: Status) =>
    setStatus((shown) => (next.kind === "err" || shown === asked || shown === null ? next : shown));
  const settled = (result: SettleStatus) =>
    result.done ? ok(result.message) : err(result.message);

  const foldSettled = (row: SettledRow, collapse: boolean) =>
    setExpandedSettled((set) => toggled(set, row.key, !collapse));

  const open = (thread: FleetThread) => {
    setOpening(null);
    const asked = busy(`Opening ${thread.name}…`);
    setStatus(asked);
    const earlierFailures = new Set(attachFailures(fleet, thread.id));
    void attach(thread).then((replied) => {
      follow(asked, replied);
      if (replied.kind === "busy") {
        setOpening({
          threadId: thread.id,
          name: thread.name,
          status: replied,
          earlierFailures,
          caughtUp: false,
        });
      }
    });
  };

  const treeView = { collapsed, collapsedProjects, expandedSettled, project };

  const actions: FleetActions = {
    quit: () => exit(),
    move: (by) => {
      const next = selectable[Math.min(selectable.length - 1, Math.max(0, index + by))];
      if (next !== undefined) setSelected(rowKey(next));
    },
    toggleArchived: () => {
      setArchived((shown) => !shown);
      setStatus(null);
    },
    toggleScope: () => {
      if (home === null) {
        return setStatus(
          err(
            "regent tui is not in a project's directory, so it shows every project. Run regent tui --project <name> to show one.",
          ),
        );
      }
      setEveryProject((every) => !every);
      setStatus(null);
    },
    select: setSelected,
    foldThread: (row, collapse) => setCollapsed((set) => toggled(set, row.thread.id, collapse)),
    foldSettled,
    open,
    settle: (thread) => {
      // Planned before the settle, and followed only once it succeeds and only if the user has
      // not moved meanwhile, as t3code's `attemptSettle` (`Sidebar.tsx:1693-1733`) does (#514).
      const next = nextUnsettled(rows, thread.id);
      const from = selected;
      const asked = busy(`Settling ${thread.name}…`);
      setStatus(asked);
      void settle(thread).then((result) => {
        follow(asked, settled(result));
        if (result.done && next !== null && selectedNow.current === from) setSelected(next);
      });
    },
    unsettle: (thread) => {
      const asked = busy(`Unsettling ${thread.name}…`);
      setStatus(asked);
      void unsettle(thread).then((result) => follow(asked, settled(result)));
    },
    toggleHelp: () => {
      setHelp((shown) => !shown);
      setHelpOffset(0);
    },
    scrollHelp: (by) =>
      setHelpOffset((offset) =>
        Math.min(
          helpScrollMax(helpEntries("fleet"), columns, listHeight),
          Math.max(0, offset + by),
        ),
      ),
    nextNeedingYou: (by) => {
      const next = nextNeedingYou(
        fleet,
        treeView,
        current === undefined ? null : rowKey(current),
        by,
      );
      if (next === null) return;
      setCollapsed(next.view.collapsed);
      setCollapsedProjects(next.view.collapsedProjects);
      setExpandedSettled(next.view.expandedSettled);
      setSelected(next.key);
    },
    selectEnd: (end) => {
      const row = end === "last" ? selectable.at(-1) : selectable[0];
      if (row !== undefined) setSelected(rowKey(row));
    },
    reconnect: () => following.current?.retry(),
    peek: (thread) => {
      const asked = busy(`Opening peek on ${thread.name}…`);
      setStatus(asked);
      peek(thread).then(
        (message) => follow(asked, ok(message)),
        (error: unknown) =>
          follow(
            asked,
            err(`Peek failed: ${error instanceof Error ? error.message : String(error)}`),
          ),
      );
    },
  };

  const view = help ? "help" : "fleet";
  useInput((input, key) => {
    setStatus(afterKey);
    dispatch(view, keyOf(input, key), actions, current, context);
  });

  // Worked out from the screen's size, not measured, so showing the detail can't hide it again.
  const detailContext = { now: clock, attention: fleet.attention, threads: fleet.threads };
  const strip = current === undefined ? [] : stripLines(current, detailContext, columns);
  const middleRows = screenRows - HEADER_LINES - FOOTER_LINES;
  const layout =
    help || current === undefined
      ? ({ kind: "none" } as const)
      : detailLayout({
          columns,
          rowsAt: (width) => middleRows - lostLines(lost) - statusLines(status, width).length,
          stripLines: strip.length + 1,
        });
  const pane = layout.kind === "pane" ? layout : null;
  const listWidth = pane?.listWidth ?? columns;

  // After `useInput`, so Ink's stdin listener is in place before this one.
  useClicks(({ row: screenRow, column }) => {
    if (help || column > listWidth) return;
    const line = screenRow - 1 - listStart;
    if (line < 0 || line >= listHeight) return;
    const row = rows[firstShown + line];
    if (row === undefined) return;
    if (row.kind === "project") {
      return setCollapsedProjects((set) => toggled(set, row.project, !row.collapsed));
    }
    setSelected(rowKey(row));
    if (row.kind === "settled") return foldSettled(row, !row.collapsed);
    // Opening needs the Daemon, as Enter does.
    if (lost === null) open(row.thread);
  });

  const attentionCount = shown.attention.length;
  useProgramStatus(fleet.loaded ? attentionCount : undefined);
  const hints = hintsFor(view, current, context);

  const body = help
    ? h(Help, {
        entries: helpEntries("fleet"),
        columns,
        offset: helpOffset,
        height: listHeight,
        boxRef: list,
      })
    : h(Body, {
        rows,
        threads: fleet.threads,
        firstShown,
        listHeight,
        selected: current === undefined ? null : rowKey(current),
        columns: listWidth,
        now: clock,
        notice: noticeLines({ loaded: fleet.loaded, lost, rows: rows.length, project }),
        dimmed: lost !== null,
        listRef: list,
      });

  return h(
    Box,
    { flexDirection: "column", width: columns, height: screenRows },
    h(
      Box,
      { flexDirection: "column", flexShrink: 0 },
      h(Header, {
        project,
        archived,
        view: "fleet",
        inbox: attentionCount,
        tallies: talliesOf(shown.threads),
        columns,
        split: pane === null ? null : { at: listWidth, junction: "┬" },
      }),
      pane === null ? h(DaemonLost, { lost, columns }) : null,
    ),
    pane === null || current === undefined
      ? body
      : h(
          Box,
          { flexDirection: "row", flexGrow: 1, flexShrink: 1, flexBasis: 0, overflow: "hidden" },
          h(
            Box,
            { flexDirection: "column", width: listWidth, flexShrink: 0 },
            h(DaemonLost, { lost, columns: listWidth }),
            body,
            h(StatusLine, { status, columns: listWidth }),
          ),
          h(Pane, {
            lines: paneLines(current, detailContext, pane.paneWidth, middleRows),
            width: pane.paneWidth,
          }),
        ),
    layout.kind === "strip" ? h(Strip, { lines: strip, columns }) : null,
    h(
      Box,
      { flexDirection: "column", flexShrink: 0 },
      pane === null ? h(StatusLine, { status, columns }) : null,
      h(Rule, { width: columns, split: pane === null ? null : { at: listWidth, junction: "┴" } }),
      h(Footer, {
        // While the Daemon is lost, its attention count is as stale as the tree.
        hints: help || lost !== null ? hints : withAttention(hints, attentionCount),
        columns,
      }),
    ),
  );
};
