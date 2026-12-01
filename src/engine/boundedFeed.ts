/**
 * A bounded buffer between a live stream and a slow reader. When the reader falls behind by
 * `capacity` items, newer items are dropped, and one marker counting them takes their place
 * (amendment 14 of #1: "Peek streams have bounded buffers and drop with a marker").
 *
 * t3code drops undeliverable SSE frames and logs them (`apps/server/src/eventStreamResponse.ts:1-36`,
 * commit 73c1866); regent tells the reader instead, so Peek never silently skips activity.
 */
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

export const Dropped = Schema.Struct({ type: Schema.Literal("dropped"), count: Schema.Number });
export type Dropped = typeof Dropped.Type;

export const bounded = Effect.fn("boundedFeed.bounded")(function* <A>(
  source: Stream.Stream<A>,
  capacity: number,
) {
  const buffer = yield* Queue.bounded<A | Dropped, Cause.Done>(Math.max(1, capacity));
  let dropped = 0;
  const marker = (): Dropped => ({ type: "dropped", count: dropped });
  yield* source.pipe(
    // Never waits for the reader: a full buffer drops the item.
    Stream.runForEach((item) =>
      Effect.sync(() => {
        if (dropped > 0) {
          if (!Queue.offerUnsafe(buffer, marker())) {
            dropped++;
            return;
          }
          dropped = 0;
        }
        if (!Queue.offerUnsafe(buffer, item)) dropped++;
      }),
    ),
    // A source that ends still reports what it dropped, waiting for room to do so.
    Effect.andThen(
      Effect.suspend(() => (dropped > 0 ? Queue.offer(buffer, marker()) : Effect.void)),
    ),
    Effect.ensuring(Queue.end(buffer)),
    Effect.forkScoped,
  );
  return Stream.fromQueue(buffer);
});
