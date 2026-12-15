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
  type Key,
  measureElement,
  useApp,
  useInput,
  usePaste,
  useStdout,
  useWindowSize,
} from "ink";
import {
  createElement as h,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from "react";
import { Chat, type ChatControls } from "./Chat.ts";
import type { ConfigFiles } from "./configFiles.ts";
import { useReceipts } from "./chatHistory.ts";
import { makeDrafts } from "./chatDrafts.ts";
import type { ChatSource } from "./chatSource.ts";
import { chatField, chatFits, firstTarget, type Visit } from "./chatTarget.ts";
import { pasteDraft } from "./chatEditor.ts";
import { useInputState } from "./inputState.ts";
import type { FleetEvent } from "../fleet/fleetStream.ts";
import { DEFAULT_SETTINGS } from "../config/Config.ts";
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
  withNewItems,
  type Row,
  type ThreadRow,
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
  PALETTE,
  paletteCommands,
  type Selected,
  type View,
} from "./bindings.ts";
import { Body, hoverKeyOf, ListBody, Pane } from "./body.ts";
import { Composer, type Composing, composerRows, edited, sendable, withTyped } from "./composer.ts";
import { detailLayout, paneLines, stripLines } from "./detail.ts";
import { FOOTER_LINES, Footer, paletteHintAt } from "./footer.ts";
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
import {
  describeDrop,
  type Drop,
  type DragMode,
  dropOn,
  marksOf,
  otherMode,
  moveRequest,
  type MoveRequest,
  planMove,
  sameSlot,
  type Slot,
  slotIn,
  slotOf,
  slotOut,
  slotsOf,
} from "./move.ts";
import { useMoveDialog } from "./moveDialog.ts";
import { currentViewport, type Motion, type MouseHandlers, useMouse } from "./mouse.ts";
import { type PaletteModel, type PaletteState, usePalette } from "./palette.ts";
import { useSettings } from "./settings.ts";
import { useProgramStatus } from "./programStatus.ts";
import type { GlyphStyle } from "./pullRequestBadge.ts";
import type { PendingWait } from "../waits/operations.ts";
import { DaemonLost, type Lost, lostLines, noticeLines } from "./states.ts";
import {
  afterKey,
  ask,
  busy,
  err,
  moving as movingStatus,
  ok,
  type Status,
  StatusLine,
  statusLines,
} from "./statusLine.ts";
import { Strip } from "./strip.ts";
import { dimmedTheme, ThemeContext } from "./theme.ts";
import {
  firstShownFor,
  placeScroll,
  scrollThumb,
  scrollTree,
  topOfTree,
  type TreeScroll,
} from "./treeScroll.ts";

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
  /** Moves the Thread in the tree, resolving with what the status line says. */
  readonly move: (thread: FleetThread, request: MoveRequest) => Promise<Status>;
  /** The named layouts the menu's **Open in ▸** lists, read from config at each menu (#782). */
  readonly layouts: () => ReadonlyArray<string>;
  /**
   * Refreshes pull requests now, resolving with what the status line says (#798): the workspace of
   * a Thread, from its menu, or with `R` every workspace in a project, or with null in every one.
   */
  readonly refreshPullRequests: (scope: PullRequestScope) => Promise<Status>;
  /** Cancels one of the Thread's waits, resolving with what the status line says (`c`, #718). */
  readonly cancelWait: (thread: FleetThread, wait: PendingWait) => Promise<Status>;
  /** The user's inbox, and what its items are about, over the Daemon socket. */
  readonly inbox: InboxSource;
  /** The user's config files, which the palette opens in their editor. */
  readonly configFiles?: ConfigFiles;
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
  /** How long a dragged Thread rests on a fold before it opens, in milliseconds. */
  readonly unfoldAfterMs?: number;
  /** How often the tree scrolls a row while a Thread is dragged past its edge, in milliseconds. */
  readonly edgeScrollMs?: number;
}

/** Where the pointer holds a Thread: a 1-based screen cell, its column null beside the list. */
interface Pointer {
  readonly column: number | null;
  readonly row: number;
}

/** A Thread that moves in the tree, until it is dropped or the move is cancelled. */
interface Moving {
  readonly threadId: string;
  /** Null when the keys place it. */
  readonly pointer: Pointer | null;
  /** What the drag does; Tab switches it, and each drag starts at reorder (#938). */
  readonly mode: DragMode;
  /** Where the keys have it, or where it was dropped while the question is open. */
  readonly slot: Slot | null;
  /** The tree as it was, which a cancel brings back. */
  readonly before: {
    readonly collapsed: ReadonlySet<string>;
    readonly collapsedProjects: ReadonlySet<string>;
    readonly scroll: TreeScroll;
    readonly selected: string | null;
  };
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

/**
 * Ink reports a read of several characters as one text. Part Ctrl+P from what is around it, and
 * Enter and Tab from what is typed into the palette: a query and its Enter can come in one read.
 * A paste is none of this (`usePaste`).
 */
const keysIn = (input: string, key: Key, open: boolean): ReadonlyArray<readonly [string, Key]> => {
  const at = open ? 0 : input.indexOf(CTRL_P);
  if (at < 0 || input.length < 2) return [[input, key]];
  return [...(at > 0 ? [input.slice(0, at)] : []), ...input.slice(at).split(/([\u0010\r\t])/)]
    .filter((piece) => piece !== "")
    .map((piece) => [
      piece === CTRL_P ? "p" : piece,
      {
        ...key,
        ctrl: key.ctrl || piece === CTRL_P,
        return: key.return || piece === "\r",
        tab: key.tab || piece === "\t",
      },
    ]);
};
const CTRL_P = "\u0010";

export const App = ({
  chat,
  feed,
  attach,
  archive,
  move,
  layouts,
  cancelWait,
  refreshPullRequests,
  inbox,
  configFiles,
  homeDir,
  home,
  all,
  now,
  glyphs = "nerd",
  refreshMs = 5_000,
  openingGraceMs = 2_000,
  seenAfterMs = 500,
  unfoldAfterMs = 700,
  edgeScrollMs = 80,
}: AppProps) => {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const { columns, rows: screenRows } = useWindowSize();
  const [fleet, setFleet] = useState<FleetState>(emptyFleet);
  const [archived, setArchived] = useState(false);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [collapsedProjects, setCollapsedProjects] = useState<ReadonlySet<string>>(new Set());
  const [everyProject, setEveryProject] = useState(all || home === null);
  const [selected, setSelected, selectedNow] = useInputState<string | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const [visit, setVisit, visitNow] = useInputState<Visit | null>(null);
  const visits = useRef(0);
  // The Threads visited in this run of the TUI, latest first.
  const [recent, setRecent] = useState<ReadonlyArray<string>>([]);
  const visited = (id: string) => setRecent((ids) => [id, ...ids.filter((each) => each !== id)]);
  const controls = useRef<ChatControls | null>(null);
  const theme = useContext(ThemeContext);
  const dimmed = useMemo(() => dimmedTheme(theme), [theme]);
  const guardEscapeUntil = useRef(0);
  // The preferences last saved or read, which a config that became invalid does not change.
  const [preferences, setPreferences, preferencesNow] = useInputState(
    useState(() => chat?.settings() ?? DEFAULT_SETTINGS.tui)[0],
  );
  // With an invalid config, Enter opens Chat whatever it did before.
  const [configured, setConfigured] = useState(true);
  const readSettings = () => {
    const settings = chat?.settings() ?? null;
    if (settings) setPreferences(settings);
    setConfigured(settings !== null);
    return settings;
  };
  const chatError = useCallback((message: string) => setStatus(err(message)), []);
  const [drafts] = useState(() => makeDrafts(chatError));
  const [lost, setLost] = useState<Lost | null>(null);
  const following = useRef<Following | null>(null);
  const [clock, setClock] = useState(now);
  const [opening, setOpening] = useState<Opening | null>(null);
  const [help, setHelp, helpNow] = useInputState(false);
  // The palette the keys or Settings were opened from, which closing them goes back to.
  const behind = useRef<PaletteState | null>(null);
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
  const [moving, setMoving, movingNow] = useInputState<Moving | null>(null);
  // A left press on a Thread's row: a click once let go there, a drag once on another row.
  const pressed = useRef<{ readonly threadId: string; readonly row: number } | null>(null);
  /** The selection before a right click chose the Thread its menu is on. */
  const selectedBeforeMenu = useRef<string | null>(null);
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
    if (phase === "running") visited(opening.threadId);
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
    () => treeRows(fleet, { collapsed, collapsedProjects, project }),
    [fleet, collapsed, collapsedProjects, project],
  );
  const shown = useMemo(() => scopeFleet(fleet, projectWhere(project)), [fleet, project]);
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

  // Chat and the palette reach every project's Threads, whichever the Fleet shows.
  const allItems = useMemo(
    () =>
      inboxRows({
        attention: fleet.attention,
        threads: fleet.threads,
        details: noDetails,
        showRead: false,
        project: null,
      }),
    [fleet.attention, fleet.threads],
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
  // The rows the selection moves over.
  const selectable = rows.filter((row): row is ThreadRow => row.kind === "thread");
  const fleetIndex = (key: string | null) =>
    Math.max(
      0,
      selectable.findIndex((row) => row.thread.id === key),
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
    const chosen = row !== undefined && (key === null || row.thread.id === key);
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
  const open = (thread: FleetThread, layout?: string) => {
    setOpening(null);
    const asked = busy(`Opening ${thread.name}${layout === undefined ? "" : ` in ${layout}`}…`);
    setStatus(asked);
    const earlierFailures = new Set(attachFailures(fleet, thread.id));
    void (layout === undefined ? attach(thread) : attach(thread, layout)).then((replied) => {
      follow(asked, replied);
      if (replied.kind === "ok") visited(thread.id);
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

  const treeView = { collapsed, collapsedProjects, project };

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
    // An archived Thread has none of them without Chat.
    if (!menuItems(thread, [], !!chat).length) return;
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
      case "refresh-pull-requests":
        return actions.refreshPullRequests(thread);
      case "move":
        return actions.moveThread(thread);
      case "archive":
        return actions.askArchive(thread);
    }
  };

  const movingThread = fleet.threads.find((thread) => thread.id === moving?.threadId);
  /**
   * What letting go at a 1-based cell would do, anywhere across a row. Past the list's ends it
   * scrolls, and holds on; with the first row in sight, the line above the list is above it.
   */
  const dropAt = (thread: FleetThread, { column, row }: Pointer, mode: DragMode): Drop => {
    const line = row - 1 - listStart;
    if (column !== null && line === -1 && firstShown === 0) {
      return dropOn(fleet, rows, thread, -1, mode);
    }
    if (column === null || line < 0 || line >= listHeight) return { kind: "none" };
    return dropOn(fleet, rows, thread, firstShown + line, mode);
  };
  const dropOf = (thread: FleetThread, { pointer, slot, mode }: Moving): Drop =>
    slot !== null
      ? { kind: "slot", slot }
      : pointer !== null
        ? dropAt(thread, pointer, mode)
        : { kind: "none" };
  const beginMove = (thread: FleetThread, pointer: Pointer | null) => {
    if (!isLive(thread) || lost !== null) return;
    setHover(null);
    setMenu(null);
    setStatus(null);
    setMoving({
      threadId: thread.id,
      pointer,
      mode: "reorder",
      slot: pointer === null ? slotOf(fleet, thread) : null,
      before: {
        collapsed,
        collapsedProjects,
        scroll: scrollNow.current,
        selected: menu === null ? selectedNow.current : selectedBeforeMenu.current,
      },
    });
  };
  const endMove = (next: Status | null) => {
    const was = movingNow.current;
    if (was === null) return;
    setMoving(null);
    setCollapsed(was.before.collapsed);
    setCollapsedProjects(was.before.collapsedProjects);
    setScroll(was.before.scroll);
    setSelected(was.before.selected);
    setStatus(next);
  };
  const commitMove = (thread: FleetThread, slot: Slot) => {
    setMoving(null);
    // What it goes inside is open, so the user sees where it went.
    if (slot.parent !== null) setCollapsed(toggled(collapsed, slot.parent, false));
    choose(thread.id);
    writing(`Moving ${thread.name}…`, () => move(thread, moveRequest(fleet, thread, slot)));
  };
  const drop = (thread: FleetThread, to: Drop) => {
    const was = movingNow.current;
    if (was === null) return;
    if (to.kind === "invalid") return endMove(err(describeDrop(fleet, thread, to)));
    if (to.kind === "none" || sameSlot(to.slot, slotOf(fleet, thread))) return endMove(null);
    const plan = planMove(fleet, thread.id, to.slot);
    if ("problem" in plan) return endMove(err(plan.problem));
    if (to.slot.parent === thread.parent) return commitMove(thread, to.slot);
    setMoving({ ...was, pointer: null, slot: to.slot });
    moveDialog.ask(thread.id, to.slot, plan);
  };
  /** Keeps the rows either side of the insertion line in sight. */
  const revealSlot = (thread: FleetThread, slot: Slot, inView: ReadonlyArray<Row>) => {
    const marks = marksOf(fleet, inView, thread, { kind: "slot", slot });
    const rowOf = (id: string | null) =>
      inView.findIndex((row) => row.kind === "thread" && row.thread.id === id);
    const at = marks.line?.above ?? rowOf(marks.parent ?? thread.id);
    const bottom = Math.max(0, Math.min(inView.length - 1, at));
    const height = Math.max(1, listHeight);
    const down = firstShownFor(scrollNow.current.first, bottom, height, inView.length);
    const first = firstShownFor(down, Math.max(0, at - 1), height, inView.length);
    setScroll({ keys: inView.map(hoverKeyOf), first, follows: false });
  };

  /** Goes to the Thread as `via` is configured to, or says why it can't. */
  const enterThread = (
    thread: FleetThread | null,
    via: "open" | "click" | "chat",
    origin: InboxRow | null = null,
  ): string | null => {
    if (!thread) return "This item no longer has a Thread in the Fleet.";
    const native = () => {
      open(thread);
      return null;
    };
    if (!chat) return via !== "click" || !origin ? native() : null;
    const settings = readSettings();
    const { open: entered = "chat", click = entered } = settings ?? {};
    const action = via === "chat" ? "chat" : via === "click" ? click : entered;
    if (action === "select") return null;
    if (lost) return "The Daemon is disconnected.";
    if (action === "attach") return native();
    // Staying is no new visit: no command runs, and no receipt starts again.
    if (visitNow.current?.thread.id === thread.id) return null;
    const next: Visit = {
      serial: ++visits.current,
      thread,
      ...(homeDir ? { homeDir } : {}),
      from: modeNow.current === "inbox" ? "Inbox" : "Fleet",
      initial: firstTarget(allItems, thread.id, origin, drafts),
      origin,
      settings,
    };
    setHover(null);
    setStatus(null);
    if (origin) {
      inboxAt.current = Math.max(0, inboxIndex(origin.key));
      chooseItem(origin.key);
    }
    visited(thread.id);
    setVisit(next);
    return null;
  };
  const visitThread = (...to: Parameters<typeof enterThread>) => {
    const problem = enterThread(...to);
    if (problem !== null) setStatus(err(problem));
  };
  /**
   * Selects what the screen under Chat shows of the Thread: in the Fleet its row, or the one it is
   * folded under, and in the Inbox its oldest item. Neither's filters change for it.
   */
  const landOn = (thread: FleetThread) => {
    if (modeNow.current === "inbox") {
      // The composer's item stays beside its draft.
      const item = composingNow.current === null ? oldestFor(items, thread.id) : null;
      if (!item) return;
      setInboxSelected(item.key);
      // It was not read here, so it is not yet seen.
      return setLandedOn(item.key);
    }
    const known = new Map(fleet.threads.map((each) => [each.id, each]));
    for (
      let at: FleetThread | undefined = known.get(thread.id);
      at;
      at = at.parent === null ? undefined : known.get(at.parent)
    ) {
      const { id } = at;
      if (selectable.some((row) => row.thread.id === id)) return choose(id);
    }
  };
  const guardEscape = () => {
    guardEscapeUntil.current = now() + ESCAPE_GUARD_MS;
  };
  const closeChat = () => {
    guardEscape();
    const left = visitNow.current;
    const origin = left?.origin;
    if (origin && !items.some((row) => row.key === origin.key)) {
      const same = origin.messageId
        ? items.find((row) => row.messageId === origin.messageId)
        : undefined;
      const next = same ?? items[Math.min(items.length - 1, inboxAt.current)];
      setInboxSelected(next?.key ?? null);
      setLandedOn(next?.key ?? null);
    } else if (left && !origin) landOn(left.thread);
    setHover(null);
    setHelp(false);
    setVisit(null);
  };
  const showHelp = () => {
    setHelp(true);
    setHelpOffset(0);
  };
  /** Goes back to the search that a dialog was found with, if it was. */
  const backToSearch = () => {
    const from = behind.current;
    behind.current = null;
    if (from) palette.show(from);
    return from !== null;
  };
  const closeHelp = () => {
    setHelp(false);
    backToSearch();
  };
  /** Opens the palette over any screen, but never over a choice that waits to be confirmed. */
  const togglePalette = () => {
    if (palette.isOpen()) return palette.dismiss();
    if (settings.isOpen()) {
      settings.close();
      if (!backToSearch()) palette.show();
      return;
    }
    if (archivingNow.current !== null || movingNow.current !== null) return;
    if (visit && visitNow.current === visit && controls.current?.confirming()) return;
    setMenu(null);
    setHover(null);
    if (helpNow.current && behind.current) return closeHelp();
    setHelp(false);
    palette.show();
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
      if (next !== undefined) choose(next.thread.id);
    },
    scroll: (to) => {
      // A page keeps two rows of the last one, as Chat's does.
      const page = Math.max(1, listHeight - 2);
      scrollBy({ pageup: -page, pagedown: page, home: -rows.length, end: rows.length }[to]);
    },
    showSelection: () => {
      const row = selectable[fleetIndex(selectedNow.current)];
      if (row !== undefined) choose(row.thread.id);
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
    open: (thread) => visitThread(thread, "open", itemNow()),
    chat: (thread) => visitThread(thread, "chat", itemNow()),
    native: open,
    toggleHelp: () => (helpNow.current ? closeHelp() : showHelp()),
    togglePalette,
    openSettings: (key) => settings.show(key),
    openConfig: (file) => {
      if (!configFiles) return;
      const asked = busy("Opening your editor…");
      setStatus(asked);
      // What the editor changed shows at once. A file it broke is reported, not applied.
      void configFiles
        .open(file, lendTerminal, (status) => {
          readSettings();
          if (status) setStatus(status);
        })
        .then((status) => {
          readSettings();
          setStatus((shown) => (status?.kind === "err" || shown === asked ? status : shown));
        });
    },
    get conversation() {
      return (visitNow.current && controls.current?.actions) || null;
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
        selectedNow.current ?? (current === undefined ? null : current.thread.id),
        by,
      );
      if (next === null) return;
      setCollapsed(next.view.collapsed);
      setCollapsedProjects(next.view.collapsedProjects);
      choose(next.key);
    },
    selectEnd: (end) => {
      if (modeNow.current === "inbox") {
        const item = end === "last" ? items.at(-1) : items[0];
        if (item !== undefined) chooseItem(item.key);
        return;
      }
      const row = end === "last" ? selectable.at(-1) : selectable[0];
      if (row !== undefined) choose(row.thread.id);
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
      if (composedClosed(composing))
        return setStatus(
          err(`${composing.row.name}'s request is no longer open. Nothing was sent.`),
        );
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
      selectedBeforeMenu.current = selectedNow.current;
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
    moveThread: (thread) => {
      choose(thread.id);
      beginMove(thread, null);
    },
    moveStep: (step) => {
      const was = movingNow.current;
      const thread = was && fleet.threads.find((each) => each.id === was.threadId);
      if (!was?.slot || !thread) return;
      const { slot } = was;
      // Going in opens a fold first: the places inside it are then in the tree.
      const inside = slot.before === null ? slot.parent : null;
      const opens = step === "in" && inside !== null && collapsed.has(inside);
      const open = opens ? toggled(collapsed, inside, false) : collapsed;
      const slots = slotsOf(fleet, { collapsed: open }, thread);
      const at = slots.findIndex((each) => sameSlot(each, slot));
      const next = opens
        ? slot
        : step === "in"
          ? slotIn(fleet, thread, slot)
          : step === "out"
            ? slotOut(fleet, thread, slot)
            : step === "first"
              ? slots[0]!
              : step === "last"
                ? slots.at(-1)!
                : slots[Math.max(0, Math.min(slots.length - 1, at + step))]!;
      if (opens) setCollapsed(open);
      setMoving({ ...was, slot: next });
      revealSlot(
        thread,
        next,
        opens ? treeRows(fleet, { collapsed: open, collapsedProjects, project }) : rows,
      );
    },
    dropMove: () => {
      const was = movingNow.current;
      const thread = was && fleet.threads.find((each) => each.id === was.threadId);
      if (was?.slot && thread) drop(thread, { kind: "slot", slot: was.slot });
    },
    cancelMove: () => endMove(null),
    switchDrag: () => {
      const was = movingNow.current;
      if (was?.pointer == null) return;
      setMoving({ ...was, mode: otherMode(was.mode) });
    },
  };

  const inInbox = mode === "inbox";
  /** Answered elsewhere, or withdrawn, while its answer was being written. */
  const composedClosed = ({ row, purpose }: Composing) =>
    fleet.loaded &&
    (purpose === "answer" || purpose === "deny") &&
    !allItems.some((item) => item.key === row.key);
  /** The view keys go to, from the menu and the question as the latest key left them. */
  const viewNow = (): View =>
    visitNow.current
      ? helpNow.current
        ? "chat-keys"
        : "chat"
      : helpNow.current
        ? "help"
        : // The composer takes every key its bindings don't as text.
          composingNow.current !== null
          ? "compose"
          : archivingNow.current !== null
            ? "confirm"
            : movingNow.current !== null
              ? "move"
              : menuTarget(menuNow.current) !== undefined
                ? "menu"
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
  /** What the view's keys act on, as the latest key left the selection. */
  const focusNow = () =>
    modeNow.current === "inbox"
      ? (itemNow() ?? undefined)
      : selectable[fleetIndex(selectedNow.current)];
  const onKey = (input: string, key: Key) => {
    if (keyOf(input, key) === PALETTE.keys[0]) {
      // Held, it must not open and close the palette in turn.
      if (key.eventType !== "repeat") PALETTE.run(actions);
      return;
    }
    if (palette.isOpen()) return palette.onInput(input, key);
    if (settings.isOpen()) return settings.onInput(input, key);
    if (moveDialog.isOpen()) return moveDialog.onInput(input, key);
    const next = visitNow.current;
    if (next && next !== visit) {
      if (key.escape) return closeChat();
      if (key.tab) switchedEarly.current = next;
      else if (!key.ctrl && !key.meta) openingText(input);
      return;
    }
    // Typed at a dialog, before the frame without it.
    if (turned()) return;
    if (visit) {
      setStatus(afterKey);
      return controls.current?.onInput(input, key);
    }
    if (key.escape && viewNow() === modeNow.current) {
      const at = now();
      if (at < guardEscapeUntil.current) {
        guardEscapeUntil.current = at + ESCAPE_GUARD_MS;
        return;
      }
    }
    guardEscapeUntil.current = 0;
    // Pressed, but not yet a drag: the key takes its place, and Esc is for the press alone.
    const held = pressed.current !== null && movingNow.current === null;
    pressed.current = null;
    if (held && key.escape) return;
    setStatus(afterKey);
    // A key may move what is under the pointer, which reports nothing until it moves again.
    setHover(null);
    const open = helpNow.current ? null : composingNow.current;
    if (open !== null) {
      const name = keyOf(input, key);
      const binding =
        name === undefined ? undefined : bindingFor("compose", name, open.row, context);
      if (binding !== undefined) return binding.run(actions, open.row, name!, context);
      return setComposing({ ...open, text: edited(open.text, input, key) });
    }
    const focus = focusNow();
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
  };
  useInput((input, key) => {
    if (key.eventType === "release" || (key.escape && key.eventType === "repeat")) return;
    // Cmd with a letter reaches regent in a Kitty-protocol terminal. It is not that letter.
    if (key.super || key.hyper) return;
    for (const each of keysIn(input, key, palette.isOpen())) onKey(...each);
  });
  // A paste is text for the composer, and never a key: pasted `Y` must not allow a call.
  usePaste((pasted) => {
    if (palette.isOpen()) return palette.onPaste(pasted);
    if (settings.isOpen() || moveDialog.isOpen()) return;
    if (visitNow.current && visitNow.current !== visit) return openingText(pasted);
    if (turned()) return;
    if (visit) return controls.current?.onPaste(pasted);
    const open = helpNow.current ? null : composingNow.current;
    if (open !== null) setComposing({ ...open, text: withTyped(open.text, pasted) });
  });

  // The archive's question holds the status line until the next key answers it.
  const held = isLive(movingThread) ? movingThread : null;
  const heldDrop = held && moving ? dropOf(held, moving) : null;
  const shownStatus =
    held && heldDrop && moving
      ? movingStatus(
          moving.pointer === null
            ? describeDrop(fleet, held, heldDrop)
            : `${moving.mode === "reorder" ? "Reorder" : "Reparent"}: ${describeDrop(fleet, held, heldDrop)}  ·  Tab ${otherMode(moving.mode)}  ·  Esc cancel`,
        )
      : archiving === null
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
  const shownComposing =
    composing === null || help ? null : { ...composing, closed: composedClosed(composing) };
  const composerMax = Math.max(1, Math.floor((screenRows - HEADER_LINES - FOOTER_LINES) / 2) - 1);
  const middleRows =
    screenRows - HEADER_LINES - FOOTER_LINES - composerRows(shownComposing, columns, composerMax);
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
    ...(chat ? { open: configured ? preferences.open : "chat" } : {}),
    settings: chat?.save !== undefined,
    hints: preferences.hints,
    everyProject,
    needsYou: shown.threads.some(needsYou),
    lost: lost !== null,
    inbox: shown.attention.length,
    showRead,
    archived,
    outOfSight: outOfSight(),
    outsideProject: home === null,
    ...(moving?.pointer == null ? {} : { dragging: moving.mode }),
    home,
    ...(configFiles ? { configFiles } : {}),
  };
  const withApproval = { ...basic, approvals: details.approvals };
  /** Chat's Thread as the fleet has it now. */
  const visitedNow = ({ thread }: Visit): Selected => ({
    kind: "visited",
    thread: fleet.threads.find((row) => row.id === thread.id) ?? thread,
  });
  const chatContext = (): BindingContext => {
    const conversation = controls.current?.state;
    return { ...basic, ...(conversation ? { conversation } : {}) };
  };
  const palette = usePalette({
    screen: { columns, rows: screenRows },
    read: (): PaletteModel => {
      const on = visitNow.current;
      const view = viewNow();
      const commands = on
        ? // Chat's own commands reach it only once it has drawn.
          paletteCommands(view, visitedNow(on), chatContext())
        : // The item a draft answers may have left the Inbox.
          paletteCommands(view, composingNow.current?.row ?? focusNow(), basic);
      return {
        threads: fleet.threads,
        items: allItems,
        recent,
        current: on?.thread.id ?? null,
        home,
        commands,
      };
    },
    open: (thread) => {
      const problem = enterThread(thread, "open");
      // An attach leaves this screen where it is, with the Thread selected.
      if (problem === null && !visitNow.current) landOn(thread);
      return problem;
    },
    run: (command, from) => {
      command.run(actions);
      if (helpNow.current || settings.isOpen()) behind.current = from;
    },
    dismissed: guardEscape,
  });
  const settings = useSettings({
    screen: { columns, rows: screenRows },
    read: () => preferencesNow.current,
    refresh: () =>
      readSettings() ? null : "config.toml is not valid, so nothing can be saved until you fix it.",
    save: (key, shown, next) => {
      if (!chat?.save) return null;
      const { problem, settings } = chat.save(key, shown, next);
      if (settings) setPreferences(settings);
      setConfigured(settings !== null);
      return problem;
    },
    dismissed: () => {
      if (!backToSearch()) guardEscape();
    },
  });
  const moveDialog = useMoveDialog({
    screen: { columns, rows: screenRows },
    read: (threadId, slot) => planMove(fleet, threadId, slot),
    confirmed: (threadId, slot) => {
      const thread = fleet.threads.find((each) => each.id === threadId);
      if (thread) commitMove(thread, slot);
    },
    cancelled: (problem) => {
      endMove(problem === null ? null : err(`Nothing was moved. ${problem}`));
      guardEscape();
    },
  });
  /** A dialog on the screen covers the view under it. */
  const covered = palette.shown || settings.shown || moveDialog.shown;
  const turned = () => palette.turned() || settings.turned() || moveDialog.turned();

  // A move needs the Daemon and its Thread. Without either, the tree goes back as it was.
  const moveEnded =
    moving === null || (lost === null && held !== null)
      ? null
      : lost !== null
        ? "The Daemon is disconnected."
        : "The Thread is no longer live.";
  const stopMove = useEffectEvent((problem: string) => {
    if (moveDialog.isOpen()) moveDialog.cancel(problem);
    else endMove(err(`Nothing was moved. ${problem}`));
  });
  useEffect(() => {
    if (moveEnded !== null) stopMove(moveEnded);
  }, [moveEnded]);

  // Held on a fold for a while, it opens, so the Thread can go between what is inside.
  const dragLine = moving?.pointer ? moving.pointer.row - 1 - listStart : null;
  const overRow =
    dragLine !== null && dragLine >= 0 && dragLine < listHeight
      ? rows[firstShown + dragLine]
      : undefined;
  const foldUnder =
    overRow === undefined || !overRow.collapsed || heldDrop?.kind !== "slot"
      ? null
      : overRow.kind === "project"
        ? overRow.project
        : overRow.children > 0 && heldDrop.slot.parent === overRow.thread.id
          ? overRow.thread.id
          : null;
  const unfold = useEffectEvent((fold: string) => {
    if (overRow?.kind === "project") setCollapsedProjects((set) => toggled(set, fold, false));
    else setCollapsed((set) => toggled(set, fold, false));
  });
  useEffect(() => {
    if (foldUnder === null) return;
    // @effect-diagnostics-next-line globalTimers:off -- A React effect's timer, cleared on unmount; no Effect runtime runs here.
    const timer = setTimeout(() => unfold(foldUnder), unfoldAfterMs);
    return () => clearTimeout(timer);
  }, [foldUnder, unfoldAfterMs]);

  // Held past an end of the list, the tree scrolls under it.
  const edge = dragLine === null ? 0 : dragLine < 0 ? -1 : dragLine >= listHeight ? 1 : 0;
  const scrollEdge = useEffectEvent(() => scrollBy(edge));
  useEffect(() => {
    if (edge === 0) return;
    // @effect-diagnostics-next-line globalTimers:off -- A React effect's timer, cleared on unmount; no Effect runtime runs here.
    const timer = setInterval(() => scrollEdge(), edgeScrollMs);
    return () => clearInterval(timer);
  }, [edge, edgeScrollMs]);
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
    !covered &&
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

  const hints = hintsFor(view, chosen, context);

  /** What a click or the pointer at a 1-based cell lands on, as the latest key left the menu. */
  type Target =
    | { readonly kind: "palette" }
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
    if (screenRow === screenRows) {
      const { start, end } = paletteHintAt(hints, columns, preferences.hints);
      return column > start && column <= end ? { kind: "palette" } : null;
    }
    if (column > listWidth || helpNow.current || composingNow.current !== null) return null;
    const line = screenRow - 1 - listStart;
    if (line < 0 || line >= listHeight) return null;
    if (inInbox) {
      const key = listed[itemFirstShown + line]?.key;
      return key === null || key === undefined ? null : { kind: "item", key };
    }
    const row = rows[firstShown + line];
    return row === undefined ? null : { kind: "row", row };
  };
  /**
   * Whether the screen's own rows are clicked: not under help, the composer, or the archive's
   * question. The palette's hint is, under all but the last.
   */
  const clickable = () => !helpNow.current && composingNow.current === null && hintClickable();
  const hintClickable = () =>
    !visitNow.current &&
    modeNow.current === mode &&
    movingNow.current === null &&
    menuNow.current?.threadId === menu?.threadId &&
    archivingNow.current === null;
  const clickedAt = (column: number, screenRow: number): Target => {
    if (!hintClickable()) return null;
    const target = targetAt(column, screenRow);
    return target?.kind === "palette" || clickable() ? target : null;
  };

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

  const pointerAt = ({ column, row }: Motion): Pointer => ({
    column: column > listWidth ? null : column,
    row,
  });
  const fleetMouse: MouseHandlers = {
    viewport: { columns, rows: screenRows },
    onWheel: (direction) => {
      if (scrollable() || movingNow.current !== null) scrollBy(WHEEL_ROWS * direction);
    },
    onDrag: (at) => {
      const was = movingNow.current;
      if (was !== null) {
        if (was.pointer !== null) setMoving({ ...was, pointer: pointerAt(at) });
        return;
      }
      const press = pressed.current;
      // Until it is on another row it is still a click, however it shakes.
      if (press === null) return fleetMouse.onMotion?.(at);
      if (press.row === at.row) return;
      pressed.current = null;
      const thread = fleet.threads.find((each) => each.id === press.threadId);
      if (thread) beginMove(thread, pointerAt(at));
    },
    onRelease: (at) => {
      const was = movingNow.current;
      if (was !== null) {
        const thread = fleet.threads.find((each) => each.id === was.threadId);
        if (was.pointer !== null && thread) drop(thread, dropAt(thread, pointerAt(at), was.mode));
        return;
      }
      const press = pressed.current;
      pressed.current = null;
      if (press === null || press.row !== at.row || !clickable()) return;
      const thread = fleet.threads.find((each) => each.id === press.threadId);
      if (!thread) return;
      choose(thread.id);
      // Opening needs the Daemon, as Enter does.
      if (lost === null) visitThread(thread, "click");
    },
    onMotion: ({ column, row: screenRow }) => {
      // No button is held, so a release was lost, as when it came outside the window.
      pressed.current = null;
      if (movingNow.current?.pointer != null) endMove(null);
      const target = clickedAt(column, screenRow);
      const over: HoverTarget | null =
        target === null
          ? null
          : target.kind === "menu"
            ? target.hit.index === null
              ? null
              : { kind: "menu", box: target.hit.box, index: target.hit.index }
            : target.kind === "tab" || target.kind === "palette"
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
      pressed.current = null;
      if (movingNow.current !== null) {
        // Another press while one is held: the release was lost, or the user wants out.
        if (movingNow.current.pointer !== null) endMove(null);
        return;
      }
      const target = clickedAt(column, screenRow);
      if (target?.kind === "palette") return button === "left" ? togglePalette() : undefined;
      // While the composer is open, the selection stays on the item it answers.
      if (!clickable()) return;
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
        if (menu === null) selectedBeforeMenu.current = selectedNow.current;
        choose(target.row.thread.id);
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
          pressed.current = { threadId: row.thread.id, row: screenRow };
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
  const lendTerminal = useMouse(() => {
    if (palette.isOpen()) return palette.mouse;
    if (settings.isOpen()) return settings.mouse;
    if (moveDialog.isOpen()) return moveDialog.mouse;
    // A click that closed a dialog does nothing more, before the frame without it.
    if (turned()) return null;
    if (!visit) return visitNow.current ? null : fleetMouse;
    return visitNow.current && visitNow.current !== visit
      ? null
      : (controls.current?.mouse ?? null);
  });

  useProgramStatus(fleet.loaded ? attentionCount : undefined);
  /** The view under a dialog: the theme dims it, and it stays mounted. */
  const framed = (under: ReactElement) =>
    h(
      Box,
      { width: columns, height: screenRows, overflow: "hidden" },
      h(ThemeContext, { key: "under", value: covered ? dimmed : theme }, under),
      palette.view,
      settings.view,
      moveDialog.view,
    );
  if (visit && chat)
    return framed(
      h(Chat, {
        key: visit.serial,
        controls,
        visit,
        typedAhead: () => typedEarly.current === visit,
        now,
        source: chat,
        drafts,
        items: allItems,
        details,
        inbox,
        connected,
        thread: fleet.threads.find((row) => row.id === visit.thread.id),
        reconnect: actions.reconnect,
        close: closeChat,
        runKey: (name) => {
          const on = visitedNow(visit);
          const binding = bindingFor(viewNow(), name, on, chatContext());
          binding?.run(actions, on, name, chatContext());
          return binding !== undefined;
        },
        commands: () => paletteCommands(viewNow(), visitedNow(visit), chatContext()),
        runCommand: (command) => {
          // It was not found by a search, so there is none to go back to.
          behind.current = null;
          command.run(actions);
        },
        openPalette: togglePalette,
        covered,
        reminders: preferences.hints,
        keys: help,
        keysNow: () => helpNow.current,
        status,
        onError: chatError,
      }),
    );

  const paneSplit = pane === null ? null : { at: listWidth, junction: "┴" as const };

  /** The Inbox line under the pointer, by its index among `lines`. */
  const hoveredLine = (lines: ReadonlyArray<{ readonly key: string | null }>) => {
    if (hovered?.kind !== "line") return null;
    const at = lines.findIndex((line) => line.key === hovered.key);
    return at === -1 ? null : at;
  };
  const marks = held && heldDrop ? marksOf(fleet, rows, held, heldDrop, moving?.mode) : null;
  // A line above the top row in sight has no row to underline: the rule above the list is it.
  const ruleMarked =
    !help && !inInbox && marks?.line?.above === firstShown && firstShown < rows.length
      ? listWidth
      : 0;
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
          selected: held || current === undefined ? null : current.thread.id,
          marks,
          hovered: hovered?.kind === "line" ? hovered.key : null,
          columns: listWidth,
          now: clock,
          glyphs,
          notice: noticeLines({ loaded: fleet.loaded, lost, rows: rows.length, project }),
          dimmed: lost !== null,
          listRef: list,
        });

  return framed(
    h(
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
          marked: ruleMarked,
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
        shownComposing === null
          ? null
          : h(Composer, {
              composing: shownComposing,
              columns,
              maxLines: composerMax,
              split: paneSplit,
            }),
        h(Rule, { width: columns, split: shownComposing === null ? paneSplit : null }),
        h(Footer, {
          hints,
          columns,
          reminders: preferences.hints,
          hovered: hovered?.kind === "palette",
        }),
      ),
      boxes === null
        ? null
        : h(MenuView, {
            boxes,
            hovered: hovered?.kind === "menu" ? { box: hovered.box, index: hovered.index } : null,
          }),
    ),
  );
};
