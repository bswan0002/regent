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
    Effect.sync(() =>
      render(app, { maxFps: 120, incrementalRendering: true, ...options, alternateScreen: true }),
    ),
    (instance) => Effect.promise(() => instance.waitUntilExit()),
    (instance) => Effect.sync(() => instance.unmount()),
  );
