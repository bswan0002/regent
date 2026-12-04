/**
 * The TUI's one binding table (spec `docs/research/tui-redesign.md`, Key bindings and footer): each
 * binding has its keys, a label, an optional short label, a priority, the view it belongs to, and
 * a predicate on the selected row. Key handling dispatches through it, and the footer's hints are
 * read from it, so a key can't be bound without a hint or hinted without a binding.
 *
 * A binding with a priority is hinted; one without is bound but not hinted. The footer lists the
 * hinted ones in table order, whatever is selected, as it did before the redesign (#542). The
 * footer ticket (#543) fits them to the width by priority and to the selected row by `when`.
 */
import type { Key } from "ink";
import type { FleetThread, SettledRow, ThreadRow } from "./fleetModel.ts";

/** A key as a binding names it: a character, or one of the named keys. */
export type KeyName =
  | "return"
  | "escape"
  | "up"
  | "down"
  | "left"
  | "right"
  | "space"
  | "ctrl+c"
  | (string & {});

/** The key Ink reports, by name. */
export const keyOf = (input: string, key: Key): KeyName => {
  if (key.ctrl && input === "c") return "ctrl+c";
  if (key.return) return "return";
  if (key.escape) return "escape";
  if (key.upArrow) return "up";
  if (key.downArrow) return "down";
  if (key.leftArrow) return "left";
  if (key.rightArrow) return "right";
  if (input === " ") return "space";
  return input;
};

/** The view a binding belongs to. The Inbox view (#547) adds its own. */
export type View = "fleet";

/** The row the selection is on: a Thread, or a settled fold line. */
export type Selected = ThreadRow | SettledRow;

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
}

export interface Binding {
  /** The keys it handles. */
  readonly keys: ReadonlyArray<KeyName>;
  /** The keys as its hint shows them. */
  readonly hint: string;
  readonly label: string;
  /** A shorter label, for a narrow footer. */
  readonly short?: string;
  /** Lower comes first when the footer drops hints; 0 is highest. Without one, it is not hinted. */
  readonly priority?: number;
  readonly view: View;
  /** Whether it applies to the selected row, or to none. */
  readonly when: (selected: Selected | undefined) => boolean;
  readonly run: (actions: FleetActions, selected: Selected | undefined, key: KeyName) => void;
}

const always = () => true;

const isThread = (selected: Selected | undefined): selected is ThreadRow =>
  selected?.kind === "thread";

const isSettled = (selected: Selected | undefined): selected is SettledRow =>
  selected?.kind === "settled";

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
  if (selected === undefined) return;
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

/** The table, in the footer's order. Dispatch takes the first binding that matches. */
export const BINDINGS: ReadonlyArray<Binding> = [
  onThread({
    keys: ["return"],
    hint: "⏎",
    label: "open",
    priority: 0,
    view: "fleet",
    run: (actions, row) => actions.open(row.thread),
  }),
  {
    keys: ["return"],
    hint: "⏎",
    label: "show settled",
    short: "show",
    view: "fleet",
    when: isSettled,
    run: (actions, selected) => {
      if (isSettled(selected)) actions.foldSettled(selected, !selected.collapsed);
    },
  },
  onThread({
    keys: ["v"],
    hint: "v",
    label: "peek",
    priority: 1,
    view: "fleet",
    run: (actions, row) => actions.peek(row.thread),
  }),
  onThread({
    keys: ["s"],
    hint: "s",
    label: "settle",
    priority: 2,
    view: "fleet",
    run: (actions, row) => actions.settle(row.thread),
  }),
  onThread({
    keys: ["u"],
    hint: "u",
    label: "unsettle",
    priority: 1,
    view: "fleet",
    run: (actions, row) => actions.unsettle(row.thread),
  }),
  {
    keys: ["up", "k", "down", "j"],
    hint: "↑↓",
    label: "move",
    // Hinted until the footer ticket (#543) leaves movement to help.
    priority: 7,
    view: "fleet",
    when: always,
    run: (actions, _selected, key) => actions.move(key === "up" || key === "k" ? -1 : 1),
  },
  {
    keys: ["left", "h", "right", "l", "space"],
    hint: "←→ space",
    label: "fold",
    priority: 4,
    view: "fleet",
    when: (selected) => selected !== undefined,
    run: fold,
  },
  {
    keys: ["a"],
    hint: "a",
    label: "archived",
    priority: 6,
    view: "fleet",
    when: always,
    run: (actions) => actions.toggleArchived(),
  },
  {
    keys: ["p"],
    hint: "p",
    label: "scope",
    priority: 5,
    view: "fleet",
    when: always,
    run: (actions) => actions.toggleScope(),
  },
  {
    keys: ["q", "escape", "ctrl+c"],
    hint: "q",
    label: "quit",
    priority: 3,
    view: "fleet",
    when: always,
    run: (actions) => actions.quit(),
  },
];

/** The binding a key runs in a view, with the selection where it is; none when no binding applies. */
export const bindingFor = (
  view: View,
  key: KeyName,
  selected: Selected | undefined,
  table: ReadonlyArray<Binding> = BINDINGS,
): Binding | undefined =>
  table.find(
    (binding) => binding.view === view && binding.keys.includes(key) && binding.when(selected),
  );

/** The bindings a view's footer hints, in table order. */
export const hintedIn = (view: View, table: ReadonlyArray<Binding> = BINDINGS) =>
  table.filter((binding) => binding.view === view && binding.priority !== undefined);

/** Hints as the footer writes them: each binding's keys and label, two spaces apart. */
export const hintText = (bindings: ReadonlyArray<Binding>) =>
  bindings.map((binding) => `${binding.hint} ${binding.label}`).join("  ");
