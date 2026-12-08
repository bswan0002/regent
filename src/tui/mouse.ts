/**
 * The mouse in `regent tui` (#163): SGR mouse reporting (modes 1000, 1003, and 1006) while the app
 * is mounted, with left and right presses (#782) and the pointer's motion (#788) read from stdin.
 * Ink drops mouse reports before `useInput`, so this listens for `data` beside Ink's `readable`
 * listener, which sees each chunk Ink reads.
 */
import { useStdin, useStdout } from "ink";
import { useEffect, useEffectEvent } from "react";

/** A left- or right-button press, at a 1-based terminal cell. */
export interface Click {
  readonly column: number;
  readonly row: number;
  readonly button: "left" | "right";
}

/** The pointer moved to a 1-based terminal cell, a button held or not. */
export interface Motion {
  readonly column: number;
  readonly row: number;
}

/** What the parser reads from a report: a press, or the pointer's motion. */
export type MouseReport =
  | ({ readonly kind: "press" } & Click)
  | ({ readonly kind: "motion" } & Motion);

/**
 * Turns on press-and-release reporting (1000) and any-event tracking (1003), which adds the
 * pointer's motion, in SGR encoding (1006).
 */
export const MOUSE_ON = "\u001B[?1000h\u001B[?1003h\u001B[?1006h";
export const MOUSE_OFF = "\u001B[?1006l\u001B[?1003l\u001B[?1000l";

const REPORT = /\u001B\[<(\d+);(\d+);(\d+)([Mm])/g;
/** What may yet become a report once the next chunk arrives. */
const REPORT_PREFIX = /^\u001B(?:\[(?:<[\d;]*)?)?$/;
/** Shift, Meta, and Ctrl: a press with them held is still that button's press. */
const MODIFIERS = 4 | 8 | 16;
/** The SGR button codes regent reads as presses; the middle button (1) and the wheel are not. */
const BUTTONS: Readonly<Record<number, Click["button"]>> = { 0: "left", 2: "right" };
/** Set in a motion report's button code: 35 is motion with no button held, 32 with the left. */
const MOTION = 32;
/** The wheel's codes (64 and up) and the extra buttons' (128 and up), never motion. */
const WHEEL_OR_EXTRA = 64 | 128;

/**
 * Reads stdin chunks, in order, for left and right presses and the pointer's motion. A report
 * split across chunks is kept until it is whole.
 */
export const mouseParser = (): {
  readonly push: (chunk: string) => ReadonlyArray<MouseReport>;
} => {
  let pending = "";
  return {
    push: (chunk: string): ReadonlyArray<MouseReport> => {
      const input = pending + chunk;
      const reports: Array<MouseReport> = [];
      let end = 0;
      for (const match of input.matchAll(REPORT)) {
        end = match.index + match[0].length;
        const code = Number(match[1]) & ~MODIFIERS;
        const column = Number(match[2]);
        const row = Number(match[3]);
        if ((code & MOTION) !== 0 && (code & WHEEL_OR_EXTRA) === 0) {
          reports.push({ kind: "motion", column, row });
          continue;
        }
        const button = BUTTONS[code];
        if (match[4] === "M" && button !== undefined) {
          reports.push({ kind: "press", column, row, button });
        }
      }
      const tail = input.slice(Math.max(end, input.lastIndexOf("\u001B")));
      pending = REPORT_PREFIX.test(tail) ? tail : "";
      return reports;
    },
  };
};

/**
 * Reports the terminal's left and right clicks to `onClick`, and the pointer's motion to
 * `onMotion`, while the component is mounted, with mouse reporting on. Unmounting turns it off:
 * Ink unmounts on exit, on SIGTERM and SIGHUP, and on an uncaught error, so no exit leaves the
 * terminal reporting.
 */
export const useMouse = (handlers: {
  readonly onClick: (click: Click) => void;
  readonly onMotion: (motion: Motion) => void;
}): void => {
  const { stdin } = useStdin();
  const { stdout } = useStdout();
  const handle = useEffectEvent((report: MouseReport) =>
    report.kind === "press" ? handlers.onClick(report) : handlers.onMotion(report),
  );
  useEffect(() => {
    const parser = mouseParser();
    const onData = (chunk: string | Buffer) => {
      for (const report of parser.push(String(chunk))) handle(report);
    };
    stdout.write(MOUSE_ON);
    stdin.on("data", onData);
    return () => {
      stdin.off("data", onData);
      stdout.write(MOUSE_OFF);
    };
  }, [stdin, stdout]);
};
