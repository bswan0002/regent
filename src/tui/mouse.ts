/**
 * Clicks in `regent tui` (#163): SGR mouse reporting (modes 1000 and 1006) while the app is
 * mounted, and left and right presses read from stdin (#782). Ink drops mouse reports before `useInput`, so this
 * listens for `data` beside Ink's `readable` listener, which sees each chunk Ink reads.
 */
import { useStdin, useStdout } from "ink";
import { useEffect, useEffectEvent } from "react";

/** A left- or right-button press, at a 1-based terminal cell. */
export interface Click {
  readonly column: number;
  readonly row: number;
  readonly button: "left" | "right";
}

/** Turns on press-and-release reporting (1000) in SGR encoding (1006). */
export const MOUSE_ON = "\u001B[?1000h\u001B[?1006h";
export const MOUSE_OFF = "\u001B[?1006l\u001B[?1000l";

const REPORT = /\u001B\[<(\d+);(\d+);(\d+)([Mm])/g;
/** What may yet become a report once the next chunk arrives. */
const REPORT_PREFIX = /^\u001B(?:\[(?:<[\d;]*)?)?$/;
/** Shift, Meta, and Ctrl: a press with them held is still that button's press. */
const MODIFIERS = 4 | 8 | 16;
/** The SGR button codes regent reads; the middle button (1), motion, and the wheel are not. */
const BUTTONS: Readonly<Record<number, Click["button"]>> = { 0: "left", 2: "right" };

/**
 * Reads stdin chunks, in order, for left and right presses. A report split across chunks is kept until it
 * is whole.
 */
export const mouseParser = (): { readonly push: (chunk: string) => ReadonlyArray<Click> } => {
  let pending = "";
  return {
    push: (chunk: string): ReadonlyArray<Click> => {
      const input = pending + chunk;
      const clicks: Array<Click> = [];
      let end = 0;
      for (const match of input.matchAll(REPORT)) {
        end = match.index + match[0].length;
        const button = BUTTONS[Number(match[1]) & ~MODIFIERS];
        if (match[4] === "M" && button !== undefined) {
          clicks.push({ column: Number(match[2]), row: Number(match[3]), button });
        }
      }
      const tail = input.slice(Math.max(end, input.lastIndexOf("\u001B")));
      pending = REPORT_PREFIX.test(tail) ? tail : "";
      return clicks;
    },
  };
};

/**
 * Reports the terminal's left and right clicks to `onClick` while the component is mounted, with mouse
 * reporting on. Unmounting turns it off: Ink unmounts on exit, on SIGTERM and SIGHUP, and on an
 * uncaught error, so no exit leaves the terminal reporting.
 */
export const useClicks = (onClick: (click: Click) => void): void => {
  const { stdin } = useStdin();
  const { stdout } = useStdout();
  const handle = useEffectEvent(onClick);
  useEffect(() => {
    const parser = mouseParser();
    const onData = (chunk: string | Buffer) => {
      for (const click of parser.push(String(chunk))) handle(click);
    };
    stdout.write(MOUSE_ON);
    stdin.on("data", onData);
    return () => {
      stdin.off("data", onData);
      stdout.write(MOUSE_OFF);
    };
  }, [stdin, stdout]);
};
