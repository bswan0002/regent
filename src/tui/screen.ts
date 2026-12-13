/**
 * `regent tui` as a full-screen program (#163): Ink renders it on the alternate screen, so its
 * frame fills the screen and a click's screen row is a frame line. Ink leaves the alternate
 * screen when it unmounts, which it does on exit, on SIGHUP, and on an uncaught error; SIGINT and
 * SIGTERM interrupt the Effect runtime instead, and the release here unmounts it.
 */
import * as Effect from "effect/Effect";
import { render, type RenderOptions } from "ink";
import type { ReactElement } from "react";

/** Runs the app full screen until it exits, unmounting it if interrupted first. */
export const runFullScreen = (app: ReactElement, options: RenderOptions = {}) =>
  Effect.acquireUseRelease(
    // A ceiling, not a timer. Leave room for immediate keystrokes between the
    // streaming text updates paced by Chat. An idle screen does no extra work.
    Effect.sync(() => {
      const stdout = options.stdout ?? process.stdout;
      const stdin = options.stdin ?? process.stdin;
      // Ink asks about the keyboard protocol before it first reads a key. Until raw mode, the
      // terminal would echo its answer onto the screen.
      const raw = (on: boolean) => {
        if ("setRawMode" in stdin && stdin.isTTY) stdin.setRawMode(on);
      };
      raw(true);
      const instance = render(app, {
        maxFps: 120,
        incrementalRendering: true,
        ...options,
        alternateScreen: true,
        // Only a terminal that answers for this protocol tells Shift+Enter from Enter.
        kittyKeyboard: { mode: "auto" },
      });
      // Ink's resize listener can paint the old tree at the new width before
      // useWindowSize commits. A wrapped rule displaces even unchanged rows.
      // Invalidate that frame so the next paint writes every row.
      stdout.on("resize", instance.clear);
      return { raw, stdout, instance };
    }),
    ({ instance }) => Effect.promise(() => instance.waitUntilExit()),
    ({ instance, raw, stdout }) =>
      Effect.sync(() => {
        stdout.off("resize", instance.clear);
        instance.unmount();
        raw(false);
      }),
  );
