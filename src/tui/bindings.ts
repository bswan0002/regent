/**
 * The TUI's one binding table (spec `docs/research/tui-redesign.md`, Key bindings and footer). Key
 * handling dispatches through it, the footer reads its hints from it, and help its entries.
 */
import type { Key } from "ink";
import type { DragMode } from "./move.ts";
import { isLive } from "../fleet/scope.ts";
import { type ComposePurpose, replyPurpose } from "./composer.ts";
import type { FleetThread, ThreadRow } from "./fleetModel.ts";
import { approvalOf, type InboxDetails, type InboxRow, unreadMessage } from "./inbox.ts";
import type { ApprovalChoice } from "./inboxSource.ts";
import type { ConfigFile, ConfigFiles } from "./configFiles.ts";
import type { MenuKey } from "./menu.ts";
import type { TuiPreferenceKey } from "../config/editSettings.ts";
import { PREFERENCES } from "./preferences.ts";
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
  /** Ctrl with a letter, which is never that letter. */
  | `ctrl+${string}`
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
  if ((input === "y" || input === "Y" || input === "d" || key.return) && !deliberatePress(key))
    return;
  if (key.ctrl && /^[a-z]$/i.test(input)) return `ctrl+${input.toLowerCase()}`;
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
 * the status line's question before an archive, a Thread moving in the tree, Chat, or the key list
 * over Chat.
 */
export type View =
  | "fleet"
  | "inbox"
  | "help"
  | "compose"
  | "menu"
  | "confirm"
  | "move"
  | "chat"
  | "chat-keys";

/** The Thread that Chat shows. */
interface Visited {
  readonly kind: "visited";
  readonly thread: FleetThread;
}

/** What actions are for: the Fleet's selected Thread, the Inbox's item, or Chat's Thread. */
export type Selected = ThreadRow | InboxRow | Visited;

/** What a binding can do inside Chat. */
export interface ChatActions {
  /** Scrolls the conversation, or the key list over it, by a page. */
  readonly page: (by: 1 | -1) => void;
  /** Jumps to the newest line and follows it. */
  readonly latest: () => void;
  /** Moves the composer to the next Question, approval, or the Message. */
  readonly nextTarget: () => void;
  readonly retry: () => void;
  readonly copy: () => void;
  readonly toggleMouse: () => void;
  readonly leave: () => void;
}

/** What Chat's bindings depend on. */
export interface ChatState {
  /** There are lines below the last one shown. */
  readonly behind: boolean;
  /** A Question or an approval waits, or the composer answers one. */
  readonly targets: boolean;
  /** Conversation or draft text is selected. */
  readonly selection: boolean;
  /** Regent reads the mouse, so the terminal's own selection is off. */
  readonly mouse: boolean;
}

/** Where a key scrolls the Fleet's tree to: a page up or down, or an end. */
export type ScrollTo = "pageup" | "pagedown" | "home" | "end";

/** Where a key takes a Thread that moves in the tree: by places, a level in or out, or an end. */
export type MoveStep = number | "in" | "out" | "first" | "last";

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
  readonly open: (thread: FleetThread | null) => void;
  readonly chat: (thread: FleetThread) => void;
  readonly native: (thread: FleetThread) => void;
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
  /** Picks the Thread up, to place it in the tree with the keys (`M`). */
  readonly moveThread: (thread: FleetThread) => void;
  readonly moveStep: (step: MoveStep) => void;
  /** Puts the Thread where the line is, or asks first when that changes its parent. */
  readonly dropMove: () => void;
  /** Puts the tree back as it was. */
  readonly cancelMove: () => void;
  /** Switches a drag between reorder and reparent. */
  readonly switchDrag: () => void;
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
  /** Opens the palette, or closes it. */
  readonly togglePalette: () => void;
  /** Opens Settings, at a preference when one is named. */
  readonly openSettings: (key?: TuiPreferenceKey) => void;
  /** Opens one of the user's config files in their editor. */
  readonly openConfig: (file: ConfigFile) => void;
  /** Chat's own actions, while it is open. */
  readonly conversation: ChatActions | null;
}

/** What a binding may depend on beside the selected row. */
export interface BindingContext {
  /** Allow shortcuts require the selected approval's details. Denial still works without them. */
  readonly approvals?: InboxDetails["approvals"];
  readonly open?: "chat" | "attach";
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
  /** The TUI has no project of its own to show. */
  readonly outsideProject?: boolean;
  /** The TUI's own project, or null outside one. */
  readonly home?: string | null;
  /** The config files the TUI can open. Without it, none. */
  readonly configFiles?: ConfigFiles;
  /** The Fleet follows archived Threads too. */
  readonly archived?: boolean;
  /** The TUI can save its preferences. */
  readonly settings?: boolean;
  /** False leaves out the hints a screen can do without. */
  readonly hints?: boolean;
  readonly conversation?: ChatState;
  /** The Thread that moves is held with the mouse, which places it, and what the drag does. */
  readonly dragging?: DragMode;
}

/** A label, fixed or read from the selection and the view's state. */
type Label = string | ((selected: Selected | undefined, context: BindingContext) => string);

/** The help overlay's groups, in its order. */
export const HELP_GROUPS = ["Move", "Act on the selected Thread", "Menu", "View", "Inbox"] as const;

/** A group of the help overlay, or Chat's own list. */
type HelpGroup = (typeof HELP_GROUPS)[number] | "Chat";

/** A binding's line in the help overlay. */
export interface HelpEntry {
  readonly group: HelpGroup;
  /** The keys as help shows them: every key the binding takes, not only the hinted ones. */
  readonly keys: string;
  readonly text: string;
}

/** How the palette finds and shows a binding. */
interface Command {
  /** Its identity, with that of what it acts on (`PaletteCommand.id`). */
  readonly id: string;
  readonly title: Label;
  /** Other words that find it. */
  readonly aliases: ReadonlyArray<string>;
  /** It acts on the selection, which the palette names beside it. */
  readonly onSelection?: boolean;
  /** What the palette names beside it instead of the selection. */
  readonly names?: (selected: Selected | undefined, context: BindingContext) => string | null;
  /** What it acts on, when the selection alone does not say. */
  readonly part?: (selected: Selected | undefined, context: BindingContext) => string | undefined;
  /** Listed only for a query that finds it. */
  readonly searchOnly?: boolean;
  /** Its `/name` in Chat's composer, which takes no arguments. */
  readonly slash?: string;
  /** Whether it is offered, beside its binding's own `when`. */
  readonly when?: (selected: Selected | undefined, context: BindingContext) => boolean;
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
  /** It decides what waits on the screen, so it is hinted with the reminders off too. */
  readonly essential?: boolean;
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
  /** Its entry in the palette. Without it, it is only a key, such as a move of the selection. */
  readonly command?: Command;
  readonly when: (selected: Selected | undefined, context: BindingContext) => boolean;
  readonly run: (
    actions: FleetActions,
    selected: Selected | undefined,
    key: KeyName,
    context: BindingContext,
  ) => void;
}

const always = () => true;

/** ↑ and k go back a row or line, ↓ and j forward. */
const UP_DOWN: ReadonlyArray<KeyName> = ["up", "k", "down", "j"];
const direction = (key: KeyName) => (key === "up" || key === "k" ? -1 : 1);

const isThread = (selected: Selected | undefined): selected is ThreadRow =>
  selected?.kind === "thread";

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

/** An Inbox item about a Thread the fleet shows, so `o` can reach it. */
const onItsThread = (
  selected: Selected | undefined,
): selected is InboxRow & { readonly thread: FleetThread } =>
  isItem(selected) && selected.thread !== null;

const isVisited = (selected: Selected | undefined): selected is Visited =>
  selected?.kind === "visited";

/** The Thread an action on the selection is for, while the fleet shows it. */
const threadOf = (selected: Selected | undefined): FleetThread | null => selected?.thread ?? null;

/** Attach, or for a Thread that is attached, focus. */
const attachTitle = (selected: Selected | undefined) =>
  threadOf(selected)?.mode === "attached" ? "Focus native TUI" : "Attach native TUI";
const ATTACH: Command = {
  id: "attach",
  title: attachTitle,
  aliases: ["open", "tui", "attach", "focus", "terminal"],
  onSelection: true,
  slash: "attach",
};
/**
 * Ctrl+P, the same in every view. The app takes it before any view's own keys, where it would be
 * `p` or move a draft's caret, and the last row pins its hint at the right edge.
 */
export const PALETTE = {
  keys: ["ctrl+p"],
  hint: "ctrl+p",
  label: "commands",
  help: { group: "View", keys: "Ctrl+P", text: "find a Thread or command" },
  view: ["fleet", "inbox", "help", "compose", "menu", "chat", "chat-keys"],
  whileLost: "run",
  when: () => true,
  run: (actions) => actions.togglePalette(),
} as const satisfies Binding;

const KEYS: Command = {
  id: "keys",
  title: "Keyboard shortcuts",
  aliases: ["keys", "help", "shortcuts", "bindings"],
  slash: "keys",
};
/** Settings, then each preference, which only a search finds: choosing it changes nothing. */
const SETTINGS: ReadonlyArray<Binding> = [
  {
    id: "settings",
    title: "Settings",
    aliases: ["preferences", "config", "options"],
    slash: "settings",
  },
  ...PREFERENCES.map(({ key, title, aliases }) => ({
    id: `settings-${key}`,
    title: `Setting: ${title}`,
    aliases: [title, ...aliases],
    searchOnly: true,
    key,
  })),
].map(({ key, ...command }: Command & { readonly key?: TuiPreferenceKey }) => ({
  keys: [],
  hint: "",
  label: "settings",
  view: ["fleet", "inbox", "compose", "chat"],
  whileLost: "run",
  when: (_selected, { settings }) => settings === true,
  command,
  run: (actions) => actions.openSettings(key),
}));

/** The project whose config applies: the selection's, or the TUI's own when no Thread is selected. */
const projectOf = (selected: Selected | undefined, { home }: BindingContext) =>
  threadOf(selected)?.project ?? home ?? null;

/** Opens a config file, offered while there is one for the selection. */
const configCommand = (
  id: string,
  title: string,
  aliases: ReadonlyArray<string>,
  pathOf: (
    files: ConfigFiles,
    selected: Selected | undefined,
    context: BindingContext,
  ) => string | null,
  { names, purpose = "edit" }: { names?: Command["names"]; purpose?: ConfigFile["purpose"] } = {},
): Binding => {
  const path = (selected: Selected | undefined, context: BindingContext) =>
    context.configFiles ? pathOf(context.configFiles, selected, context) : null;
  return {
    keys: [],
    hint: "",
    label: title,
    view: ["fleet", "inbox", "compose", "chat"],
    whileLost: "run",
    when: (selected, context) => path(selected, context) !== null,
    command: {
      id,
      title,
      aliases: ["config", "edit", "settings", ...aliases],
      ...(names ? { names } : {}),
      part: (selected, context) => path(selected, context) ?? undefined,
    },
    run: (actions, selected, _key, context) => {
      const file = path(selected, context);
      if (file !== null) actions.openConfig({ path: file, purpose });
    },
  };
};
const rolesOf = (files: ConfigFiles, selected: Selected | undefined) => {
  const thread = threadOf(selected);
  return thread === null ? { project: null, global: null } : files.roles(thread);
};
const roleName = (selected: Selected | undefined) => threadOf(selected)?.role ?? null;
const CONFIG: ReadonlyArray<Binding> = [
  configCommand(
    "edit-global",
    "Edit global config",
    ["global", "config.toml"],
    (files) => files.global,
  ),
  configCommand(
    "edit-project",
    "Edit project config",
    ["project"],
    (files, selected, context) => files.project(projectOf(selected, context)),
    { names: projectOf },
  ),
  // The project's table, which overrides the global file, or that file when it is alone.
  configCommand(
    "edit-role",
    "Edit role definition",
    ["role"],
    (files, selected) => {
      const { project, global } = rolesOf(files, selected);
      return project ?? global;
    },
    {
      names: (selected, { configFiles }) => {
        const inline = configFiles && rolesOf(configFiles, selected).project !== null;
        return `${roleName(selected)}${inline ? ` in project ${threadOf(selected)?.project}` : ""}`;
      },
    },
  ),
  configCommand(
    "edit-global-role",
    "Edit global role definition",
    ["role"],
    (files, selected) => {
      const { project, global } = rolesOf(files, selected);
      return project === null ? null : global;
    },
    { names: roleName },
  ),
  configCommand(
    "edit-workspace",
    "Edit workspace .regent.toml",
    ["workspace", "repository", ".regent.toml"],
    (files, selected) => {
      const thread = threadOf(selected);
      return thread === null ? null : files.workspace(thread);
    },
    { names: (selected) => threadOf(selected)?.name ?? null },
  ),
  configCommand(
    "config-directory",
    "Open config directory",
    ["open", "directory", "folder", "files"],
    (files) => files.directory,
    { purpose: "open" },
  ),
];
const QUIT: Command = { id: "quit", title: "Quit", aliases: ["exit", "close"] };

/** Chat's own action, which needs no Daemon. */
const inChat = (
  binding: Omit<Binding, "view" | "whileLost" | "when" | "run"> & {
    readonly when?: Binding["when"];
    readonly view?: Binding["view"];
    readonly run: (chat: ChatActions, key: KeyName) => void;
  },
): Binding => ({
  view: "chat",
  when: always,
  ...binding,
  whileLost: "run",
  run: ({ conversation }, _selected, key) => {
    if (conversation) binding.run(conversation, key);
  },
});

/** A Thread with a pending wait, which `c` cancels. */
const hasWait = (selected: Selected | undefined): selected is ThreadRow =>
  isThread(selected) && (selected.thread.waits?.length ?? 0) > 0;

/** A Thread with a subtree to fold. */
const hasChildren = (selected: Selected | undefined) => isThread(selected) && selected.children > 0;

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
  if (!isThread(selected)) return;
  const left = key === "left" || key === "h";
  const right = key === "right" || key === "l";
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

/** A key that places the Thread that moves in the tree. */
const placing = (
  binding: Pick<Binding, "keys" | "hint" | "label" | "short" | "priority"> & {
    readonly step: (key: KeyName) => MoveStep;
  },
): Binding => ({
  ...binding,
  view: "move",
  when: (_selected, { dragging }) => dragging === undefined,
  run: (actions, _selected, key) => actions.moveStep(binding.step(key)),
});

/** In the footer's order. Dispatch takes the first binding that matches. */
export const BINDINGS: ReadonlyArray<Binding> = [
  SHOW_SELECTION,
  onThread({
    keys: ["return"],
    hint: "⏎",
    label: (selected, context) =>
      context.open === "chat"
        ? "chat"
        : isThread(selected) && selected.thread.mode === "attached"
          ? "focus"
          : "open",
    priority: 0,
    help: { group: "Act on the selected Thread", keys: "⏎", text: "open Thread (Chat by default)" },
    view: "fleet",
    run: (actions, row) => actions.open(row.thread),
  }),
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
    command: { id: "inbox", title: "Open Inbox", aliases: ["approvals", "questions", "messages"] },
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
    command: ATTACH,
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
    command: {
      id: "chat",
      title: "Open Chat",
      aliases: ["message", "reply", "conversation"],
      onSelection: true,
      when: (_, context) => context.open !== undefined,
    },
    run: (actions, selected) => {
      if (isThread(selected) || onItsThread(selected)) actions.chat(selected.thread);
    },
  },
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
    command: {
      id: "cancel-wait",
      title: "Cancel oldest wait",
      aliases: ["stop"],
      onSelection: true,
      part: (selected) => (hasWait(selected) ? selected.thread.waits?.[0]?.id : undefined),
    },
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
    command: {
      id: "archive",
      title: "Archive…",
      aliases: ["remove", "delete", "done"],
      onSelection: true,
    },
    run: (actions, selected) => {
      if (isThread(selected)) actions.askArchive(selected.thread);
    },
  },
  {
    keys: ["M"],
    hint: "M",
    label: "move Thread",
    help: {
      group: "Act on the selected Thread",
      keys: "M",
      text: "move in tree (or drag a row)",
    },
    view: "fleet",
    onSelection: true,
    when: (selected) => isThread(selected) && isLive(selected.thread),
    command: {
      id: "move",
      title: "Move Thread…",
      aliases: ["reorder", "parent", "reparent", "order", "drag"],
      onSelection: true,
    },
    run: (actions, selected) => {
      if (isThread(selected)) actions.moveThread(selected.thread);
    },
  },
  {
    keys: ["return"],
    hint: "⏎",
    label: "move here",
    short: "move",
    priority: 0,
    view: "move",
    when: (_selected, { dragging }) => dragging === undefined,
    run: (actions) => actions.dropMove(),
  },
  {
    keys: ["tab"],
    hint: "Tab",
    label: (_selected, { dragging }) => (dragging === "reparent" ? "reorder" : "reparent"),
    priority: 0,
    view: "move",
    when: (_selected, { dragging }) => dragging !== undefined,
    run: (actions) => actions.switchDrag(),
  },
  {
    keys: ["escape", "q"],
    hint: "Esc",
    label: "cancel",
    priority: 0,
    view: "move",
    whileLost: "hint",
    when: always,
    run: (actions) => actions.cancelMove(),
  },
  placing({
    keys: UP_DOWN,
    hint: "↑↓",
    label: "place",
    priority: 1,
    step: direction,
  }),
  placing({
    keys: ["left", "h", "right", "l"],
    hint: "←→",
    label: "out / in",
    priority: 2,
    step: (key) => (key === "left" || key === "h" ? "out" : "in"),
  }),
  placing({
    keys: ["pageup", "pagedown"],
    hint: "PgDn",
    label: "page",
    step: (key) => (key === "pageup" ? -10 : 10),
  }),
  placing({
    keys: ["home", "end", "g", "G"],
    hint: "Home",
    label: "first / last",
    step: (key) => (key === "home" || key === "g" ? "first" : "last"),
  }),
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
    view: ["menu", "confirm", "move"],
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
    command: {
      id: "next",
      title: "Select next Thread that needs you",
      aliases: ["attention", "waiting"],
      when: (_selected, { needsYou }) => needsYou,
    },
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
    help: { group: "Move", keys: "Pg↑↓", text: "scroll a page, or the wheel" },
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
    command: {
      id: "scope",
      title: (_selected, { everyProject }) =>
        everyProject ? "Show this project in Fleet" : "Show all projects in Fleet",
      aliases: ["scope", "filter"],
      when: (_selected, { outsideProject }) => outsideProject !== true,
    },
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
    command: {
      id: "archived",
      title: (_selected, { archived }) =>
        archived ? "Hide archived Threads" : "Show archived Threads",
      aliases: ["filter", "history"],
    },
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
    command: {
      id: "refresh",
      title: "Refresh pull requests",
      aliases: ["prs", "github", "reload"],
    },
    run: (actions) => actions.refreshShownPullRequests(),
  },
  {
    keys: ["y"],
    hint: "y",
    label: "allow",
    priority: 1,
    help: { group: "Inbox", keys: "y  Y", text: "allow / for the session" },
    essential: true,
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
    essential: true,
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
    essential: true,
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
    command: {
      id: "reply",
      title: (selected) =>
        ({ answer: "Answer Question", reply: "Reply to Message", message: "Message Thread" })[
          isItem(selected) ? replyPurpose(selected) : "message"
        ],
      aliases: ["reply", "answer", "send", "write"],
      onSelection: true,
    },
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
    command: {
      id: "read",
      title: "Mark Message read",
      aliases: ["dismiss", "done"],
      onSelection: true,
    },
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
    command: {
      id: "budget",
      title: "Reset Wake budget",
      aliases: ["release", "held"],
      onSelection: true,
    },
    run: (actions, selected) => {
      if (isItem(selected)) actions.resetBudget(selected);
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
    command: ATTACH,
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
    command: { id: "fleet", title: "Open Fleet", aliases: ["tree", "threads"] },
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
    command: {
      id: "read-messages",
      title: (_selected, { showRead }) => (showRead ? "Hide read Messages" : "Show read Messages"),
      aliases: ["filter", "history"],
    },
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
    command: { id: "reconnect", title: "Reconnect to the Daemon", aliases: ["retry", "lost"] },
    run: (actions) => actions.reconnect(),
  },
  PALETTE,
  {
    keys: ["?"],
    hint: "?",
    label: "help",
    help: { group: "View", keys: "?", text: "this help" },
    view: ["fleet", "inbox"],
    whileLost: "run",
    when: always,
    command: KEYS,
    run: (actions) => actions.toggleHelp(),
  },
  {
    // In Chat and the Inbox's composer `?` is text, so the palette is the way to the keys.
    keys: [],
    hint: "",
    label: "keys",
    view: ["chat", "compose"],
    whileLost: "run",
    when: always,
    command: KEYS,
    run: (actions) => actions.toggleHelp(),
  },
  ...SETTINGS,
  {
    keys: [],
    hint: "",
    label: "attach",
    view: "chat",
    when: (selected) => isVisited(selected) && isLive(selected.thread),
    command: ATTACH,
    run: (actions, selected) => {
      if (isVisited(selected)) actions.native(selected.thread);
    },
  },
  inChat({
    keys: ["pageup", "pagedown"],
    hint: "PgUp",
    label: "scroll",
    help: { group: "Chat", keys: "PgUp/Dn", text: "Scroll history" },
    view: ["chat", "chat-keys"],
    run: (chat, key) => chat.page(key === "pageup" ? -1 : 1),
  }),
  inChat({
    keys: ["ctrl+l", "end"],
    hint: "ctrl+l",
    label: "latest",
    help: { group: "Chat", keys: "Ctrl+L/End", text: "Jump to latest" },
    when: (_selected, { conversation }) => conversation?.behind === true,
    command: { id: "latest", title: "Jump to latest", aliases: ["bottom", "end", "follow"] },
    run: (chat) => chat.latest(),
  }),
  inChat({
    keys: ["tab"],
    hint: "tab",
    label: "next target",
    help: { group: "Chat", keys: "Tab", text: "Next question, approval or Message" },
    when: (_selected, { conversation }) => conversation?.targets === true,
    command: {
      id: "target",
      title: "Switch what you answer",
      aliases: ["question", "approval", "message", "reply"],
    },
    run: (chat) => chat.nextTarget(),
  }),
  inChat({
    keys: ["ctrl+r"],
    hint: "ctrl+r",
    label: "retry",
    help: { group: "Chat", keys: "Ctrl+R", text: "Retry all failed, or reconnect" },
    view: ["chat", "chat-keys"],
    command: {
      id: "retry",
      title: "Retry failed Messages or reconnect",
      aliases: ["resend", "reload", "refresh"],
    },
    run: (chat) => chat.retry(),
  }),
  inChat({
    keys: ["ctrl+g"],
    hint: "ctrl+g",
    label: "copy",
    help: { group: "Chat", keys: "Ctrl+G", text: "Copy via OSC 52" },
    command: {
      id: "copy",
      title: "Copy selected text",
      aliases: ["clipboard", "yank"],
      when: (_selected, { conversation }) => conversation?.selection === true,
    },
    run: (chat) => chat.copy(),
  }),
  inChat({
    keys: ["ctrl+t"],
    hint: "ctrl+t",
    label: "mouse",
    help: { group: "Chat", keys: "Ctrl+T", text: "Toggle mouse" },
    view: ["chat", "chat-keys"],
    command: {
      id: "mouse",
      title: (_selected, { conversation }) =>
        conversation?.mouse === false ? "Resume mouse" : "Use terminal selection",
      aliases: ["mouse", "select"],
    },
    run: (chat) => chat.toggleMouse(),
  }),
  inChat({
    keys: ["escape"],
    hint: "esc",
    label: "back",
    help: { group: "Chat", keys: "Esc", text: "Back one level" },
    command: {
      id: "leave",
      title: "Leave Chat",
      aliases: ["back", "fleet", "inbox", "close"],
    },
    run: (chat) => chat.leave(),
  }),
  ...CONFIG,
  {
    keys: ["q", "escape", "ctrl+c"],
    hint: "q",
    label: "quit",
    priority: 3,
    help: { group: "View", keys: "q Esc", text: "quit" },
    view: ["fleet", "inbox"],
    whileLost: "hint",
    when: always,
    command: QUIT,
    run: (actions) => actions.quit(),
  },
  {
    keys: ["ctrl+c"],
    hint: "ctrl+c",
    label: "quit",
    view: ["chat", "compose"],
    whileLost: "run",
    when: always,
    command: QUIT,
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
    keys: ["escape"],
    hint: "Esc",
    label: "close",
    view: "chat-keys",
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
  bindingFor(view, key, selected, context)?.run(actions, selected, key, context);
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

/** Whether a view's hints are only reminders, not the way out of a dialog or back to the Daemon. */
const reminds = (view: View, { lost }: BindingContext) =>
  (view === "fleet" || view === "inbox") && !lost;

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
      (context.hints !== false || binding.essential === true || !reminds(view, context)) &&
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
  BINDINGS.flatMap(({ help }) => (help === undefined || help.group === "Chat" ? [] : [help]));

/** Chat's lines in its key list, in table order. */
export const chatHelpEntries = (): ReadonlyArray<HelpEntry> =>
  BINDINGS.flatMap((binding) =>
    binding.help !== undefined && inView(binding, "chat") ? [binding.help] : [],
  );

/** A binding as the palette lists it for one selection. */
export interface PaletteCommand {
  /** The command and what it acts on, so it is never run on a replacement of either. */
  readonly id: string;
  readonly title: string;
  readonly aliases: ReadonlyArray<string>;
  /** The name of what it acts on, or null for an action on no row. */
  readonly target: string | null;
  readonly shortcut: string;
  /** Listed only for a query that finds it. */
  readonly searchOnly: boolean;
  /** Its `/name` in Chat's composer, if it has one. */
  readonly slash?: string;
  readonly run: (actions: FleetActions) => void;
}

/**
 * The commands that apply now, in table order. A command names its target, so one scrolled out of
 * sight still runs (#868).
 */
export const paletteCommands = (
  view: View,
  selected: Selected | undefined,
  given: BindingContext,
): ReadonlyArray<PaletteCommand> => {
  const { configFiles } = given;
  let roles: ReturnType<ConfigFiles["roles"]> | undefined;
  // One look at the role's files, so that a command opens the file its row was listed for.
  const context = configFiles
    ? {
        ...given,
        configFiles: {
          ...configFiles,
          roles: (thread: FleetThread) => (roles ??= configFiles.roles(thread)),
        },
      }
    : given;
  return BINDINGS.flatMap((binding) => {
    const { command } = binding;
    if (
      command === undefined ||
      !applies(binding, view, selected, context) ||
      command.when?.(selected, context) === false
    )
      return [];
    const named = command.onSelection === true ? selected : undefined;
    const target = named === undefined ? "" : named.kind === "item" ? named.key : named.thread.id;
    return [
      {
        id: ["command", command.id, target, command.part?.(selected, context) ?? ""].join(":"),
        title: labelOf(command.title, selected, context),
        aliases: command.aliases,
        target:
          command.names?.(selected, context) ??
          (named === undefined ? null : named.kind === "item" ? named.name : named.thread.name),
        shortcut: binding.hint,
        searchOnly: command.searchOnly === true,
        ...(command.slash === undefined ? {} : { slash: command.slash }),
        run: (actions) => binding.run(actions, selected, binding.keys[0] ?? "", context),
      },
    ];
  });
};
