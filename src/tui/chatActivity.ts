/**
 * What the Thread is doing, right above the composer where the reader looks (#885): pi's loader,
 * a braille spinner and `Working`, or a still `◐ Waiting`. It follows the Daemon's turn state alone,
 * never a send. Other states have no row: the header names them, and an approval has its card.
 */
import { Text, useAnimation, useCursor, useIsScreenReaderEnabled } from "ink";
import { createElement as h, type ReactElement, useContext } from "react";
import { oneLine } from "./chatFrame.ts";
import { waitLabel } from "./detail.ts";
import type { FleetThread } from "./fleetModel.ts";
import { clipLine, formattedLine, type Line, seg } from "./line.ts";
import { STATE_GLYPHS, STATE_ROLES } from "./rows.ts";
import { ThemeContext } from "./theme.ts";

/** pi's frames and pace (`pi-tui`, `components/loader.ts`). */
const FRAMES = [..."⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"];
const FRAME_MS = 80;

export interface Activity {
  readonly spins: boolean;
  readonly text: string;
}

/** Null when there is nothing to say. `asked`: the Thread has a Question open here. */
export const activityOf = (thread: FleetThread, asked: boolean): Activity | null => {
  if (thread.archivedAt) return null;
  if (thread.turnState === "working") return { spins: true, text: "Working" };
  if (thread.turnState !== "waiting") return null;
  // It may also wait on Requests it sent, which are not in view here, so it never gives a count.
  const [wait, another] = thread.waits ?? [];
  const what = asked ? "your answer" : wait && !another ? oneLine(waitLabel(wait.command)) : "";
  return { spins: false, text: "Waiting" + (what && " for " + what) };
};

/** One row with its own timer, so that a frame of the spinner never renders the history again. */
export const ActivityLine = ({
  activity: { spins, text },
  width,
  padding,
  cursor,
}: {
  readonly activity: Activity;
  readonly width: number;
  readonly padding: number;
  /** Where the composer's caret is. */
  readonly cursor: { readonly x: number; readonly y: number } | undefined;
}): ReactElement => {
  const plain = useIsScreenReaderEnabled();
  const theme = useContext(ThemeContext);
  const { frame } = useAnimation({ interval: FRAME_MS, isActive: spins && !plain });
  // Ink hides the caret in a frame that does not place it, and a spinner's frame draws only this.
  const { setCursorPosition } = useCursor();
  setCursorPosition(cursor);
  const mark = spins
    ? seg(FRAMES[frame % FRAMES.length]!, "accent")
    : seg(STATE_GLYPHS.waiting, STATE_ROLES.waiting);
  const line: Line = [...(plain ? [] : [mark, seg(" ")]), seg(text, "muted")];
  return h(
    Text,
    { wrap: "truncate-end" },
    " ".repeat(padding) + formattedLine(clipLine(line, width, { ellipsis: true }), plain, theme),
  );
};
