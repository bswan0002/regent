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
 * `v` opens peek through the Rex executor port (`peek`). `i` or Tab switches to the Inbox view (#547), which lists every open attention item in
 * scope with its Message, question, or call (`inbox.ts`), read through the Daemon's own queries
 * (`inboxSource.ts`); there `x` marks a Message read, `o` opens the item's Thread, `v` peeks at it,
 * and `a` shows the Messages already read. The Inbox answers what only the user can (#548): `y` and
 * `Y` allow an approval, `d` denies it, `r` answers a question, replies to a Message, or messages
 * the item's Thread, and `b` resets a spent Wake budget; `r` and `d` open the composer
 * (`composer.ts`), which takes keys as text until `⏎` sends or `Esc` cancels. Settled Threads fold
 * away (#514): `s` settles the selected Thread and moves on to the next one in play, and `u`
 * unsettles it (`settle`). Besides attaching, settling, and unsettling, it changes only what the
 * user answers in the Inbox, each on a key pressed on a selected item; it never stops or archives
 * a Thread, or sends a Message by itself (spec #156, reversing #44; spec #541's decision 6). The frame fills the screen (`screen.ts`), so a click's screen row is a frame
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
import {
  Box,
  type DOMElement,
  measureElement,
  useApp,
  useInput,
  usePaste,
  useWindowSize,
} from "ink";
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
  bindingFor,
  dispatch,
  type FleetActions,
  helpEntries,
  hintsFor,
  keyOf,
  type FleetSelected,
} from "./bindings.ts";
import { Body, InboxBody, Pane } from "./body.ts";
import { Composer, type Composing, composerRows, edited, sendable, withTyped } from "./composer.ts";
import { detailLayout, paneLines, stripLines } from "./detail.ts";
import { FOOTER_LINES, Footer } from "./footer.ts";
import { HEADER_LINES, Header, talliesOf } from "./header.ts";
import { Help, helpScrollMax } from "./help.ts";
import {
  emptyInboxLines,
  type InboxDetails,
  inboxLines,
  type InboxRow,
  inboxRows,
  itemPaneLines,
  itemStripLines,
  noDetails,
  oldestFor,
  summaryLine,
  summaryOf,
} from "./inbox.ts";
import type { InboxSource } from "./inboxSource.ts";
import { type Line, Rule, seg } from "./line.ts";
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
  /** The user's inbox, and what its items are about, over the Daemon socket. */
  readonly inbox: InboxSource;
  /** The user's home directory, under which the Inbox shows a path as `~`. */
  readonly homeDir?: string;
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
  inbox,
  homeDir,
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
  const [mode, setMode] = useState<"fleet" | "inbox">("fleet");
  const [showRead, setShowRead] = useState(false);
  const [details, setDetails] = useState<InboxDetails>(noDetails);
  const detailsNow = useRef(details);
  detailsNow.current = details;
  const [inboxSelected, setInboxSelected] = useState<string | null>(null);
  const [composing, setComposingState] = useState<Composing | null>(null);
  // The composer as the latest key left it: keys typed faster than a render each see the last.
  const composingNow = useRef(composing);
  const setComposing = (next: Composing | null) => {
    composingNow.current = next;
    setComposingState(next);
  };
  // Where the selected item was, for the one after it once it leaves the Inbox.
  const inboxAt = useRef(0);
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
  const shown = useMemo(() => fleetIn(fleet, project), [fleet, project]);
  const items = useMemo(
    () =>
      inboxRows({
        attention: shown.attention,
        threads: fleet.threads,
        details,
        showRead,
        project,
      }),
    [shown.attention, fleet.threads, details, showRead, project],
  );
  const context: BindingContext = {
    everyProject,
    needsYou: shown.threads.some(needsYou),
    lost: lost !== null,
    inbox: shown.attention.length,
    showRead,
  };

  // What the items are about, queried when the Inbox opens and when its items change. A query
  // that fails leaves the item's summary in its place.
  const itemIds = shown.attention.map((each) => each.id).join("\n");
  useEffect(() => {
    if (mode !== "inbox") return;
    let live = true;
    inbox.messages(showRead).then(
      (messages) => {
        if (live) setDetails((known) => ({ ...known, messages }));
      },
      () => {},
    );
    for (const row of items) {
      const { approvalId, questionId } = row;
      if (approvalId !== null && !detailsNow.current.approvals.has(approvalId)) {
        inbox.approval(approvalId).then(
          (approval) => {
            if (!live) return;
            setDetails((known) => ({
              ...known,
              approvals: new Map(known.approvals).set(approvalId, approval),
            }));
          },
          () => {},
        );
      }
      if (questionId !== null && !detailsNow.current.questions.has(questionId)) {
        inbox.question(questionId).then(
          (question) => {
            if (!live || question === null) return;
            setDetails((known) => ({
              ...known,
              questions: new Map(known.questions).set(questionId, question),
            }));
          },
          () => {},
        );
      }
    }
    return () => {
      live = false;
    };
    // The items' ids say when the list changed; `items` itself changes with every query's answer.
  }, [mode, itemIds, showRead, inbox]);
  // The rows the selection moves over: Threads and settled lines.
  const selectable = rows.filter(
    (row): row is FleetSelected => row.kind === "thread" || row.kind === "settled",
  );
  const index = Math.max(
    0,
    selectable.findIndex((row) => rowKey(row) === selected),
  );
  const current = selectable[index];

  const found = items.findIndex((row) => row.key === inboxSelected);
  const itemIndex = found === -1 ? Math.min(inboxAt.current, items.length - 1) : found;
  inboxAt.current = Math.max(0, itemIndex);
  const currentItem: InboxRow | undefined = items[itemIndex];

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
      if (mode === "inbox") {
        const next = items[Math.min(items.length - 1, Math.max(0, itemIndex + by))];
        if (next !== undefined) setInboxSelected(next.key);
        return;
      }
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
        Math.min(helpScrollMax(helpEntries(), columns, listHeight), Math.max(0, offset + by)),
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
      if (mode === "inbox") {
        const item = end === "last" ? items.at(-1) : items[0];
        if (item !== undefined) setInboxSelected(item.key);
        return;
      }
      const row = end === "last" ? selectable.at(-1) : selectable[0];
      if (row !== undefined) setSelected(rowKey(row));
    },
    reconnect: () => following.current?.retry(),
    showInbox: (thread) => {
      setMode("inbox");
      const oldest = thread === null ? null : oldestFor(items, thread.id);
      if (oldest !== null) setInboxSelected(oldest.key);
    },
    showFleet: () => setMode("fleet"),
    markRead: (row) => {
      const asked = busy(`Marking the Message from ${row.name} read…`);
      setStatus(asked);
      void inbox.markRead(row).then((result) => follow(asked, result));
    },
    toggleRead: () => setShowRead((shown) => !shown),
    answerApproval: (row, choice) => {
      const asked = busy(`Allowing ${row.name}'s call…`);
      setStatus(asked);
      void inbox.answerApproval(row, choice).then((result) => follow(asked, result));
    },
    compose: (row, purpose) => setComposing({ row, purpose, text: "" }),
    resetBudget: (row) => {
      const asked = busy(`Resetting ${row.name}'s Wake budget…`);
      setStatus(asked);
      void inbox.resetBudget(row).then((result) => follow(asked, result));
    },
    send: () => {
      const composing = composingNow.current;
      if (composing === null || !sendable(composing)) return;
      setComposing(null);
      const { row, purpose } = composing;
      const text = composing.text.trim();
      /** What the status line says while it goes, and the write. */
      const [doing, write]: [string, () => Promise<Status>] =
        purpose === "deny"
          ? [
              `Denying ${row.name}'s call…`,
              () =>
                inbox.answerApproval(row, {
                  decision: "deny",
                  ...(text === "" ? {} : { reason: text }),
                }),
            ]
          : purpose === "answer"
            ? [`Answering ${row.name}…`, () => inbox.answerQuestion(row, text)]
            : [
                `Sending your ${purpose === "reply" ? "reply" : "Message"} to ${row.name}…`,
                () => inbox.send(row, text),
              ];
      const asked = busy(doing);
      setStatus(asked);
      void write().then((result) => follow(asked, result));
    },
    cancelCompose: () => setComposing(null),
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

  const inInbox = mode === "inbox";
  // The composer takes every key its bindings don't as text, so it comes before help.
  const view = composing !== null ? "compose" : help ? "help" : mode;
  const chosen = inInbox ? currentItem : current;
  useInput((input, key) => {
    setStatus(afterKey);
    const open = composingNow.current;
    if (open !== null) {
      const name = keyOf(input, key);
      const binding =
        name === undefined ? undefined : bindingFor("compose", name, open.row, context);
      if (binding !== undefined) return binding.run(actions, open.row, name!);
      return setComposing({ ...open, text: edited(open.text, input, key) });
    }
    dispatch(view, keyOf(input, key), actions, chosen, context);
  });
  // A paste is text for the composer, and never a key: pasted `Y` must not allow a call.
  usePaste((pasted) => {
    const open = composingNow.current;
    if (open !== null) setComposing({ ...open, text: withTyped(open.text, pasted) });
  });

  // Worked out from the screen's size, not measured, so showing the detail can't hide it again.
  const detailContext = { now: clock, attention: fleet.attention, threads: fleet.threads };
  const itemContext = { now: clock, details, homeDir };
  const strip = inInbox
    ? currentItem === undefined
      ? []
      : itemStripLines(currentItem, itemContext, columns)
    : current === undefined
      ? []
      : stripLines(current, detailContext, columns);
  // The composer's rows come out of the list and the pane, above the footer's rule.
  const middleRows = screenRows - HEADER_LINES - FOOTER_LINES - composerRows(composing, columns);
  const layout =
    help || chosen === undefined
      ? ({ kind: "none" } as const)
      : detailLayout({
          columns,
          rowsAt: (width) => middleRows - lostLines(lost) - statusLines(status, width).length,
          stripLines: strip.length + 1,
          ...(inInbox ? { stripFrom: 0 } : {}),
        });
  const pane = layout.kind === "pane" ? layout : null;
  const listWidth = pane?.listWidth ?? columns;

  const listed = inInbox
    ? inboxLines(items, {
        width: listWidth,
        now: clock,
        selected: currentItem?.key ?? null,
        details,
        height: listHeight,
      })
    : [];
  const [lastItemShown, setItemShown] = useState(0);
  const itemLine = Math.max(
    0,
    listed.findIndex((line) => line.key !== null && line.key === currentItem?.key),
  );
  let itemFirstShown = firstShownFor(lastItemShown, itemLine, listHeight, listed.length);
  // A group's heading comes into sight with its first item.
  if (itemLine > 0 && itemFirstShown === itemLine && listHeight > 1) {
    if (listed[itemLine - 1]!.key === null) itemFirstShown = itemLine - 1;
  }
  if (itemFirstShown !== lastItemShown) setItemShown(itemFirstShown);

  // After `useInput`, so Ink's stdin listener is in place before this one.
  useClicks(({ row: screenRow, column }) => {
    // While the composer is open, the selection stays on the item it answers.
    if (help || composingNow.current !== null || column > listWidth) return;
    const line = screenRow - 1 - listStart;
    if (line < 0 || line >= listHeight) return;
    if (inInbox) {
      const key = listed[itemFirstShown + line]?.key;
      if (key !== null && key !== undefined) setInboxSelected(key);
      return;
    }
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
  const hints = hintsFor(view, chosen, context);
  // The selected item's own keys, which its pane lists after it, the composer open or not.
  const itemKeys: Line = (inInbox ? hintsFor("inbox", chosen, context) : [])
    .filter((hint) => hint.forItem === true)
    .flatMap((hint, at) => [
      ...(at === 0 ? [] : [seg("  ")]),
      seg(hint.key, "accent", true),
      seg(` ${hint.itemLabel ?? hint.label}`, "muted"),
    ]);
  const paneSplit = pane === null ? null : { at: listWidth, junction: "┴" as const };

  const body = help
    ? h(Help, {
        entries: helpEntries(),
        columns,
        offset: helpOffset,
        height: listHeight,
        boxRef: list,
      })
    : inInbox
      ? h(InboxBody, {
          lines: listed,
          firstShown: itemFirstShown,
          listHeight,
          selected: currentItem?.key ?? null,
          columns: listWidth,
          notice: !fleet.loaded
            ? noticeLines({ loaded: false, lost, rows: 0, project })
            : items.length === 0
              ? emptyInboxLines(showRead)
              : [],
          dimmed: lost !== null,
          listRef: list,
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
        view: mode,
        inbox: attentionCount,
        tallies: talliesOf(shown.threads),
        summary: summaryLine(summaryOf(items)),
        columns,
        split: pane === null ? null : { at: listWidth, junction: "┬" },
      }),
      pane === null ? h(DaemonLost, { lost, columns }) : null,
    ),
    pane === null || chosen === undefined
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
            lines:
              chosen.kind === "item"
                ? itemPaneLines(chosen, itemContext, itemKeys, pane.paneWidth, middleRows)
                : paneLines(chosen, detailContext, pane.paneWidth, middleRows),
            width: pane.paneWidth,
          }),
        ),
    layout.kind === "strip" ? h(Strip, { lines: strip, columns }) : null,
    h(
      Box,
      { flexDirection: "column", flexShrink: 0 },
      pane === null ? h(StatusLine, { status, columns }) : null,
      composing === null ? null : h(Composer, { composing, columns, split: paneSplit }),
      h(Rule, { width: columns, split: composing === null ? paneSplit : null }),
      h(Footer, { hints, columns }),
    ),
  );
};
