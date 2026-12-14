/** What the palette and Settings share: a centred frame over the dimmed screen (#897, #898). */
import { Box } from "ink";
import { createElement as h, type ReactElement } from "react";
import { useInputState } from "./inputState.ts";
import { cells, clipLine, fitLine, type Line, seg, TextLine } from "./line.ts";

export interface Screen {
  readonly columns: number;
  readonly rows: number;
}

/** Where a dialog is, by 0-based screen cells. */
export interface DialogBox {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  /** The border is the first thing a small screen does without. */
  readonly bordered: boolean;
  /** The cells and rows inside the border and its padding. */
  readonly inner: number;
  readonly room: number;
}

/** The largest dialog the screen takes, or one with `want` rows inside when that is less. */
export const dialogBox = (screen: Screen, want = Infinity): DialogBox => {
  const width = screen.columns < 24 ? screen.columns : Math.min(64, screen.columns - 2);
  const most = screen.rows <= 12 ? screen.rows : Math.min(screen.rows - 4, 24);
  const bordered = most >= 5 && width >= 12;
  const height = Math.min(most, want + (bordered ? 2 : 0));
  return {
    left: Math.floor((screen.columns - width) / 2),
    top: Math.floor((screen.rows - height) / 2),
    width,
    height,
    bordered,
    inner: Math.max(1, width - (bordered ? 4 : 0)),
    room: Math.max(1, height - (bordered ? 2 : 0)),
  };
};

/** The content's lines inside the dialog's border, with `title` in its top edge. */
export const framedLines = (
  { width, height, bordered, inner }: DialogBox,
  title: string,
  content: ReadonlyArray<Line>,
): ReadonlyArray<Line> => {
  if (!bordered) return content.map((line) => fitLine(line, inner)).slice(0, height);
  const head = clipLine([seg(` ${title} `, "muted")], Math.max(0, width - 4));
  return [
    [seg("╭─", "muted"), ...head, seg(`${"─".repeat(width - 3 - cells(head))}╮`, "muted")],
    ...content.map((line) => [seg("│ ", "muted"), ...fitLine(line, inner), seg(" │", "muted")]),
    [seg(`╰${"─".repeat(width - 2)}╯`, "muted")],
  ].slice(0, height);
};

/** The content row at a 1-based screen cell, negative on the top edge, or undefined outside. */
export const contentRowAt = (
  { left, top, width, height, bordered }: DialogBox,
  at: { readonly column: number; readonly row: number },
): number | undefined => {
  const x = at.column - 1 - left;
  const y = at.row - 1 - top;
  return x < 0 || x >= width || y < 0 || y >= height ? undefined : y - (bordered ? 1 : 0);
};

export const DialogView = ({
  box: { left, top, width },
  lines,
}: {
  readonly box: DialogBox;
  readonly lines: ReadonlyArray<Line>;
}): ReactElement =>
  h(
    Box,
    { position: "absolute", top, left, width, flexDirection: "column" },
    ...lines.map((line, at) => h(TextLine, { key: at, line, width })),
  );

/**
 * Whether a dialog is open, and with what state. Each of these holds both what the last frame
 * showed and what the latest key left, since one read can open a dialog and type at it.
 */
export const useDialogState = <State, Hover>() => {
  const [shown, set, latest] = useInputState<State | null>(null);
  const [hovered, setHovered] = useInputState<Hover | null>(null);
  // Counts openings and closings, as both in one read leave `shown` as it was.
  const [turns, setTurns, latestTurns] = useInputState(0);
  return {
    shown,
    set,
    latest,
    hovered,
    setHovered,
    /** Opens it with a state, or closes it. */
    turn: (to: State | null) => {
      setHovered(null);
      setTurns(latestTurns.current + 1);
      set(to);
    },
    /** Whether it is open, as the latest key left it. */
    isOpen: () => latest.current !== null,
    /** Whether it opened or closed since that frame, so later input was typed at what is gone. */
    turned: () => latestTurns.current !== turns,
  };
};
