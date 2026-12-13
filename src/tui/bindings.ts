/**
 * The TUI's one binding table (spec `docs/research/tui-redesign.md`, Key bindings and footer). Key
 * handling dispatches through it, the footer reads its hints from it, and help its entries.
 */
import type { Key } from "ink";
import { isInPlay, isLive, isSettled } from "../fleet/scope.ts";
import { type ComposePurpose, replyPurpose } from "./composer.ts";
import type { FleetThread, SettledRow, ThreadRow } from "./fleetModel.ts";
import { approvalOf, type InboxDetails, type InboxRow, unreadMessage } from "./inbox.ts";
import type { ApprovalChoice } from "./inboxSource.ts";
import type { MenuKey } from "./menu.ts";
import type { Role } from "./theme.ts";

/**
 * A key: a named key, or one typed character. Every name is longer than one character, so the two
 * never collide.
 */
export type KeyName =
  | "return"
  | "escape"
  | "up"
  | "down"
  | "left"
  | "right"
  | "space"
  | "tab"
  | "pageup"
  | "pagedown"
  | "home"
  | "end"
  | "ctrl+c"
  | (string & {});

/** Shift distinguishes allow once from allow for the session. A stale
 * repeat or a modifier from an editor shortcut must never answer a prompt. */
export const deliberatePress = (key: Key) =>
  !key.ctrl &&
  !key.meta &&
  !key.super &&
  !key.hyper &&
  key.eventType !== "repeat" &&
  key.eventType !== "release";

/**
 * The key Ink reports. Text of more than one character, as a paste delivers, is no key: pasted
 * `return` must not open a Thread.
 */
export const keyOf = (input: string, key: Key): KeyName | undefined => {
  if (key.ctrl && input === "c") return "ctrl+c";
  if ((input === "y" || input === "Y" || input === "d" || key.return) && !deliberatePress(key))
    return;
  // A newline key, which nothing but Chat has a use for. It must never send.
  if (key.return) return key.shift ? undefined : "return";
  if (key.escape) return "escape";
  if (key.tab && !key.shift) return "tab";
  if (key.upArrow) return "up";
  if (key.downArrow) return "down";
  if (key.leftArrow) return "left";
  if (key.rightArrow) return "right";
  if (key.pageUp) return "pageup";
  if (key.pageDown) return "pagedown";
  if (key.home) return "home";
  if (key.end) return "end";
  if (input === " ") return "space";
  return [...input].length === 1 ? input : undefined;
};

/**
 * The view a binding belongs to: the fleet, the Inbox (#547), the help overlay over either, the
 * Inbox's composer (#548), which takes every other key as text, the Fleet's context menu (#782),
 * or the status line's question before an archive.
 */
export type View = "fleet" | "inbox" | "help" | "compose" | "menu" | "confirm";

/** The row the selection is on in the Fleet view: a Thread, or a settled fold line. */
export type FleetSelected = ThreadRow | SettledRow;

/** The row the selection is on: the Fleet view's, or in the Inbox an item. */
export type Selected = FleetSelected | InboxRow;

/** Where a key scrolls the Fleet's tree to: a page up or down, or an end. */
export type ScrollTo = "pageup" | "pagedown" | "home" | "end";

/** What a binding can do to the app. */
export interface FleetActions {
  readonly quit: () => void;
  /** Moves the selection by `by` selectable rows. */
  readonly move: (by: number) => void;
  /** Scrolls the Fleet's tree and leaves the selection (#868). */
  readonly scroll: (to: ScrollTo) => void;
  readonly showSelection: () => void;
  readonly toggleArchived: () => void;
  readonly toggleScope: () => void;
  readonly select: (key: string) => void;
  /** Collapses a Thread's subtree, or with false expands it. */
  readonly foldThread: (row: ThreadRow, collapse: boolean) => void;
  /** Collapses a settled fold line, or with false expands it. */
  readonly foldSettled: (row: SettledRow, collapse: boolean) => void;
  readonly open: (thread: FleetThread | null) => void;
  readonly chat: (thread: FleetThread) => void;
  readonly native: (thread: FleetThread) => void;
  readonly peek: (thread: FleetThread) => void;
  readonly settle: (thread: FleetThread) => void;
  readonly unsettle: (thread: FleetThread) => void;
  /** Cancels the Thread's oldest pending wait (`c`, #718). */
  readonly cancelWait: (thread: FleetThread) => void;
  /** Refreshes the pull requests of the Thread's workspace now: its menu's item (#798). */
  readonly refreshPullRequests: (thread: FleetThread) => void;
  /** Refreshes the pull requests of every workspace in the Fleet's scope now (`R`, #803). */
  readonly refreshShownPullRequests: () => void;
  /** Opens the context menu beside the selected Thread's row (`m`, #782). */
  readonly openMenu: (thread: FleetThread) => void;
  /** Moves through the open menu, or runs its item. */
  readonly menuKey: (key: MenuKey) => void;
  readonly closeMenu: () => void;
  /** Asks on the status line before archiving the Thread (`X`, #782). */
  readonly askArchive: (thread: FleetThread) => void;
  /** Answers the status line's question: true archives, false keeps the Thread. */
  readonly answerArchive: (archive: boolean) => void;
  /** Opens the help overlay, or closes it. */
  readonly toggleHelp: () => void;
  /** Scrolls the help overlay by `by` lines. */
  readonly scrollHelp: (by: number) => void;
  /** Selects the next Thread that needs you, or with -1 the previous, unfolding what hides it. */
  readonly nextNeedingYou: (by: 1 | -1) => void;
  /** Selects the first row, or with true the last. */
  readonly selectEnd: (end: "first" | "last") => void;
  /** Tries the lost Daemon again now. */
  readonly reconnect: () => void;
  /** Shows the Inbox, at the Thread's oldest item when it has one. */
  readonly showInbox: (thread: FleetThread | null) => void;
  readonly showFleet: () => void;
  /** Marks the Message read (`x`). */
  readonly markRead: (row: InboxRow) => void;
  /** Shows the Messages you have read in the Inbox, or hides them (`a`). */
  readonly toggleRead: () => void;
  /** Allows the row's approval, once or for the session (`y`, `Y`). */
  readonly answerApproval: (row: InboxRow, choice: ApprovalChoice) => void;
  /** Opens the composer on the row: a reply, an answer, a Message, or a denial's reason. */
  readonly compose: (row: InboxRow, purpose: ComposePurpose) => void;
  /** Resets the row's Thread's spent Wake budget (`b`). */
  readonly resetBudget: (row: InboxRow) => void;
  /** Sends what the composer holds (`⏎`). */
  readonly send: () => void;
  /** Closes the composer, sending nothing (`Esc`). */
  readonly cancelCompose: () => void;
}

/** What a binding may depend on beside the selected row. */
export interface BindingContext {
  /** Allow shortcuts require the selected approval's details. Denial still works without them. */
  readonly approvals?: InboxDetails["approvals"];
  readonly open?: "chat" | "attach" | "peek";
  /** Every project is shown, not only the TUI's own. */
  readonly everyProject: boolean;
  /** A Thread shown has open attention items. */
  readonly needsYou: boolean;
  /** The fleet stream ended, and the feed is trying the Daemon again. */
  readonly lost: boolean;
  /** The open attention items in scope: the Inbox's count. */
  readonly inbox: number;
  /** The Inbox shows the Messages you have read. */
  readonly showRead: boolean;
  /** The Fleet's tree is scrolled off the selected row (#868). */
  readonly outOfSight?: boolean;
}

/** A label, fixed or read from the selection and the view's state. */
type Label = string | ((selected: Selected | undefined, context: BindingContext) => string);

/** The help overlay's groups, in its order. */
export const HELP_GROUPS = ["Move", "Act on the selected Thread", "Menu", "View", "Inbox"] as const;

/** A group of the help overlay. */
export type HelpGroup = (typeof HELP_GROUPS)[number];

/** A binding's line in the help overlay. */
export interface HelpEntry {
  readonly group: HelpGroup;
  /** The keys as help shows them: every key the binding takes, not only the hinted ones. */
  readonly keys: string;
  readonly text: string;
}

export interface Binding {
  readonly keys: ReadonlyArray<KeyName>;
  /** The keys as its hint shows them. */
  readonly hint: string;
  readonly label: Label;
  readonly short?: Label;
  /** The label the Inbox's pane lists it with, after the item, when it differs. */
  readonly itemLabel?: Label;
  /** The spec's priority: 0 is highest, and the footer drops the lowest first. None: not hinted. */
  readonly priority?: number;
  /** Whether the footer hints it for the selected row. Without it, whenever it runs. */
  readonly shown?: (selected: Selected | undefined, context: BindingContext) => boolean;
  /** Its line in the help overlay. Without it, it shares the line of a binding on the same key. */
  readonly help?: HelpEntry;
  /** The view it belongs to, or the views. */
  readonly view: View | ReadonlyArray<View>;
  /** It acts on the selected item's kind, so the Inbox's pane lists it with the item. */
  readonly forItem?: boolean;
  /**
   * What it does while the Daemon is lost. `hint`: it runs and is hinted, as the spec's lost
   * footer offers only `r` and `q`. `run`: it needs no Daemon, so it runs, unhinted. Without it,
   * it needs the Daemon, and waits for it.
   */
  readonly whileLost?: "hint" | "run";
  /** It acts on the selected row, so in the Fleet it runs only while that is in sight (#868). */
  readonly onSelection?: boolean;
  readonly when: (selected: Selected | undefined, context: BindingContext) => boolean;
  readonly run: (actions: FleetActions, selected: Selected | undefined, key: KeyName) => void;
}

const always = () => true;

/** ↑ and k go back a row or line, ↓ and j forward. */
const UP_DOWN: ReadonlyArray<KeyName> = ["up", "k", "down", "j"];
const direction = (key: KeyName) => (key === "up" || key === "k" ? -1 : 1);

const isThread = (selected: Selected | undefined): selected is ThreadRow =>
  selected?.kind === "thread";

const isSettledRow = (selected: Selected | undefined): selected is SettledRow =>
  selected?.kind === "settled";

const isItem = (selected: Selected | undefined): selected is InboxRow => selected?.kind === "item";

/** An Inbox item of a kind, as `y`, `d`, and `b` act on. */
const isItemOf =
  (what: InboxRow["what"]) =>
  (selected: Selected | undefined): selected is InboxRow =>
    isItem(selected) && selected.what === what && selected.item !== null;

/** An approval the Daemon named, which `y`, `Y`, and `d` answer. */
const isApproval = (selected: Selected | undefined): selected is InboxRow =>
  isItemOf("approval")(selected) && selected.approvalId !== null;

const canAllow = (selected: Selected | undefined, context: BindingContext) =>
  isApproval(selected) && Boolean(approvalOf(selected, context.approvals));

const chatHint = (selected: Selected | undefined, context: BindingContext) =>
  isApproval(selected) && !canAllow(selected, context) ? "review" : "chat";

/**
 * An item `r` acts on: a question it answers, a Message it replies to, or any other item about a
 * Thread, which it messages. An approval is answered with `y`, `Y`, or `d` instead.
 */
const repliable = (selected: Selected | undefined): selected is InboxRow =>
  isItem(selected) &&
  selected.threadId !== null &&
  selected.what !== "approval" &&
  (selected.what !== "question" || selected.questionId !== null);

/** An Inbox item about a Thread the fleet shows, so `o` and `v` can reach it. */
const onItsThread = (
  selected: Selected | undefined,
): selected is InboxRow & { readonly thread: FleetThread } =>
  isItem(selected) && selected.thread !== null;

/** A Thread with a pending wait, which `c` cancels. */
const hasWait = (selected: Selected | undefined): selected is ThreadRow =>
  isThread(selected) && (selected.thread.waits?.length ?? 0) > 0;

const inPlayRow = (selected: Selected | undefined) =>
  isThread(selected) && isInPlay(selected.thread);

/** A row with something under it to fold: a Thread's subtree, or a fold line's settled Threads. */
const hasChildren = (selected: Selected | undefined) =>
  selected !== undefined &&
  (selected.kind === "settled" || (selected.kind === "thread" && selected.children > 0));

/** A binding for the selected Thread. */
const onThread = (
  binding: Omit<Binding, "when" | "run"> & {
    readonly run: (actions: FleetActions, row: ThreadRow, key: KeyName) => void;
  },
): Binding => ({
  ...binding,
  onSelection: true,
  when: isThread,
  run: (actions, selected, key) => {
    if (isThread(selected)) binding.run(actions, selected, key);
  },
});

/** ← and h fold, or go to the parent; → and l unfold; space toggles. */
const fold = (actions: FleetActions, selected: Selected | undefined, key: KeyName) => {
  if (selected === undefined || selected.kind === "item") return;
  const left = key === "left" || key === "h";
  const right = key === "right" || key === "l";
  if (selected.kind === "settled") {
    if (left) {
      if (!selected.collapsed) return actions.foldSettled(selected, true);
      if (selected.parent !== null) actions.select(selected.parent);
      return;
    }
    if (right) return actions.foldSettled(selected, false);
    return actions.foldSettled(selected, !selected.collapsed);
  }
  if (left) {
    if (selected.children > 0 && !selected.collapsed) return actions.foldThread(selected, true);
    if (selected.thread.parent !== null) actions.select(selected.thread.parent);
    return;
  }
  if (right) {
    if (selected.collapsed) actions.foldThread(selected, false);
    return;
  }
  if (selected.children > 0) actions.foldThread(selected, !selected.collapsed);
};

/** What a key that acts on the selected row does while that is scrolled out of sight (#868). */
const SHOW_SELECTION: Binding = {
  keys: ["return"],
  hint: "⏎",
  label: "show selection",
  short: "show",
  priority: 0,
  view: "fleet",
  whileLost: "run",
  when: (selected, { outOfSight }) => outOfSight === true && selected !== undefined,
  run: (actions) => actions.showSelection(),
};

/** In the footer's order. Dispatch takes the first binding that matches. */
export const BINDINGS: ReadonlyArray<Binding> = [
  SHOW_SELECTION,
  onThread({
    keys: ["return"],
    hint: "⏎",
    label: (selected, context) =>
      context.open === "chat"
        ? "chat"
        : context.open === "peek"
          ? "peek"
          : isThread(selected) && selected.thread.mode === "attached"
            ? "focus"
            : "open",
    priority: 0,
    help: { group: "Act on the selected Thread", keys: "⏎", text: "open Thread (Chat by default)" },
    view: "fleet",
    run: (actions, row) => actions.open(row.thread),
  }),
  {
    keys: ["return"],
    hint: "⏎",
    label: (selected) =>
      isSettledRow(selected) && !selected.collapsed ? "hide settled" : "show settled",
    short: (selected) => (isSettledRow(selected) && !selected.collapsed ? "hide" : "show"),
    priority: 0,
    view: "fleet",
    whileLost: "run",
    onSelection: true,
    when: isSettledRow,
    run: (actions, selected) => {
      if (isSettledRow(selected)) actions.foldSettled(selected, !selected.collapsed);
    },
  },
  {
    keys: ["i", "tab"],
    hint: "i",
    label: (_selected, { inbox }) => `inbox ${inbox}`,
    priority: 0,
    shown: (_selected, { inbox }) => inbox > 0,
    help: { group: "Inbox", keys: "i Tab", text: "fleet ⇄ inbox" },
    view: "fleet",
    whileLost: "run",
    when: always,
    run: (actions, selected) => actions.showInbox(isThread(selected) ? selected.thread : null),
  },
  onThread({
    keys: ["o"],
    hint: "o",
    label: "attach",
    priority: 2,
    shown: (_, context) => context.open !== undefined && context.open !== "attach",
    help: { group: "Act on the selected Thread", keys: "o", text: "attach or focus native TUI" },
    view: "fleet",
    run: (actions, row) => actions.native(row.thread),
  }),
  {
    keys: ["C"],
    hint: "C",
    label: chatHint,
    priority: 1,
    help: { group: "Act on the selected Thread", keys: "C", text: "Chat here, Esc to return" },
    view: ["fleet", "inbox"],
    onSelection: true,
    when: (selected) => isThread(selected) || onItsThread(selected),
    shown: (_, context) => context.open !== undefined && context.open !== "chat",
    run: (actions, selected) => {
      if (isThread(selected) || onItsThread(selected)) actions.chat(selected.thread);
    },
  },
  onThread({
    keys: ["v"],
    hint: "v",
    label: "peek",
    priority: 1,
    help: { group: "Act on the selected Thread", keys: "v", text: "peek at its live turns" },
    view: "fleet",
    run: (actions, row) => actions.peek(row.thread),
  }),
  onThread({
    keys: ["s"],
    hint: "s",
    label: "settle",
    priority: 2,
    shown: inPlayRow,
    help: {
      group: "Act on the selected Thread",
      keys: "s",
      text: "settle; select the next in play",
    },
    view: "fleet",
    run: (actions, row) => actions.settle(row.thread),
  }),
  onThread({
    keys: ["u"],
    hint: "u",
    label: "unsettle",
    priority: 1,
    shown: (selected) => isThread(selected) && isSettled(selected.thread),
    help: { group: "Act on the selected Thread", keys: "u", text: "unsettle" },
    view: "fleet",
    run: (actions, row) => actions.unsettle(row.thread),
  }),
  {
    keys: ["c"],
    hint: "c",
    label: "cancel wait",
    short: "cancel",
    priority: 2,
    help: { group: "Act on the selected Thread", keys: "c", text: "cancel its oldest wait" },
    view: "fleet",
    onSelection: true,
    when: hasWait,
    run: (actions, selected) => {
      if (hasWait(selected)) actions.cancelWait(selected.thread);
    },
  },
  onThread({
    keys: ["m"],
    hint: "m",
    label: "menu",
    help: {
      group: "Act on the selected Thread",
      keys: "m",
      text: "menu (or right-click a row)",
    },
    view: "fleet",
    run: (actions, row) => actions.openMenu(row.thread),
  }),
  {
    keys: ["X"],
    hint: "X",
    label: "archive",
    help: { group: "Act on the selected Thread", keys: "X", text: "archive, once you confirm" },
    view: "fleet",
    onSelection: true,
    when: (selected) => isThread(selected) && isLive(selected.thread),
    run: (actions, selected) => {
      if (isThread(selected)) actions.askArchive(selected.thread);
    },
  },
  {
    keys: UP_DOWN,
    hint: "↑↓",
    label: "move",
    help: { group: "Menu", keys: "↑↓ jk", text: "previous / next item" },
    view: "menu",
    whileLost: "run",
    when: always,
    run: (actions, _selected, key) => actions.menuKey(direction(key) < 0 ? "up" : "down"),
  },
  {
    keys: ["return"],
    hint: "⏎",
    label: "choose",
    priority: 0,
    help: { group: "Menu", keys: "⏎", text: "run it, as a click does" },
    view: "menu",
    when: always,
    run: (actions) => actions.menuKey("choose"),
  },
  {
    keys: ["right", "l"],
    hint: "→",
    label: "open in",
    priority: 1,
    help: { group: "Menu", keys: "→ ←", text: "open / close Open in ▸" },
    view: "menu",
    whileLost: "run",
    when: always,
    run: (actions) => actions.menuKey("into"),
  },
  {
    keys: ["left", "h"],
    hint: "←",
    label: "back",
    view: "menu",
    whileLost: "run",
    when: always,
    run: (actions) => actions.menuKey("back"),
  },
  {
    keys: ["escape", "q", "m"],
    hint: "Esc",
    label: "close",
    priority: 0,
    help: { group: "Menu", keys: "Esc", text: "close it, or click outside" },
    view: "menu",
    whileLost: "hint",
    when: always,
    run: (actions) => actions.closeMenu(),
  },
  {
    keys: ["y"],
    hint: "y",
    label: "archive",
    priority: 0,
    view: "confirm",
    when: always,
    run: (actions) => actions.answerArchive(true),
  },
  {
    keys: ["n", "escape"],
    hint: "n",
    label: "keep it",
    priority: 0,
    view: "confirm",
    whileLost: "hint",
    when: always,
    run: (actions) => actions.answerArchive(false),
  },
  {
    keys: ["ctrl+c"],
    hint: "q",
    label: "quit",
    view: ["menu", "confirm"],
    whileLost: "run",
    when: always,
    run: (actions) => actions.quit(),
  },
  {
    keys: UP_DOWN,
    hint: "↑↓",
    label: "move",
    help: { group: "Move", keys: "↑↓ jk", text: "previous / next row" },
    view: ["fleet", "inbox"],
    whileLost: "run",
    when: always,
    run: (actions, _selected, key) => actions.move(direction(key)),
  },
  {
    keys: ["left", "h", "right", "l", "space"],
    hint: "←→",
    label: "fold",
    priority: 4,
    shown: hasChildren,
    help: { group: "Move", keys: "←→ hl", text: "fold / unfold, or to parent" },
    view: "fleet",
    whileLost: "run",
    onSelection: true,
    when: (selected) => selected !== undefined,
    run: fold,
  },
  {
    keys: ["n", "N"],
    hint: "n",
    label: "next needing you",
    short: "next !",
    priority: 1,
    shown: (_selected, { needsYou }) => needsYou,
    help: { group: "Move", keys: "n  N", text: "next / previous that needs you" },
    view: "fleet",
    whileLost: "run",
    when: always,
    run: (actions, _selected, key) => actions.nextNeedingYou(key === "N" ? -1 : 1),
  },
  {
    keys: ["g", "G"],
    hint: "g",
    label: "first row",
    help: { group: "Move", keys: "g  G", text: "first / last row" },
    view: ["fleet", "inbox"],
    whileLost: "run",
    when: always,
    run: (actions, _selected, key) => actions.selectEnd(key === "G" ? "last" : "first"),
  },
  {
    keys: ["pageup", "pagedown"],
    hint: "PgDn",
    label: "scroll",
    help: { group: "Move", keys: "Pg↑↓", text: "scroll a page, or use the wheel" },
    view: "fleet",
    whileLost: "run",
    when: always,
    run: (actions, _selected, key) => actions.scroll(key === "pageup" ? "pageup" : "pagedown"),
  },
  {
    keys: ["home", "end"],
    hint: "End",
    label: "scroll to an end",
    help: { group: "Move", keys: "Home", text: "scroll to top, End to bottom" },
    view: "fleet",
    whileLost: "run",
    when: always,
    run: (actions, _selected, key) => actions.scroll(key === "home" ? "home" : "end"),
  },
  {
    keys: ["p"],
    hint: "p",
    label: (_selected, { everyProject }) => (everyProject ? "this project" : "all projects"),
    short: "scope",
    priority: 5,
    help: { group: "View", keys: "p", text: "this project / all projects" },
    view: "fleet",
    whileLost: "run",
    when: always,
    run: (actions) => actions.toggleScope(),
  },
  {
    keys: ["a"],
    hint: "a",
    label: "archived",
    priority: 6,
    help: { group: "View", keys: "a", text: "show archived Threads" },
    view: "fleet",
    when: always,
    run: (actions) => actions.toggleArchived(),
  },
  {
    keys: ["R"],
    hint: "R",
    label: "refresh PRs",
    short: "refresh",
    // The first hint a narrow footer drops.
    priority: 7,
    help: { group: "View", keys: "R", text: "refresh pull requests in view" },
    view: "fleet",
    when: always,
    run: (actions) => actions.refreshShownPullRequests(),
  },
  {
    keys: ["y"],
    hint: "y",
    label: "allow",
    priority: 1,
    help: { group: "Inbox", keys: "y  Y", text: "allow / for the session" },
    view: "inbox",
    forItem: true,
    when: canAllow,
    run: (actions, selected) => {
      if (isApproval(selected))
        actions.answerApproval(selected, { decision: "allow", scope: "once" });
    },
  },
  {
    keys: ["Y"],
    hint: "Y",
    label: "allow for session",
    short: "session",
    itemLabel: "for session",
    priority: 1,
    view: "inbox",
    forItem: true,
    when: canAllow,
    run: (actions, selected) => {
      if (isApproval(selected)) {
        actions.answerApproval(selected, { decision: "allow", scope: "session" });
      }
    },
  },
  {
    // Never `n`, so "next" muscle memory can't deny a tool call.
    keys: ["d"],
    hint: "d",
    label: "deny",
    priority: 1,
    help: { group: "Inbox", keys: "d", text: "deny, with a reason" },
    view: "inbox",
    forItem: true,
    when: isApproval,
    run: (actions, selected) => {
      if (isApproval(selected)) actions.compose(selected, "deny");
    },
  },
  {
    keys: ["r"],
    hint: "r",
    label: (selected) => {
      const purpose = isItem(selected) ? replyPurpose(selected) : "message";
      return purpose === "message" ? "message Thread" : purpose;
    },
    short: (selected) => (isItem(selected) ? replyPurpose(selected) : "message"),
    priority: 1,
    help: { group: "Inbox", keys: "r", text: "reply, or answer" },
    view: "inbox",
    forItem: true,
    when: repliable,
    run: (actions, selected) => {
      if (repliable(selected)) actions.compose(selected, replyPurpose(selected));
    },
  },
  {
    keys: ["x"],
    hint: "x",
    label: "mark read",
    short: "read",
    priority: 1,
    help: { group: "Inbox", keys: "x", text: "mark a Message read" },
    view: "inbox",
    forItem: true,
    when: (selected) => isItem(selected) && unreadMessage(selected),
    run: (actions, selected) => {
      if (isItem(selected)) actions.markRead(selected);
    },
  },
  {
    keys: ["b"],
    hint: "b",
    label: "reset budget",
    short: "reset",
    priority: 1,
    help: { group: "Inbox", keys: "b", text: "reset the Wake budget" },
    view: "inbox",
    forItem: true,
    when: (selected) => isItemOf("budget")(selected) && selected.threadId !== null,
    run: (actions, selected) => {
      if (isItem(selected)) actions.resetBudget(selected);
    },
  },
  {
    keys: ["v"],
    hint: "v",
    label: "peek",
    priority: 1,
    view: "inbox",
    forItem: true,
    shown: (selected) => isItem(selected) && selected.group === "problems",
    when: onItsThread,
    run: (actions, selected) => {
      if (onItsThread(selected)) actions.peek(selected.thread);
    },
  },
  {
    keys: ["return"],
    hint: "⏎",
    label: (selected, context) =>
      context.open === "chat" ? chatHint(selected, context) : (context.open ?? "open"),
    shown: (selected, context) => onItsThread(selected) && context.open !== undefined,
    priority: 0,
    help: { group: "Inbox", keys: "⏎", text: "open the item's Thread" },
    view: "inbox",
    when: isItem,
    run: (actions, selected) => {
      if (isItem(selected)) actions.open(selected.thread);
    },
  },
  {
    keys: ["o"],
    hint: "o",
    label: (_, context) => (context.open ? "attach" : "open Thread"),
    short: "open",
    priority: 2,
    help: { group: "Inbox", keys: "o", text: "attach to its native TUI" },
    view: "inbox",
    when: onItsThread,
    run: (actions, selected) => {
      if (onItsThread(selected)) actions.native(selected.thread);
    },
  },
  {
    keys: ["i", "tab"],
    hint: "i",
    label: "fleet",
    priority: 0,
    view: "inbox",
    whileLost: "run",
    when: always,
    run: (actions) => actions.showFleet(),
  },
  {
    keys: ["a"],
    hint: "a",
    label: (_selected, { showRead }) => (showRead ? "hide read" : "read Messages"),
    short: (_selected, { showRead }) => (showRead ? "hide read" : "read"),
    priority: 6,
    help: { group: "Inbox", keys: "a", text: "show read Messages" },
    view: "inbox",
    when: always,
    run: (actions) => actions.toggleRead(),
  },
  {
    keys: ["r"],
    hint: "r",
    label: "reconnect now",
    priority: 0,
    help: { group: "View", keys: "r", text: "reconnect to a lost Daemon now" },
    view: ["fleet", "inbox"],
    whileLost: "hint",
    when: (_selected, { lost }) => lost,
    run: (actions) => actions.reconnect(),
  },
  {
    // Reserved: the footer pins `? help` at its right edge rather than fitting it as a hint.
    keys: ["?"],
    hint: "?",
    label: "help",
    help: { group: "View", keys: "?", text: "this help" },
    view: ["fleet", "inbox"],
    whileLost: "run",
    when: always,
    run: (actions) => actions.toggleHelp(),
  },
  {
    keys: ["q", "escape", "ctrl+c"],
    hint: "q",
    label: "quit",
    priority: 3,
    help: { group: "View", keys: "q Esc", text: "quit" },
    view: ["fleet", "inbox"],
    whileLost: "hint",
    when: always,
    run: (actions) => actions.quit(),
  },
  {
    keys: ["return"],
    hint: "⏎",
    label: "send",
    priority: 0,
    view: "compose",
    when: always,
    run: (actions) => actions.send(),
  },
  {
    keys: ["escape"],
    hint: "Esc",
    label: "cancel",
    priority: 0,
    view: "compose",
    whileLost: "hint",
    when: always,
    run: (actions) => actions.cancelCompose(),
  },
  {
    keys: ["ctrl+c"],
    hint: "q",
    label: "quit",
    view: "compose",
    whileLost: "run",
    when: always,
    run: (actions) => actions.quit(),
  },
  {
    keys: ["escape", "?"],
    hint: "Esc",
    label: "close help",
    priority: 0,
    view: "help",
    whileLost: "run",
    when: always,
    run: (actions) => actions.toggleHelp(),
  },
  {
    keys: UP_DOWN,
    hint: "↑↓",
    label: "scroll",
    view: "help",
    whileLost: "run",
    when: always,
    run: (actions, _selected, key) => actions.scrollHelp(direction(key)),
  },
  {
    keys: ["q", "ctrl+c"],
    hint: "q",
    label: "quit",
    view: "help",
    whileLost: "run",
    when: always,
    run: (actions) => actions.quit(),
  },
];

const inView = (binding: Binding, view: View) =>
  typeof binding.view === "string" ? binding.view === view : binding.view.includes(view);

/** Whether a binding applies in a view, with the selection where it is. */
const applies = (
  binding: Binding,
  view: View,
  selected: Selected | undefined,
  context: BindingContext,
) =>
  inView(binding, view) &&
  (binding.whileLost !== undefined || !context.lost) &&
  binding.when(selected, context);

/** The binding a key runs in a view, with the selection where it is. */
export const bindingFor = (
  view: View,
  key: KeyName,
  selected: Selected | undefined,
  context: BindingContext,
): Binding | undefined => {
  const found = BINDINGS.find(
    (binding) => binding.keys.includes(key) && applies(binding, view, selected, context),
  );
  const hidden = view === "fleet" && context.outOfSight === true && found?.onSelection === true;
  return hidden ? SHOW_SELECTION : found;
};

/** Runs the key's binding, if one applies. */
export const dispatch = (
  view: View,
  key: KeyName | undefined,
  actions: FleetActions,
  selected: Selected | undefined,
  context: BindingContext,
): void => {
  if (key === undefined) return;
  bindingFor(view, key, selected, context)?.run(actions, selected, key);
};

/** A key hint as the footer fits it: the key, its label and short label, and its priority. */
export interface Hint {
  readonly key: string;
  readonly label: string;
  readonly short?: string;
  /** 0 is highest; the footer drops the lowest first. */
  readonly priority: number;
  /** The key's role, accent unless it says otherwise. */
  readonly keyRole?: Role;
  /** It acts on the selected Inbox item's kind, so the pane lists it with the item. */
  readonly forItem?: boolean;
  /** The label the pane lists it with, when it differs from `label`. */
  readonly itemLabel?: string;
}

const labelOf = (label: Label, selected: Selected | undefined, context: BindingContext) =>
  typeof label === "string" ? label : label(selected, context);

/**
 * The hints a view shows for the selected row, in table order. A binding whose key another one
 * takes first is not hinted.
 */
export const hintsFor = (
  view: View,
  selected: Selected | undefined,
  context: BindingContext,
): ReadonlyArray<Hint> =>
  BINDINGS.filter(
    (binding) =>
      binding.priority !== undefined &&
      bindingFor(view, binding.keys[0]!, selected, context) === binding &&
      (!context.lost || binding.whileLost === "hint") &&
      (binding.shown?.(selected, context) ?? true),
  ).map((binding) => ({
    key: binding.hint,
    label: labelOf(binding.label, selected, context),
    ...(binding.short === undefined ? {} : { short: labelOf(binding.short, selected, context) }),
    priority: binding.priority!,
    ...(binding.forItem === true ? { forItem: true } : {}),
    ...(binding.itemLabel === undefined
      ? {}
      : { itemLabel: labelOf(binding.itemLabel, selected, context) }),
  }));

/** The help overlay's lines: every binding's, the Fleet's and the Inbox's, in table order. */
export const helpEntries = (): ReadonlyArray<HelpEntry> =>
  BINDINGS.flatMap((binding) => (binding.help === undefined ? [] : [binding.help]));
