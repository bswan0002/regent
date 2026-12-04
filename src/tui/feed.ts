/**
 * The app's `FleetFeed` over the typed daemon client: `subscribe` is the client's, so the TUI
 * reads the fleet exactly as any other socket client would.
 */
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import type { DaemonClient } from "../client/DaemonClient.ts";
import { Fleet } from "../threads/operations.ts";
import type { FleetFeed } from "./App.ts";

export const connectionFeed = (subscribe: DaemonClient["subscribe"]): FleetFeed => ({
  follow: (archived, onEvent, onEnd) => {
    const fiber = Effect.runFork(
      // Settled Threads too, marked as settled, until the tree folds them (#514).
      subscribe(Fleet, { archived, settled: true }).pipe(
        Stream.runForEach((event) => Effect.sync(() => onEvent(event))),
        Effect.matchCause({
          onSuccess: () => onEnd("The daemon ended the fleet stream."),
          onFailure: (cause) => {
            if (Cause.hasInterruptsOnly(cause)) return;
            const failure = Cause.findErrorOption(cause);
            onEnd(failure._tag === "Some" ? failure.value.message : Cause.pretty(cause));
          },
        }),
      ),
    );
    return () => {
      Effect.runFork(Fiber.interrupt(fiber));
    };
  },
});
