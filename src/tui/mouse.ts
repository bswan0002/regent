/**
 * The mouse in `regent tui` (#163): SGR mouse reporting (modes 1000, 1003, and 1006) while the app
 * is mounted, with left and right presses (#782) and the pointer's motion (#788) read from stdin.
 * Ink drops mouse reports before `useInput`, so this listens for `data` beside Ink's `readable`
 * listener, which sees each chunk Ink reads.
 */
import { useApp, useStdin, useStdout } from "ink";
import { useEffect, useEffectEvent, useLayoutEffect } from "react";
import type { Lend } from "./editor.ts";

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
  | ({ readonly kind: "motion" | "drag" | "release" } & Motion)
  | ({ readonly kind: "wheel"; readonly direction: -1 | 1 } & Motion);

/**
 * Turns on press-and-release reporting (1000) and any-event tracking (1003), which adds the
 * pointer's motion, in SGR encoding (1006).
 */
export const MOUSE_ON = "\u001B[?1000h\u001B[?1003h\u001B[?1006h";
export const MOUSE_OFF = "\u001B[?1006l\u001B[?1003l\u001B[?1000l";

const REPORT = /\u001B\[(?:<(\d{1,4});(\d{1,7});(\d{1,7})([Mm])|20([01])~)/g;
/** What may yet become a report once the next chunk arrives. */
const REPORT_PREFIX = /^\u001B(?:\[(?:<[\d;]{0,20}|2(?:0[01]?)?)?)?$/;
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
export const mouseParser = (
  extended = false,
): {
  readonly push: (chunk: string) => ReadonlyArray<MouseReport>;
} => {
  let pending = "";
  let paste = false;
  return {
    push: (chunk: string): ReadonlyArray<MouseReport> => {
      const input = pending + chunk;
      const reports: Array<MouseReport> = [];
      let end = 0;
      for (const match of input.matchAll(REPORT)) {
        end = match.index + match[0].length;
        // This runs beside Ink. Even a pasted SGR report must remain text.
        if (match[5] !== undefined) {
          paste = match[5] === "0";
          continue;
        }
        if (paste) continue;
        const code = Number(match[1]) & ~MODIFIERS;
        const column = Number(match[2]);
        const row = Number(match[3]);
        if (extended && (code === 64 || code === 65) && match[4] === "M") {
          reports.push({ kind: "wheel", direction: code === 64 ? -1 : 1, column, row });
          continue;
        }
        if (extended && code === 0 && match[4] === "m") {
          reports.push({ kind: "release", column, row });
          continue;
        }
        if ((code & MOTION) !== 0 && (code & WHEEL_OR_EXTRA) === 0) {
          reports.push({ kind: extended && code === MOTION ? "drag" : "motion", column, row });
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

/** A resize can reach the output stream before React has laid out the new frame. */
export const currentViewport = (stdout: NodeJS.WritableStream, columns: number, rows: number) =>
  (!("columns" in stdout) || !stdout.columns || columns === stdout.columns) &&
  (!("rows" in stdout) || !stdout.rows || rows === stdout.rows);

export interface MouseHandlers {
  readonly onClick: (click: Click) => void;
  readonly onMotion?: (motion: Motion) => void;
  readonly onDrag?: (motion: Motion) => void;
  readonly onRelease?: (motion: Motion) => void;
  readonly onWheel?: (direction: -1 | 1) => void;
  /** Suppress hits while React still has the geometry from before a resize. */
  readonly viewport?: { readonly columns: number; readonly rows: number };
}

/** What Regent asked of each terminal, and whether another program has it. */
const reporting = new WeakMap<NodeJS.WritableStream, { on: boolean; lent: boolean }>();
const reportingOn = (stdout: NodeJS.WritableStream) => {
  const known = reporting.get(stdout) ?? { on: false, lent: false };
  reporting.set(stdout, known);
  return known;
};
/** Turns reporting on or off, once the terminal is back if it is lent. */
const report = (stdout: NodeJS.WritableStream, on: boolean) => {
  const state = reportingOn(stdout);
  state.on = on;
  if (!state.lent) stdout.write(on ? MOUSE_ON : MOUSE_OFF);
};

/** Give the terminal native selection while Chat is open. Restore Fleet's mode
 * in the layout cleanup, before the app's final listener cleanup on exit. */
export const useTerminalSelection = (enabled: boolean) => {
  const { stdout } = useStdout();
  useLayoutEffect(() => {
    if (!enabled) return;
    report(stdout, false);
    return () => report(stdout, true);
  }, [enabled, stdout]);
};

/**
 * Reports the terminal's left and right clicks to `onClick`, and the pointer's motion to
 * `onMotion`, while the component is mounted, with mouse reporting on. Unmounting turns it off:
 * Ink unmounts on exit, on SIGTERM and SIGHUP, and on an uncaught error, so no exit leaves the
 * terminal reporting.
 *
 * Returns the way to lend the terminal to another program, with Ink's `suspendTerminal`. That drops
 * Ink's own listener, after which the one here would have Node read on, and take the keys typed at
 * that program, so stdin is paused too. Ink's listener starts it again.
 */
export const useMouse = (current: () => MouseHandlers | null): Lend => {
  const { stdin } = useStdin();
  const { stdout } = useStdout();
  const { suspendTerminal } = useApp();
  const handle = useEffectEvent((report: MouseReport) => {
    const handlers = current();
    if (!handlers) return;
    const size = handlers.viewport;
    if (
      size &&
      (!currentViewport(stdout, size.columns, size.rows) ||
        report.row > size.rows ||
        report.column > size.columns)
    )
      return;
    switch (report.kind) {
      case "press":
        return handlers.onClick(report);
      case "drag":
        return (handlers.onDrag ?? handlers.onMotion)?.(report);
      case "motion":
        return handlers.onMotion?.(report);
      case "wheel":
        return handlers.onWheel?.(report.direction);
      case "release":
        return handlers.onRelease?.(report);
    }
  });
  useEffect(() => {
    const parser = mouseParser(true);
    const onData = (chunk: string | Buffer) => {
      for (const report of parser.push(String(chunk))) handle(report);
    };
    report(stdout, true);
    stdin.on("data", onData);
    return () => {
      stdin.off("data", onData);
      report(stdout, false);
    };
  }, [stdin, stdout]);
  return async (use) => {
    const state = reportingOn(stdout);
    if (state.on) stdout.write(MOUSE_OFF);
    state.lent = true;
    try {
      let result!: Awaited<ReturnType<typeof use>>;
      await suspendTerminal(async () => {
        // Node decides how to go on without Ink's listener on the next tick, and stops the read
        // under way on the tick after a pause.
        await new Promise(setImmediate);
        stdin.pause();
        await new Promise(setImmediate);
        result = await use();
      });
      return result;
    } finally {
      state.lent = false;
      // Off by now if the TUI ended meanwhile.
      if (state.on) stdout.write(MOUSE_ON);
    }
  };
};
