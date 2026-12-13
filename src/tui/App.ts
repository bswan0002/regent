/**
 * Fleet and Inbox stay mounted while Chat owns the screen. All three use the Daemon socket.
 * The selection, scroll positions and unsent drafts belong here, so Escape and reopening a
 * Thread don't reset them. Chat follows only the visited Thread and never attaches it.
 * A click's screen row is a frame line (`screen.ts`), with the context menu drawn over it.
 *
 * The app holds the state and lays out the sections, each in its own module (header, body, strip,
 * detail, status line, composer, footer). Keys dispatch through the one binding table
 * (`bindings.ts`), which the footer and help read too.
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
  useStdout,
  useWindowSize,
} from "ink";
import { createElement as h, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Chat, type ChatControls } from "./Chat.ts";
import { useReceipts } from "./chatHistory.ts";
import { makeDrafts } from "./chatDrafts.ts";
import type { ChatSource } from "./chatSource.ts";
import { chatField, chatFits, firstTarget, type Visit } from "./chatTarget.ts";
import { pasteDraft } from "./chatEditor.ts";
import { useInputState } from "./inputState.ts";
import type { FleetEvent } from "../fleet/fleetStream.ts";
import { isLive, projectWhere, scopeFleet } from "../fleet/scope.ts";
import {
  applyFleetEvent,
  attachFailures,
  emptyFleet,
  type FleetState,
  type FleetThread,
  needsYou,
  nextNeedingYou,
  isNew,
  nextUnsettled,
  withNewItems,
  type Row,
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
import { Body, hoverKeyOf, ListBody, Pane } from "./body.ts";
import { Composer, type Composing, composerRows, edited, sendable, withTyped } from "./composer.ts";
import { detailLayout, paneLines, stripLines } from "./detail.ts";
import { FOOTER_LINES, Footer } from "./footer.ts";
import { HEADER_LINES, Header, type HeaderView, headerLine, tabAt, talliesOf } from "./header.ts";
import { type Hover, type HoverTarget, hoverStep, shownHover } from "./hover.ts";
import { Help, helpScrollMax } from "./help.ts";
import {
  approvalOf,
  emptyInboxLines,
  type InboxDetails,
  inboxLines,
  type InboxRow,
  inboxRows,
  itemPane,
  itemStrip,
  noDetails,
  oldestFor,
  summaryLine,
  summaryOf,
} from "./inbox.ts";
import type { InboxSource } from "./inboxSource.ts";
import { type Line, Rule, seg } from "./line.ts";
import {
  type Menu,
  type MenuAction,
  menuBoxes,
  menuClick,
  menuHit,
  type MenuHit,
  menuItems,
  menuKey,
  MenuView,
} from "./menu.ts";
import { currentViewport, type MouseHandlers, useMouse } from "./mouse.ts";
import { useProgramStatus } from "./programStatus.ts";
import type { GlyphStyle } from "./pullRequestBadge.ts";
import type { SettleStatus } from "./settle.ts";
import type { PendingWait } from "../waits/operations.ts";
import { DaemonLost, type Lost, lostLines, noticeLines } from "./states.ts";
import {
  afterKey,
  ask,
  busy,
  err,
  ok,
  type Status,
  StatusLine,
  statusLines,
} from "./statusLine.ts";
import { Strip } from "./strip.ts";
import { firstShownFor, placeScroll, scrollThumb, scrollTree, topOfTree } from "./treeScroll.ts";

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

/** Whose pull requests to refresh: a Thread's workspace, or every one in a project or, null, all. */
export type PullRequestScope =
  | { readonly kind: "thread"; readonly thread: FleetThread }
  | { readonly kind: "project"; readonly project: string | null };

/** The rows a notch of the wheel scrolls, as in Chat. */
const WHEEL_ROWS = 3;

// Some terminals send a held Escape as ordinary presses. Let one key return
// from Chat without its repeats immediately quitting Fleet and losing drafts.
const ESCAPE_GUARD_MS = 1_000;

export interface AppProps {
  /** The interactive CLI supplies Chat. An embedded Fleet can still provide only Attach. */
  readonly chat?: ChatSource;
  readonly feed: FleetFeed;
  /**
   * Attaches the Thread, through the named layout when given one (#782), resolving with what the
   * status line says: busy while it opens.
   */
  readonly attach: (thread: FleetThread, layout?: string) => Promise<Status>;
  /** Archives the Thread and every Thread below it, resolving with what the status line says. */
  readonly archive: (thread: FleetThread) => Promise<Status>;
  /** The named layouts the menu's **Open in ▸** lists, read from config at each menu (#782). */
  readonly layouts: () => ReadonlyArray<string>;
  /** Opens peek on the Thread. Resolves with a status line, or rejects with why it did not. */
  readonly peek: (thread: FleetThread) => Promise<string>;
  /** Settles the Thread unless it is busy, resolving with what the status line says (`s`). */
  readonly settle: (thread: FleetThread) => Promise<SettleStatus>;
  /** Unsettles the Thread, resolving with what the status line says (`u`). */
  readonly unsettle: (thread: FleetThread) => Promise<SettleStatus>;
  /**
   * Refreshes pull requests now, resolving with what the status line says (#798): the workspace of
   * a Thread, from its menu, or with `R` every workspace in a project, or with null in every one.
   */
  readonly refreshPullRequests: (scope: PullRequestScope) => Promise<Status>;
  /** Cancels one of the Thread's waits, resolving with what the status line says (`c`, #718). */
  readonly cancelWait: (thread: FleetThread, wait: PendingWait) => Promise<Status>;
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
  /** How a pull request's state is drawn (#792): a Nerd Font glyph, or with `--ascii` a letter. */
  readonly glyphs?: GlyphStyle;
  /** How often the ages refresh, in milliseconds; 0 never. */
  readonly refreshMs?: number;
  /** How long the fleet may lag an attach's reply, in milliseconds. */
  readonly openingGraceMs?: number;
  /** How long an Inbox item's details stay chosen and in view before it counts as seen. */
  readonly seenAfterMs?: number;
}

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
  if (!isLive(thread)) return "gone";
  if (thread.attach === undefined) return thread.mode === "attached" ? "in-progress" : "headless";
  if (thread.attach === null) return "headless";
  // `closing` is not the end: a layout's failure may yet follow it.
  return thread.attach.status === "running" ? "running" : "in-progress";
};

export const App = ({
  chat,
  feed,
  attach,
  archive,
  layouts,
  peek,
  settle,
  unsettle,
  cancelWait,
  refreshPullRequests,
  inbox,
  homeDir,
  home,
  all,
  now,
  glyphs = "nerd",
  refreshMs = 5_000,
  openingGraceMs = 2_000,
  seenAfterMs = 500,
}: AppProps) => {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const { columns, rows: screenRows } = useWindowSize();
  const [fleet, setFleet] = useState<FleetState>(emptyFleet);
  const [archived, setArchived] = useState(false);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [collapsedProjects, setCollapsedProjects] = useState<ReadonlySet<string>>(new Set());
  const [expandedSettled, setExpandedSettled] = useState<ReadonlySet<string>>(new Set());
  const [everyProject, setEveryProject] = useState(all || home === null);
  const [selected, setSelected, selectedNow] = useInputState<string | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const [visit, setVisit, visitNow] = useInputState<Visit | null>(null);
  const controls = useRef<ChatControls | null>(null);
  const guardEscapeUntil = useRef(0);
  const [openHint, setOpenHint] = useState(() => chat && (chat.settings()?.open ?? "chat"));
  const chatError = useCallback((message: string) => setStatus(err(message)), []);
  const [drafts] = useState(() => makeDrafts(chatError));
  const [lost, setLost] = useState<Lost | null>(null);
  const following = useRef<Following | null>(null);
  const [clock, setClock] = useState(now);
  const [opening, setOpening] = useState<Opening | null>(null);
  const [help, setHelp, helpNow] = useInputState(false);
  const [menu, setMenuState] = useState<Menu | null>(null);
  // The menu as the latest key left it: keys typed faster than a render each see the last.
  const menuNow = useRef(menu);
  const setMenu = (next: Menu | null) => {
    menuNow.current = next;
    setMenuState(next);
  };
  // The Thread the status line asks about archiving, until the next key answers.
  const [archiving, setArchivingState] = useState<FleetThread | null>(null);
  const archivingNow = useRef(archiving);
  const setArchiving = (next: FleetThread | null) => {
    archivingNow.current = next;
    setArchivingState(next);
  };
  // The clickable element under the pointer (#788). Set only when it changes, so motion within
  // one target draws nothing.
  const [hover, setHoverState] = useState<Hover | null>(null);
  const hoverNow = useRef(hover);
  const setHover = (next: Hover | null) => {
    if (next === hoverNow.current) return;
    hoverNow.current = next;
    setHoverState(next);
  };
  const [helpOffset, setHelpOffset] = useState(0);
  const [mode, setMode, modeNow] = useInputState<"fleet" | "inbox">("fleet");
  const [showRead, setShowRead] = useState(false);
  const [details, setDetails] = useState<InboxDetails>(noDetails);
  const detailsNow = useRef(details);
  detailsNow.current = details;
  const [inboxSelected, setInboxSelected, inboxNow] = useInputState<string | null>(null);
  // The row Chat left the selection on, when the item it was opened from is gone.
  const [landedOn, setLandedOn] = useState<string | null>(null);
  const chooseItem = (key: string) => {
    setLandedOn(null);
    setInboxSelected(key);
  };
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
  // The TUI folds settled Threads rather than leaving them out (#514).
  const shown = useMemo(
    () => scopeFleet(fleet, { where: projectWhere(project), settled: true }),
    [fleet, project],
  );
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

  // What the items are about, queried when the Inbox opens, when its items change, and when the
  // Daemon is back. A query that fails leaves the item's summary in its place.
  const itemIds = shown.attention.map((each) => each.id).join("\n");
  const connected = lost === null;
  // Keep following the Fleet while Chat owns the screen. Its own subscription
  // covers the open Thread. Don't fetch the entire Inbox on unrelated changes.
  const visibleInbox = mode === "inbox" && !visit;
  const ids = visibleInbox ? itemIds : null;
  const originId = visit?.origin?.messageId;
  const missingOrigin =
    originId && !details.messages.some((m) => m.id === originId) ? originId : null;
  useEffect(() => {
    if ((!visibleInbox && !missingOrigin) || !connected) return;
    let live = true;
    // An unread Inbox item can open before the first lookup finishes. Read
    // it once. Read items already have the details that put them on the list.
    inbox.messages(visibleInbox && showRead).then(
      (messages) => {
        if (live) setDetails((known) => ({ ...known, messages }));
      },
      () => {},
    );
    if (!visibleInbox)
      return () => {
        live = false;
      };
    for (const row of items) {
      const { approvalId, questionId } = row;
      if (approvalId !== null && !approvalOf(row, detailsNow.current.approvals)) {
        inbox
          .approval(approvalId)
          .catch(() => null)
          .then((approval) => {
            if (!live) return;
            setDetails((known) => ({
              ...known,
              approvals: new Map(known.approvals).set(approvalId, approval),
            }));
          });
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
  }, [visibleInbox, ids, missingOrigin, showRead, inbox, connected]);
  // The rows the selection moves over: Threads and settled lines.
  const selectable = rows.filter(
    (row): row is FleetSelected => row.kind === "thread" || row.kind === "settled",
  );
  const fleetIndex = (key: string | null) =>
    Math.max(
      0,
      selectable.findIndex((row) => rowKey(row) === key),
    );
  const current = selectable[fleetIndex(selected)];
  const treeKeys = useMemo(() => rows.map(hoverKeyOf), [rows]);
  const inboxIndex = (key: string | null) => {
    const found = items.findIndex((row) => row.key === key);
    return found === -1 ? Math.min(inboxAt.current, items.length - 1) : found;
  };
  const itemIndex = inboxIndex(inboxSelected);
  const itemNow = () =>
    modeNow.current === "inbox" ? (items[inboxIndex(inboxNow.current)] ?? null) : null;
  if (!visit) inboxAt.current = Math.max(0, itemIndex);
  const currentItem: InboxRow | undefined = items[itemIndex];

  // Measured once laid out: the rows the header and footer leave the list, on which screen.
  const screen = help ? "help" : mode;
  const list = useRef<DOMElement>(null);
  const [measured, setMeasured] = useState<{ screen: string; height: number }>({
    screen,
    height: screenRows,
  });
  const listHeight = measured.height;
  useEffect(() => {
    if (list.current === null) return;
    const { height } = measureElement(list.current);
    if (height !== measured.height || screen !== measured.screen) setMeasured({ screen, height });
  });
  const [scroll, setScroll, scrollNow] = useInputState(topOfTree);
  /** The tree to scroll, with the row a selection is on: null when the row chosen has left it. */
  const treeAt = (key: string | null) => {
    const row = selectable[fleetIndex(key)];
    const chosen = row !== undefined && (key === null || rowKey(row) === key);
    return { keys: treeKeys, height: listHeight, selected: chosen ? rows.indexOf(row) : null };
  };
  const placed = placeScroll(scroll, treeAt(selected));
  const firstShown = rows.length === 0 ? 0 : placed.first;
  // Kept only as the Fleet's own screen lays it out: the others leave the list another height.
  if (!visit && measured.screen === "fleet" && screen === "fleet" && placed !== scroll)
    setScroll(placed);
  /** Selects a row and brings it into sight, where it stays until the tree is scrolled. */
  const choose = (key: string) => {
    setSelected(key);
    if (!scrollNow.current.follows) setScroll({ ...scrollNow.current, follows: true });
  };
  const scrollBy = (by: number) => {
    const was = scrollNow.current;
    const next = scrollTree(was, treeAt(selectedNow.current), by);
    if (next !== was) setScroll(next);
  };
  /** Whether the selection, as the latest input left it, is scrolled out of sight. */
  const outOfSight = () => {
    const { first, follows } = scrollNow.current;
    const key = selectedNow.current;
    const row = selectable[fleetIndex(key)];
    if (row === undefined) return false;
    if (listHeight < 1) return true;
    // A row just chosen is in sight from the next frame.
    if (follows && treeAt(key).selected !== null) return false;
    const line = rows.indexOf(row) - first;
    return line < 0 || line >= listHeight;
  };
  // The screen rows above the list.
  const listStart = HEADER_LINES + lostLines(lost);

  /**
   * Puts an action's outcome up in place of `asked`, its busy status, or of nothing once a key
   * cleared that, but never over another action's status, unless the outcome is a failure.
   */
  const follow = (asked: Status, next: Status) =>
    setStatus((shown) => (next.kind === "err" || shown === asked || shown === null ? next : shown));
  /** Runs a write, saying `doing` on the status line until it says how it went. */
  const writing = (doing: string, write: () => Promise<Status>) => {
    const asked = busy(doing);
    setStatus(asked);
    void write().then((result) => follow(asked, result));
  };
  const settled = (result: SettleStatus) =>
    result.done ? ok(result.message) : err(result.message);

  const foldSettled = (row: SettledRow, collapse: boolean) =>
    setExpandedSettled((set) => toggled(set, row.key, !collapse));

  const open = (thread: FleetThread, layout?: string) => {
    setOpening(null);
    const asked = busy(`Opening ${thread.name}${layout === undefined ? "" : ` in ${layout}`}…`);
    setStatus(asked);
    const earlierFailures = new Set(attachFailures(fleet, thread.id));
    void (layout === undefined ? attach(thread) : attach(thread, layout)).then((replied) => {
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

  /** The menu's Thread, as the fleet has it now; undefined once it is gone. */
  const menuTarget = (open: Menu | null) =>
    open === null ? undefined : fleet.threads.find((thread) => thread.id === open.threadId);
  const menuThread = menuTarget(menu);
  const shownMenu = menuThread === undefined ? null : menu;
  const shownItems =
    shownMenu === null || menuThread === undefined
      ? []
      : menuItems(menuThread, shownMenu.layouts, !!chat);
  const boxes =
    shownMenu === null ? null : menuBoxes(shownMenu, shownItems, { columns, rows: screenRows });

  /** Opens the menu on the Thread, at a click or beside its row. */
  const openMenu = (thread: FleetThread, anchor: Menu["anchor"]) => {
    let names: ReadonlyArray<string> = [];
    try {
      names = layouts();
    } catch {
      // Config that cannot be read leaves Open in ▸ out.
    }
    setMenu({ threadId: thread.id, layouts: names, anchor, index: 0, sub: null });
  };

  /** Runs a menu item on the menu's Thread. */
  const runMenu = (action: MenuAction | undefined, thread: FleetThread) => {
    if (action === undefined) return;
    switch (action.kind) {
      case "chat":
        return visitThread(thread, "chat");
      case "open":
        return open(thread);
      case "open-in":
        return open(thread, action.layout);
      case "peek":
        return actions.peek(thread);
      case "settle":
        return actions.settle(thread);
      case "unsettle":
        return actions.unsettle(thread);
      case "refresh-pull-requests":
        return actions.refreshPullRequests(thread);
      case "archive":
        return actions.askArchive(thread);
    }
  };

  const visitThread = (
    thread: FleetThread | null,
    via: "open" | "click" | "chat",
    origin: InboxRow | null = null,
  ) => {
    if (!thread) return setStatus(err("This item no longer has a Thread in the Fleet."));
    if (visitNow.current) return;
    if (!chat) {
      if (via !== "click" || !origin) open(thread);
      return;
    }
    const settings = chat.settings();
    setOpenHint(settings?.open ?? "chat");
    const action = via === "chat" ? "chat" : (settings?.[via] ?? "chat");
    if (action === "select") return;
    if (lost) return setStatus(err("The Daemon is disconnected."));
    if (action === "attach") return open(thread);
    if (action === "peek") return actions.peek(thread);
    const next: Visit = {
      thread,
      ...(homeDir ? { homeDir } : {}),
      from: modeNow.current === "inbox" ? "Inbox" : "Fleet",
      initial: firstTarget(items, thread.id, origin, drafts),
      origin,
      settings,
    };
    setHover(null);
    setStatus(null);
    if (origin) {
      inboxAt.current = Math.max(0, inboxIndex(origin.key));
      chooseItem(origin.key);
    } else choose(thread.id);
    setVisit(next);
  };
  const closeChat = () => {
    guardEscapeUntil.current = now() + ESCAPE_GUARD_MS;
    const origin = visitNow.current?.origin;
    if (origin && !items.some((row) => row.key === origin.key)) {
      const same = origin.messageId
        ? items.find((row) => row.messageId === origin.messageId)
        : undefined;
      const next = same ?? items[Math.min(items.length - 1, inboxAt.current)];
      setInboxSelected(next?.key ?? null);
      setLandedOn(next?.key ?? null);
    }
    setHover(null);
    setVisit(null);
  };

  const actions: FleetActions = {
    quit: () => exit(),
    move: (by) => {
      if (modeNow.current === "inbox") {
        const next =
          items[Math.min(items.length - 1, Math.max(0, inboxIndex(inboxNow.current) + by))];
        if (next !== undefined) chooseItem(next.key);
        return;
      }
      const next =
        selectable[
          Math.min(selectable.length - 1, Math.max(0, fleetIndex(selectedNow.current) + by))
        ];
      if (next !== undefined) choose(rowKey(next));
    },
    scroll: (to) => {
      // A page keeps two rows of the last one, as Chat's does.
      const page = Math.max(1, listHeight - 2);
      scrollBy({ pageup: -page, pagedown: page, home: -rows.length, end: rows.length }[to]);
    },
    showSelection: () => {
      const row = selectable[fleetIndex(selectedNow.current)];
      if (row !== undefined) choose(rowKey(row));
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
    select: choose,
    foldThread: (row, collapse) => setCollapsed((set) => toggled(set, row.thread.id, collapse)),
    foldSettled,
    open: (thread) => visitThread(thread, "open", itemNow()),
    chat: (thread) => visitThread(thread, "chat", itemNow()),
    native: open,
    settle: (thread) => {
      // Planned before the settle, and followed only once it succeeds and only if the user has
      // not moved meanwhile, as t3code's `attemptSettle` (`Sidebar.tsx:1693-1733`) does (#514).
      const next = nextUnsettled(rows, thread.id);
      // The view goes on to the next one, unless the user scrolls meanwhile.
      choose(thread.id);
      const from = selectedNow.current;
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
      setHelp(!helpNow.current);
      setHelpOffset(0);
    },
    scrollHelp: (by) =>
      setHelpOffset((offset) =>
        Math.min(
          helpScrollMax(helpEntries(), columns, listHeight, glyphs),
          Math.max(0, offset + by),
        ),
      ),
    nextNeedingYou: (by) => {
      const next = nextNeedingYou(
        fleet,
        treeView,
        selectedNow.current ?? (current === undefined ? null : rowKey(current)),
        by,
      );
      if (next === null) return;
      setCollapsed(next.view.collapsed);
      setCollapsedProjects(next.view.collapsedProjects);
      setExpandedSettled(next.view.expandedSettled);
      choose(next.key);
    },
    selectEnd: (end) => {
      if (modeNow.current === "inbox") {
        const item = end === "last" ? items.at(-1) : items[0];
        if (item !== undefined) chooseItem(item.key);
        return;
      }
      const row = end === "last" ? selectable.at(-1) : selectable[0];
      if (row !== undefined) choose(rowKey(row));
    },
    reconnect: () => following.current?.retry(),
    showInbox: (thread) => {
      setMode("inbox");
      // Opening the Inbox chooses the item it opens on, so a later arrival doesn't take its place.
      const at = (thread && oldestFor(items, thread.id)) ?? items[inboxIndex(inboxNow.current)];
      if (at) chooseItem(at.key);
    },
    showFleet: () => setMode("fleet"),
    markRead: (row) =>
      writing(`Marking the Message from ${row.name} read…`, () => inbox.markRead(row)),
    toggleRead: () => setShowRead((shown) => !shown),
    answerApproval: (row, choice) =>
      writing(`Allowing ${row.name}'s call…`, () => inbox.answerApproval(row, choice)),
    compose: (row, purpose) => setComposing({ row, purpose, text: "" }),
    resetBudget: (row) =>
      writing(`Resetting ${row.name}'s Wake budget…`, () => inbox.resetBudget(row)),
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
      writing(doing, write);
    },
    cancelCompose: () => setComposing(null),
    cancelWait: (thread) => {
      const [oldest] = thread.waits ?? [];
      if (oldest === undefined) return;
      writing(`Cancelling ${thread.name}'s wait ${oldest.id}…`, () => cancelWait(thread, oldest));
    },
    refreshPullRequests: (thread) =>
      writing(`Refreshing ${thread.name}'s pull requests…`, () =>
        refreshPullRequests({ kind: "thread", thread }),
      ),
    refreshShownPullRequests: () =>
      writing("Refreshing pull requests…", () => refreshPullRequests({ kind: "project", project })),
    openMenu: (thread) => {
      // Beside the selected row: under it, a little in from the left.
      const at = rows.findIndex((row) => row.kind === "thread" && row.thread.id === thread.id);
      const line = Math.max(0, at - firstShown);
      openMenu(thread, { column: 4, row: listStart + line + 2 });
    },
    menuKey: (key) => {
      const latest = menuNow.current;
      const thread = menuTarget(latest);
      if (latest === null || thread === undefined) return setMenu(null);
      const step = menuKey(latest, menuItems(thread, latest.layouts, !!chat), key);
      setMenu(step.menu);
      runMenu(step.run, thread);
    },
    closeMenu: () => setMenu(null),
    askArchive: (thread) => {
      setMenu(null);
      setArchiving(thread);
    },
    answerArchive: (yes) => {
      const thread = archivingNow.current;
      setArchiving(null);
      if (thread === null) return;
      if (!yes) return setStatus(ok(`Kept ${thread.name}.`));
      writing(`Archiving ${thread.name}…`, () => archive(thread));
    },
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
  /** The view keys go to, from the menu and the question as the latest key left them. */
  const viewNow = () =>
    composingNow.current !== null
      ? "compose"
      : archivingNow.current !== null
        ? "confirm"
        : menuTarget(menuNow.current) !== undefined
          ? "menu"
          : helpNow.current
            ? "help"
            : modeNow.current;
  const view = viewNow();
  const chosen = inInbox ? currentItem : current;
  // Chat cannot act on a Tab before its first frame. Text after one was meant for
  // another target, so drop it.
  const switchedEarly = useRef<Visit | null>(null);
  // Text that an approval cannot take. Chat holds its choices until Enter ends it.
  const typedEarly = useRef<Visit | null>(null);
  // A single read can contain Enter and the start of a draft. Chat takes
  // input on the next commit. Accept text here, never a submit or grant.
  const openingText = (text: string) => {
    const next = visitNow.current;
    if (text && next?.initial?.what === "approval") typedEarly.current = next;
    if (
      !text ||
      !next ||
      switchedEarly.current === next ||
      next.initial?.what === "approval" ||
      !chatFits(columns, screenRows, next.initial)
    )
      return;
    drafts.edit(chatField(next.thread.id, next.initial), (draft) => pasteDraft(draft, text));
  };
  useInput((input, key) => {
    if (key.eventType === "release" || (key.escape && key.eventType === "repeat")) return;
    // Cmd with a letter reaches regent in a Kitty-protocol terminal. It is not that letter.
    if (key.super || key.hyper) return;
    if (visit) return controls.current?.onInput(input, key);
    if (visitNow.current) {
      if (key.escape) return closeChat();
      if (key.tab) switchedEarly.current = visitNow.current;
      else if (!key.ctrl && !key.meta && !key.super && !key.hyper) openingText(input);
      return;
    }
    if (key.escape && viewNow() === modeNow.current) {
      const at = now();
      if (at < guardEscapeUntil.current) {
        guardEscapeUntil.current = at + ESCAPE_GUARD_MS;
        return;
      }
    }
    guardEscapeUntil.current = 0;
    setStatus(afterKey);
    // A key may move what is under the pointer, which reports nothing until it moves again.
    setHover(null);
    const open = composingNow.current;
    if (open !== null) {
      const name = keyOf(input, key);
      const binding =
        name === undefined ? undefined : bindingFor("compose", name, open.row, context);
      if (binding !== undefined) return binding.run(actions, open.row, name!);
      return setComposing({ ...open, text: edited(open.text, input, key) });
    }
    const focus =
      modeNow.current === "inbox"
        ? (itemNow() ?? undefined)
        : selectable[fleetIndex(selectedNow.current)];
    // A permission shortcut must always refer to the approval actually on screen.
    if (
      (input === "y" || input === "Y") &&
      (focus !== chosen ||
        viewNow() !== view ||
        columns < 16 ||
        screenRows < 7 ||
        !currentViewport(stdout, columns, screenRows))
    )
      return;
    dispatch(viewNow(), keyOf(input, key), actions, focus, {
      ...context,
      // Out of sight on the screen the key was typed at, or since.
      outOfSight: context.outOfSight === true || outOfSight(),
    });
  });
  // A paste is text for the composer, and never a key: pasted `Y` must not allow a call.
  usePaste((pasted) => {
    if (visit) return controls.current?.onPaste(pasted);
    if (visitNow.current) return openingText(pasted);
    const open = composingNow.current;
    if (open !== null) setComposing({ ...open, text: withTyped(open.text, pasted) });
  });

  // The archive's question holds the status line until the next key answers it.
  const shownStatus =
    archiving === null
      ? status
      : ask(
          `Archive ${archiving.name}? It stops it and its children, and fails what waits on them. y/n`,
        );

  // Worked out from the screen's size, not measured, so showing the detail can't hide it again.
  const detailContext = {
    chat: !!chat,
    now: clock,
    attention: fleet.attention,
    threads: fleet.threads,
    glyphs,
  };
  const itemContext = { now: clock, details, homeDir };
  const preview =
    !visit && inInbox && currentItem ? itemStrip(currentItem, itemContext, columns) : null;
  const strip = inInbox
    ? (preview?.lines ?? [])
    : current === undefined
      ? []
      : stripLines(current, detailContext, columns);
  // The composer's rows come out of the list and the pane, above the footer's rule.
  // A long draft shows its end, and takes at most half the rows between header and footer.
  const composerMax = Math.max(1, Math.floor((screenRows - HEADER_LINES - FOOTER_LINES) / 2) - 1);
  const middleRows =
    screenRows - HEADER_LINES - FOOTER_LINES - composerRows(composing, columns, composerMax);
  const rowsAt = (width: number) =>
    middleRows - lostLines(lost) - statusLines(shownStatus, width).length;
  const layout =
    help || chosen === undefined
      ? ({ kind: "none" } as const)
      : detailLayout({
          columns,
          rowsAt,
          stripLines: strip.length + 1,
          ...(inInbox ? { stripFrom: 0 } : {}),
        });
  const pane = layout.kind === "pane" ? layout : null;
  // A short Inbox can give up list space for a permission decision. Drop the
  // repeated heading, but keep the selected row, the rule and the call together.
  const shownStrip =
    layout.kind === "strip"
      ? strip
      : layout.kind === "none" &&
          !help &&
          inInbox &&
          currentItem?.what === "approval" &&
          rowsAt(columns) > strip.length
        ? strip.slice(1)
        : null;
  const basic: BindingContext = {
    ...(openHint ? { open: openHint } : {}),
    everyProject,
    needsYou: shown.threads.some(needsYou),
    lost: lost !== null,
    inbox: shown.attention.length,
    showRead,
    outOfSight: outOfSight(),
  };
  const withApproval = { ...basic, approvals: details.approvals };
  // The selected item's own keys, which its pane lists after it, the composer open or not.
  const itemKeys = (options: BindingContext): Line =>
    hintsFor("inbox", chosen, options)
      .filter((hint) => hint.forItem === true)
      .flatMap((hint, at) => [
        ...(at === 0 ? [] : [seg("  ")]),
        seg(hint.key, "accent", true),
        seg(` ${hint.itemLabel ?? hint.label}`, "muted"),
      ]);
  const beside =
    !visit && pane && chosen?.kind === "item"
      ? itemPane(
          chosen,
          itemContext,
          itemKeys(withApproval),
          pane.paneWidth,
          middleRows,
          itemKeys(basic),
        )
      : null;
  const context = beside?.allow || (shownStrip && preview?.allow) ? withApproval : basic;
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
  if (!visit && itemFirstShown !== lastItemShown) setItemShown(itemFirstShown);

  // Only a row the user chose, not one that took the place of another under their cursor.
  const legible = pane ? beside?.legible : shownStrip && preview?.legible;
  const viewed =
    legible &&
    !help &&
    connected &&
    currentItem?.key === inboxSelected &&
    currentItem.key !== landedOn
      ? currentItem.item
      : null;
  useReceipts(
    inbox.see,
    viewed && viewed.kind !== "message-to-human" && isNew(viewed) ? [viewed.id] : [],
    seenAfterMs,
  );

  const attentionCount = shown.attention.length;
  const headerModel = {
    project,
    archived,
    view: mode,
    inbox: attentionCount,
    unseen: shown.attention.filter(isNew).length,
    tallies: talliesOf(shown.threads),
    summary: summaryLine(summaryOf(items)),
  };

  /** What a click or the pointer at a 1-based cell lands on, as the latest key left the menu. */
  type Target =
    | { readonly kind: "menu"; readonly hit: NonNullable<MenuHit> }
    | { readonly kind: "tab"; readonly view: HeaderView }
    | { readonly kind: "item"; readonly key: string }
    | { readonly kind: "row"; readonly row: Row }
    | null;
  const targetAt = (column: number, screenRow: number): Target => {
    const latest = menuNow.current;
    if (latest !== null && menuThread !== undefined) {
      const hit = menuHit(
        menuBoxes(latest, menuItems(menuThread, latest.layouts, !!chat), {
          columns,
          rows: screenRows,
        }),
        column,
        screenRow,
      );
      if (hit !== undefined) return { kind: "menu", hit };
    }
    if (screenRow <= HEADER_LINES) {
      const view = tabAt(headerModel, columns, column, screenRow);
      return view === null ? null : { kind: "tab", view };
    }
    if (column > listWidth) return null;
    const line = screenRow - 1 - listStart;
    if (line < 0 || line >= listHeight) return null;
    if (inInbox) {
      const key = listed[itemFirstShown + line]?.key;
      return key === null || key === undefined ? null : { kind: "item", key };
    }
    const row = rows[firstShown + line];
    return row === undefined ? null : { kind: "row", row };
  };
  /** Whether clicks are read at all: not under help, the composer, or the archive's question. */
  const clickable = () =>
    !visitNow.current &&
    !helpNow.current &&
    modeNow.current === mode &&
    menuNow.current?.threadId === menu?.threadId &&
    composingNow.current === null &&
    archivingNow.current === null;

  /**
   * What the screen under the pointer is laid out as: a hover found in one layout is not shown
   * in another (`hover.ts`), so scrolling, switching view, or opening or closing the menu clears it.
   */
  const layoutKey = JSON.stringify([
    mode,
    help,
    composing !== null,
    archiving !== null,
    shownMenu,
    shownItems.map((item) => item.label),
    // The keys of the lines in sight, so a line moving under the pointer clears the hover.
    inInbox
      ? listed.slice(itemFirstShown, itemFirstShown + listHeight).map((line) => line.key)
      : rows.slice(firstShown, firstShown + listHeight).map(hoverKeyOf),
    // The header's text, since a tab's button depends on the cells beside it (#822).
    headerLine(headerModel, columns)
      .map((part) => part.text)
      .join(""),
    listStart,
    listWidth,
    columns,
    screenRows,
  ]);
  const hovered = shownHover(hover, layoutKey);
  // Cleared, not only hidden, so the old layout coming back does not bring back its hover.
  if (hover !== null && hovered === null) setHover(null);

  const fleetMouse: MouseHandlers = {
    viewport: { columns, rows: screenRows },
    onWheel: (direction) => {
      if (scrollable()) scrollBy(WHEEL_ROWS * direction);
    },
    onMotion: ({ column, row: screenRow }) => {
      const target = clickable() ? targetAt(column, screenRow) : null;
      const over: HoverTarget | null =
        target === null
          ? null
          : target.kind === "menu"
            ? target.hit.index === null
              ? null
              : { kind: "menu", box: target.hit.box, index: target.hit.index }
            : target.kind === "tab"
              ? target
              : target.kind === "item"
                ? { kind: "line", key: target.key }
                : // While the menu is open, a click on a row only closes it.
                  menuNow.current !== null && menuThread !== undefined
                  ? null
                  : { kind: "line", key: hoverKeyOf(target.row) };
      setHover(hoverStep(hoverNow.current, over, layoutKey));
    },
    onClick: ({ row: screenRow, column, button }) => {
      // While the composer is open, the selection stays on the item it answers.
      if (!clickable()) return;
      const target = targetAt(column, screenRow);
      const latest = menuNow.current;
      if (latest !== null && menuThread !== undefined) {
        // Only a left click runs an item; a right click on the menu leaves it as it is.
        if (target?.kind === "menu") {
          if (button === "right") return;
          const step = menuClick(latest, menuItems(menuThread, latest.layouts, !!chat), target.hit);
          setMenu(step.menu);
          return runMenu(step.run, menuThread);
        }
        setMenu(null);
        // A click outside only closes the menu, but a header tab still switches, and a right
        // click opens the menu again where it lands, below.
        if (button === "left" && target?.kind !== "tab") return;
      }
      if (button === "right") {
        if (target?.kind !== "row" || target.row.kind !== "thread") return;
        choose(rowKey(target.row));
        return openMenu(target.row.thread, { column, row: screenRow });
      }
      if (target === null) return;
      switch (target.kind) {
        case "tab":
          return target.view === "fleet" ? actions.showFleet() : actions.showInbox(null);
        case "item": {
          const at = items.findIndex((item) => item.key === target.key);
          const row = items[at];
          if (!row) return setStatus(err("That item left the Inbox."));
          inboxAt.current = at;
          chooseItem(row.key);
          if (lost === null) visitThread(row.thread, "click", row);
          return;
        }
        case "row": {
          const row = target.row;
          if (row.kind === "project") {
            // The heading stays under the pointer: no selection folded away is followed back out.
            if (!row.collapsed) setScroll({ ...scrollNow.current, follows: false });
            return setCollapsedProjects((set) => toggled(set, row.project, !row.collapsed));
          }
          choose(rowKey(row));
          if (row.kind === "settled") return foldSettled(row, !row.collapsed);
          // Opening needs the Daemon, as Enter does.
          if (lost === null) visitThread(row.thread, "click");
          return;
        }
        case "menu":
          return;
      }
    },
  };
  const scrollable = () =>
    modeNow.current === "fleet" && clickable() && menuTarget(menuNow.current) === undefined;
  // One stdin listener after Ink’s own. Keep it through view changes, including
  // the interval between the first frame and React’s passive effects.
  useMouse(() => (visit ? (controls.current?.mouse ?? null) : fleetMouse));

  useProgramStatus(fleet.loaded ? attentionCount : undefined);
  if (visit && chat)
    return h(Chat, {
      controls,
      visit,
      typedAhead: () => typedEarly.current === visit,
      now,
      source: chat,
      drafts,
      items,
      details,
      inbox,
      connected,
      thread: fleet.threads.find((row) => row.id === visit.thread.id),
      reconnect: actions.reconnect,
      close: closeChat,
      onError: chatError,
    });
  const hints = hintsFor(view, chosen, context);

  const paneSplit = pane === null ? null : { at: listWidth, junction: "┴" as const };

  /** The Inbox line under the pointer, by its index among `lines`. */
  const hoveredLine = (lines: ReadonlyArray<{ readonly key: string | null }>) => {
    if (hovered?.kind !== "line") return null;
    const at = lines.findIndex((line) => line.key === hovered.key);
    return at === -1 ? null : at;
  };
  const body = help
    ? h(Help, {
        entries: helpEntries(),
        columns,
        offset: helpOffset,
        height: listHeight,
        boxRef: list,
        glyphs,
      })
    : inInbox
      ? h(ListBody, {
          lines: listed,
          firstShown: itemFirstShown,
          listHeight,
          selected: currentItem?.key ?? null,
          hovered: hoveredLine(listed),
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
          fresh: withNewItems(fleet.attention),
          firstShown,
          listHeight,
          thumb: scrollThumb(firstShown, listHeight, rows.length),
          selected: current === undefined ? null : rowKey(current),
          hovered: hovered?.kind === "line" ? hovered.key : null,
          columns: listWidth,
          now: clock,
          glyphs,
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
        ...headerModel,
        columns,
        hovered: hovered?.kind === "tab" ? hovered.view : null,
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
            h(StatusLine, { status: shownStatus, columns: listWidth }),
          ),
          h(Pane, {
            lines:
              chosen.kind === "item"
                ? beside!.lines
                : paneLines(chosen, detailContext, pane.paneWidth, middleRows),
            width: pane.paneWidth,
          }),
        ),
    shownStrip ? h(Strip, { lines: shownStrip, columns }) : null,
    h(
      Box,
      { flexDirection: "column", flexShrink: 0 },
      pane === null ? h(StatusLine, { status: shownStatus, columns }) : null,
      composing === null
        ? null
        : h(Composer, { composing, columns, maxLines: composerMax, split: paneSplit }),
      h(Rule, { width: columns, split: composing === null ? paneSplit : null }),
      h(Footer, { hints, columns }),
    ),
    boxes === null
      ? null
      : h(MenuView, {
          boxes,
          hovered: hovered?.kind === "menu" ? { box: hovered.box, index: hovered.index } : null,
        }),
  );
};
