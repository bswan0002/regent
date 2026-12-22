import { expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type { FleetEvent } from "../src/fleet/fleetStream.ts";

import {
  applyFleetEvent,
  emptyFleet,
  type FleetState,
  type FleetThread,
} from "../src/tui/fleetModel.ts";
import type { CreateFixture } from "./createFixture.ts";
/**
 * Reads the `fleet` stream in the background onto a queue, and applies each event as `regent tui`
 * does when the test takes it.
 */
export const watchFleet = (
  { world }: Pick<CreateFixture, "world">,
  input: { readonly archived?: boolean } = {},
) =>
  Effect.gen(function* () {
    let state: FleetState = emptyFleet;
    const events = yield* Queue.unbounded<FleetEvent<FleetThread>>();
    yield* world.subscribe("fleet", input).pipe(
      Stream.runForEach((event) => Queue.offer(events, event as FleetEvent<FleetThread>)),
      Effect.forkScoped,
    );
    /** Applies the stream's events, waiting on each, until `check` holds. */
    const until = (check: (state: FleetState) => boolean) =>
      Effect.gen(function* () {
        while (!check(state)) state = applyFleetEvent(state, yield* Queue.take(events));
      });
    yield* until((loaded) => loaded.loaded);
    // Compare with an uncached list and also the independent single-Thread queries
    // used by show. A bug shared by the stream and list must still fail here.
    const matches = Effect.gen(function* () {
      yield* world.drain();
      const { threads } = yield* world.query("thread.list", { all: true, ...input });
      const attention = yield* world.regent.attention();
      yield* until(
        (current) =>
          Equal.equals(current.threads, threads) && Equal.equals(current.attention, attention),
      );
      for (const thread of threads) {
        const detail = yield* world.regent.show(thread.id);
        expect(detail).toMatchObject(thread);
      }
    });
    return {
      matches,
      state: () => state,
      thread: (name: string) => state.threads.find((thread) => thread.name === name),
      until,
    };
  });
