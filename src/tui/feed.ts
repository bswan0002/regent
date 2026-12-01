/**
 * The app's `FleetFeed` over a Daemon connection: `subscribe` is the client connection's, so
 * the TUI reads the fleet exactly as any other socket client would.
 */
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import type { FleetEvent } from "../fleet/fleetStream.ts";
import { FLEET } from "../threads/ThreadsModule.ts";
import type { FleetFeed } from "./App.ts";
import type { FleetThread } from "./fleetModel.ts";

export const connectionFeed = (
  subscribe: (name: string, input: unknown) => Stream.Stream<unknown, { readonly message: string }>,
): FleetFeed => ({
  follow: (archived, onEvent, onEnd) => {
    const fiber = Effect.runFork(
      subscribe(FLEET, { archived }).pipe(
        Stream.runForEach((event) => Effect.sync(() => onEvent(event as FleetEvent<FleetThread>))),
        Effect.matchCause({
          onSuccess: () => onEnd("The Daemon ended the fleet stream."),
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
