/**
 * The question before a Thread gets another parent: what moves, from where to where, and whose stop
 * or archive reaches it after. Cancel is chosen when it opens, so neither a key held from the drop
 * nor a stray Enter moves anything.
 */
import type { Key } from "ink";
import { createElement as h } from "react";
import { deliberatePress } from "./bindings.ts";
import {
  contentRowAt,
  dialogBox,
  DialogView,
  framedLines,
  type Screen,
  useDialogState,
} from "./dialog.ts";
import { breakingWords, cells, type Line, seg, wrapLine } from "./line.ts";
import type { MouseHandlers } from "./mouse.ts";
import type { MovePlan, Slot } from "./move.ts";

type Choice = "cancel" | "move";

interface MoveAsked {
  readonly threadId: string;
  readonly slot: Slot;
  /** What the user was shown, which the move must still do. */
  readonly plan: MovePlan;
  readonly choice: Choice;
  readonly offset: number;
  readonly notice: string | null;
}

const BUTTONS: ReadonlyArray<{ readonly choice: Choice; readonly text: string }> = [
  { choice: "cancel", text: "[ Cancel ]" },
  { choice: "move", text: "[ Move ]" },
];
const GAP = 2;

/** `a`, `a or b`, or `a, b or c`. */
const anyOf = (names: ReadonlyArray<string>) =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`;

const root = (name: string | null) => name ?? "the project root";

/** What the dialog says of a move, before its buttons. */
export const moveLines = (plan: MovePlan, width: number): ReadonlyArray<Line> => {
  const wrapped = (line: Line, indent = "") =>
    wrapLine(breakingWords(line, Math.max(1, width - cells(indent))), width, {
      indent: [seg(indent)],
    });
  const it = plan.below === 0 ? plan.name : `${plan.name} and those below it`;
  const reach = (names: ReadonlyArray<string>, says: string) =>
    names.length === 0 ? [] : [`Stopping or archiving ${anyOf(names)} ${says} ${it}.`];
  const facts = [
    ...reach(plan.gained, "will also stop or archive"),
    ...reach(plan.lost, "will no longer reach"),
    ...(plan.kept.length === 0
      ? []
      : [
          `${anyOf(plan.kept)} ${plan.kept.length === 1 ? "is" : "are"} still above it, so stopping or archiving ${plan.kept.length === 1 ? "it" : "one"} still reaches ${it}.`,
        ]),
    `Questions ${plan.name} asks with regent_ask from now on go to ${plan.to ?? "you"}.`,
    "Open Requests keep who gets their Replies. Sessions, conversations, workspaces and open TUIs stay as they are.",
  ];
  return [
    ...wrapped([
      seg("Move "),
      seg(plan.name, undefined, true),
      seg(
        plan.below === 0
          ? ""
          : ` and the ${plan.below === 1 ? "Thread" : `${plan.below} Threads`} below it`,
      ),
    ]),
    ...wrapped([seg("From  ", "muted"), seg(root(plan.from))], "      "),
    ...wrapped(
      [
        seg("To    ", "muted"),
        seg(root(plan.to), "accent", true),
        seg(plan.before === null ? ", last" : `, before ${plan.before}`),
      ],
      "      ",
    ),
    ...facts.flatMap((fact) => wrapped([seg("• ", "muted"), seg(fact)], "  ")),
  ];
};

interface MoveDialogOptions {
  readonly screen: Screen;
  /** What the move would do to the tree as it is now. */
  readonly read: (threadId: string, slot: Slot) => MovePlan | { readonly problem: string };
  readonly confirmed: (threadId: string, slot: Slot) => void;
  /** Closed without a move, with why when the tree no longer allows it. */
  readonly cancelled: (problem: string | null) => void;
}

export const useMoveDialog = ({ screen, read, confirmed, cancelled }: MoveDialogOptions) => {
  const { shown, latest, set, turn, hovered, setHovered, isOpen, turned } = useDialogState<
    MoveAsked,
    Choice
  >();
  const cancel = (problem: string | null = null) => {
    turn(null);
    cancelled(problem);
  };

  const lines = shown ? moveLines(shown.plan, dialogBox(screen).inner) : [];
  const footer = 2;
  const box = dialogBox(screen, lines.length + footer);
  const room = Math.max(0, box.room - footer);
  const furthest = Math.max(0, lines.length - room);

  const choose = (choice: Choice) => {
    const state = latest.current;
    if (!state) return;
    if (choice === "cancel") return cancel();
    const plan = read(state.threadId, state.slot);
    if ("problem" in plan) return cancel(plan.problem);
    // Only what the user read is confirmed.
    if (JSON.stringify(plan) !== JSON.stringify(state.plan)) {
      return set({
        ...state,
        plan,
        choice: "cancel",
        offset: 0,
        notice: "The tree changed. Check the move again.",
      });
    }
    turn(null);
    confirmed(state.threadId, state.slot);
  };
  const scroll = (by: number) => {
    const state = latest.current;
    if (!state) return;
    set({ ...state, offset: Math.max(0, Math.min(furthest, state.offset + by)) });
  };
  const onInput = (input: string, key: Key) => {
    const state = latest.current;
    if (!state) return;
    if (key.escape || (key.ctrl && input === "c")) return cancel();
    if (key.return) {
      if (!key.shift && deliberatePress(key)) choose(state.choice);
      return;
    }
    if (key.upArrow) return scroll(-1);
    if (key.downArrow) return scroll(1);
    if (key.leftArrow) return set({ ...state, choice: "cancel" });
    if (key.rightArrow) return set({ ...state, choice: "move" });
    if (key.tab) set({ ...state, choice: state.choice === "cancel" ? "move" : "cancel" });
  };

  const offset = shown ? Math.min(shown.offset, furthest) : 0;
  const body = lines.slice(offset, offset + room);
  const buttons: Line = BUTTONS.flatMap(({ choice, text }, at) => [
    ...(at === 0 ? [] : [seg(" ".repeat(GAP))]),
    {
      ...seg(text, choice === shown?.choice ? "accent" : "muted", choice === shown?.choice),
      ...(choice === shown?.choice
        ? { tint: "selection" as const }
        : choice === hovered
          ? { tint: "hover" as const }
          : {}),
    },
  ]);
  const note: Line = shown?.notice
    ? [seg(shown.notice, "warn")]
    : furthest > 0
      ? [seg("↑↓ read the rest", "muted")]
      : [];
  // One row is for the buttons, whatever else does not fit.
  const content = box.room < footer ? [buttons] : [...body, note, buttons];
  const buttonAt = (at: { readonly column: number; readonly row: number }) => {
    const row = contentRowAt(box, at);
    if (row === undefined) return undefined;
    if (row !== content.length - 1) return null;
    let from = box.left + (box.bordered ? 2 : 0);
    for (const { choice, text } of BUTTONS) {
      if (at.column - 1 >= from && at.column - 1 < from + cells(text)) return choice;
      from += cells(text) + GAP;
    }
    return null;
  };
  const mouse: MouseHandlers = {
    viewport: screen,
    onMotion: (at) => {
      const over = buttonAt(at) ?? null;
      if (over !== hovered) setHovered(over);
    },
    onWheel: scroll,
    onClick: (at) => {
      if (!shown || latest.current !== shown || at.button !== "left") return;
      const over = buttonAt(at);
      if (over === undefined) return cancel();
      if (over !== null) choose(over);
    },
  };
  return {
    shown: shown !== null,
    isOpen,
    turned,
    ask: (threadId: string, slot: Slot, plan: MovePlan) =>
      turn({ threadId, slot, plan, choice: "cancel", offset: 0, notice: null }),
    cancel,
    onInput,
    mouse,
    view:
      shown &&
      h(DialogView, { key: "move", box, lines: framedLines(box, "Move Thread?", content) }),
  };
};
