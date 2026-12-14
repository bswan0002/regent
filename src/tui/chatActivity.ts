/**
 * What the Thread is doing (#885, #889). `Working` has a row right above the composer where the
 * reader looks, with pi's loader: a braille spinner. `◐ Waiting` is still, so it sits in the last
 * row instead. Both follow the Daemon's turn state alone, never a send. Other states say nothing:
 * the header names them, and an approval has its card.
 */
import { Text, useAnimation, useCursor, useIsScreenReaderEnabled } from "ink";
import { createElement as h, type ReactElement, useContext } from "react";
import { oneLine } from "./chatFrame.ts";
import { waitLabel } from "./detail.ts";
import type { FleetThread } from "./fleetModel.ts";
import { clipLine, formattedLine, type Line, seg } from "./line.ts";
import { ThemeContext } from "./theme.ts";

/** pi's frames and pace (`pi-tui`, `components/loader.ts`). */
const FRAMES = [..."⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"];
const FRAME_MS = 80;

export const isWorking = (thread: FleetThread): boolean =>
  !thread.archivedAt && thread.turnState === "working";

/**
 * What the Thread waits for, empty when that is not known, or null when it does not wait.
 * `asked`: it has a Question open here.
 */
export const waitingFor = (thread: FleetThread, asked: boolean): string | null => {
  if (thread.archivedAt || thread.turnState !== "waiting") return null;
  if (asked) return "your answer";
  // It may also wait on Requests it sent. The fleet does not show them all, so this never gives a
  // count or names a worker.
  const [wait, another] = thread.waits ?? [];
  return wait && !another ? oneLine(waitLabel(wait.command)) : "";
};

/** One row with its own timer, so that a frame of the spinner never renders the history again. */
export const WorkingLine = ({
  width,
  padding,
  cursor,
}: {
  readonly width: number;
  readonly padding: number;
  readonly cursor: { readonly x: number; readonly y: number } | undefined;
}): ReactElement => {
  const plain = useIsScreenReaderEnabled();
  const theme = useContext(ThemeContext);
  const { frame } = useAnimation({ interval: FRAME_MS, isActive: !plain });
  // Ink hides the caret in a frame that does not place it, and a spinner's frame draws only this.
  const { setCursorPosition } = useCursor();
  setCursorPosition(cursor);
  const spinner = seg(FRAMES[frame % FRAMES.length]!, "accent");
  const line: Line = [...(plain ? [] : [spinner, seg(" ")]), seg("Working", "muted")];
  return h(
    Text,
    { wrap: "truncate-end" },
    " ".repeat(padding) + formattedLine(clipLine(line, width, { ellipsis: true }), plain, theme),
  );
};
