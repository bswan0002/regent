/**
 * `regent tui` as a full-screen program (#163): Ink renders it on the alternate screen, so its
 * frame fills the screen and a click's screen row is a frame line. Ink leaves the alternate
 * screen when it unmounts, which it does on exit, on SIGHUP, and on an uncaught error; SIGINT and
 * SIGTERM interrupt the Effect runtime instead, and the release here unmounts it.
 */
import * as Effect from "effect/Effect";
import { render, type RenderOptions } from "ink";
import type { ReactElement } from "react";
import { BUN_VERSION } from "../regentFiles.ts";

const rawMode = (stdin: NodeJS.ReadableStream | NodeJS.ReadStream, on: boolean) => {
  if (!("setRawMode" in stdin) || !stdin.isTTY) return false;
  const before = stdin.isRaw;
  stdin.setRawMode(on);
  return before;
};

/** Ink asks about the keyboard protocol before it first reads a key. Until raw mode, the
 * terminal would echo its answer onto the screen. */
const readKeys = <A, E, R>(stdin: NodeJS.ReadableStream, use: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => rawMode(stdin, true)),
    () => use,
    (before) => Effect.sync(() => void rawMode(stdin, before)),
  );

/** Runs the app full screen until it exits, unmounting it if interrupted first. */
export const runFullScreen = (app: ReactElement, options: RenderOptions = {}) =>
  readKeys(
    options.stdin ?? process.stdin,
    Effect.acquireUseRelease(
      // A ceiling, not a timer. Leave room for immediate keystrokes between the
      // streaming text updates paced by Chat. An idle screen does no extra work.
      Effect.sync(() => {
        const stdout = options.stdout ?? process.stdout;
        const instance = render(app, {
          maxFps: 120,
          incrementalRendering: true,
          // Ink would otherwise take a terminal for a log when `CI` is set, and lend it as it is.
          interactive: "isTTY" in stdout && stdout.isTTY,
          ...options,
          alternateScreen: true,
          // Only a terminal that answers for this protocol tells Shift+Enter from Enter.
          kittyKeyboard: { mode: "auto" },
        });
        // Ink's resize listener can paint the old tree at the new width before
        // useWindowSize commits. A wrapped rule displaces even unchanged rows.
        // Invalidate that frame so the next paint writes every row.
        stdout.on("resize", instance.clear);
        // Ink hears of an uncaught error through signal-exit, which patches `process.emit`. Bun
        // does not call the patch then, and would leave the terminal in the alternate screen.
        if (BUN_VERSION !== undefined) process.once("exit", instance.unmount);
        return { stdout, instance };
      }),
      ({ instance }) => Effect.promise(() => instance.waitUntilExit()),
      ({ instance, stdout }) =>
        Effect.sync(() => {
          stdout.off("resize", instance.clear);
          process.off("exit", instance.unmount);
          instance.unmount();
        }),
    ),
  );
