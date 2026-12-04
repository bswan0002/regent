/**
 * The TUI's one binding table (spec `docs/research/tui-redesign.md`, Key bindings and footer). Key
 * handling dispatches through it, the footer reads its hints from it, and help its entries.
 */
import type { Key } from "ink";
import { hiddenAsSettled } from "../threads/operations.ts";
import type { FleetThread, SettledRow, ThreadRow } from "./fleetModel.ts";
import { type InboxRow, unreadMessage } from "./inbox.ts";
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
  | "ctrl+c"
  | (string & {});

/**
 * The key Ink reports. Text of more than one character, as a paste delivers, is no key: pasted
 * `return` must not open a Thread.
 */
export const keyOf = (input: string, key: Key): KeyName | undefined => {
  if (key.ctrl && input === "c") return "ctrl+c";
  if (key.return) return "return";
  if (key.escape) return "escape";
  if (key.tab && !key.shift) return "tab";
  if (key.upArrow) return "up";
  if (key.downArrow) return "down";
  if (key.leftArrow) return "left";
  if (key.rightArrow) return "right";
  if (input === " ") return "space";
  return [...input].length === 1 ? input : undefined;
};

/** The view a binding belongs to: the fleet, the Inbox (#547), or the help overlay over either. */
export type View = "fleet" | "inbox" | "help";

/** The row the selection is on in the Fleet view: a Thread, or a settled fold line. */
export type FleetSelected = ThreadRow | SettledRow;

/** The row the selection is on: the Fleet view's, or in the Inbox an item. */
export type Selected = FleetSelected | InboxRow;

/** What a binding can do to the app. */
export interface FleetActions {
  readonly quit: () => void;
  /** Moves the selection by `by` selectable rows. */
  readonly move: (by: number) => void;
  readonly toggleArchived: () => void;
  readonly toggleScope: () => void;
  readonly select: (key: string) => void;
  /** Collapses a Thread's subtree, or with false expands it. */
  readonly foldThread: (row: ThreadRow, collapse: boolean) => void;
  /** Collapses a settled fold line, or with false expands it. */
  readonly foldSettled: (row: SettledRow, collapse: boolean) => void;
  readonly open: (thread: FleetThread) => void;
  readonly peek: (thread: FleetThread) => void;
  readonly settle: (thread: FleetThread) => void;
  readonly unsettle: (thread: FleetThread) => void;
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
}

/** What a binding may depend on beside the selected row. */
export interface BindingContext {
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
}

/** A label, fixed or read from the selection and the view's state. */
type Label = string | ((selected: Selected | undefined, context: BindingContext) => string);

/** The help overlay's groups, in its order. */
export const HELP_GROUPS = ["Move", "Act on the selected Thread", "View", "Inbox"] as const;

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
  readonly when: (selected: Selected | undefined, context: BindingContext) => boolean;
  readonly run: (actions: FleetActions, selected: Selected | undefined, key: KeyName) => void;
}

const always = () => true;

/** ↑ and k go back a row or line, ↓ and j forward. */
const UP_DOWN: ReadonlyArray<KeyName> = ["up", "k", "down", "j"];
const direction = (key: KeyName) => (key === "up" || key === "k" ? -1 : 1);

const isThread = (selected: Selected | undefined): selected is ThreadRow =>
  selected?.kind === "thread";

const isSettled = (selected: Selected | undefined): selected is SettledRow =>
  selected?.kind === "settled";

const isItem = (selected: Selected | undefined): selected is InboxRow => selected?.kind === "item";

/** An Inbox item about a Thread the fleet shows, so `o` and `v` can reach it. */
const onItsThread = (
  selected: Selected | undefined,
): selected is InboxRow & { readonly thread: FleetThread } =>
  isItem(selected) && selected.thread !== null;

/** A Thread that is neither settled nor archived. */
const inPlay = (selected: Selected | undefined) =>
  isThread(selected) && selected.thread.archivedAt === null && !hiddenAsSettled(selected.thread);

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

/** In the footer's order. Dispatch takes the first binding that matches. */
export const BINDINGS: ReadonlyArray<Binding> = [
  onThread({
    keys: ["return"],
    hint: "⏎",
    label: (selected) =>
      isThread(selected) && selected.thread.mode === "attached" ? "focus" : "open",
    priority: 0,
    help: { group: "Act on the selected Thread", keys: "⏎", text: "open its TUI (focus if open)" },
    view: "fleet",
    run: (actions, row) => actions.open(row.thread),
  }),
  {
    keys: ["return"],
    hint: "⏎",
    label: (selected) =>
      isSettled(selected) && !selected.collapsed ? "hide settled" : "show settled",
    short: (selected) => (isSettled(selected) && !selected.collapsed ? "hide" : "show"),
    priority: 0,
    view: "fleet",
    whileLost: "run",
    when: isSettled,
    run: (actions, selected) => {
      if (isSettled(selected)) actions.foldSettled(selected, !selected.collapsed);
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
    shown: inPlay,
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
    shown: (selected) => isThread(selected) && hiddenAsSettled(selected.thread),
    help: { group: "Act on the selected Thread", keys: "u", text: "unsettle" },
    view: "fleet",
    run: (actions, row) => actions.unsettle(row.thread),
  }),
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
    keys: ["v"],
    hint: "v",
    label: "peek",
    priority: 1,
    // Hinted for a problem, where the Thread's turns say what went wrong.
    shown: (selected) => isItem(selected) && selected.group === "problems",
    view: "inbox",
    forItem: true,
    when: onItsThread,
    run: (actions, selected) => {
      if (onItsThread(selected)) actions.peek(selected.thread);
    },
  },
  {
    keys: ["o"],
    hint: "o",
    label: "open Thread",
    short: "open",
    priority: 2,
    help: { group: "Inbox", keys: "o", text: "open its Thread" },
    view: "inbox",
    when: onItsThread,
    run: (actions, selected) => {
      if (onItsThread(selected)) actions.open(selected.thread);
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
): Binding | undefined =>
  BINDINGS.find(
    (binding) => binding.keys.includes(key) && applies(binding, view, selected, context),
  );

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
}

const labelOf = (label: Label, selected: Selected | undefined, context: BindingContext) =>
  typeof label === "string" ? label : label(selected, context);

/** The hints a view shows for the selected row, in table order. */
export const hintsFor = (
  view: View,
  selected: Selected | undefined,
  context: BindingContext,
): ReadonlyArray<Hint> =>
  BINDINGS.filter(
    (binding) =>
      binding.priority !== undefined &&
      applies(binding, view, selected, context) &&
      (!context.lost || binding.whileLost === "hint") &&
      (binding.shown?.(selected, context) ?? true),
  ).map((binding) => ({
    key: binding.hint,
    label: labelOf(binding.label, selected, context),
    ...(binding.short === undefined ? {} : { short: labelOf(binding.short, selected, context) }),
    priority: binding.priority!,
    ...(binding.forItem === true ? { forItem: true } : {}),
  }));

/** The help overlay's lines: every binding's, the Fleet's and the Inbox's, in table order. */
export const helpEntries = (): ReadonlyArray<HelpEntry> =>
  BINDINGS.flatMap((binding) => (binding.help === undefined ? [] : [binding.help]));
