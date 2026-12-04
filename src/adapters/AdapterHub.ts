/**
 * The live adapters of attached Threads, and the frames the daemon pushes to them: deliveries
 * and interrupts (#1, "In attached mode the daemon delivers through the adapter").
 *
 * An adapter registers by subscribing to the `adapter.deliveries` stream. One adapter per Thread
 * is live at a time: the newest registration wins, and an older one's stream ends (amendment 4
 * of #1). t3code pushes to its provider sessions through its own adapter objects and has no
 * in-harness adapter to push to (prior-art comment on #1, section 11).
 */
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

export const AdapterFrame = Schema.Union([
  /**
   * A delivery's prompt. `followUp` waits for the running run, or starts one when idle; `steer`
   * goes into the running one (pi `sendMessage` `deliverAs`). `headline`, one line for a person
   * (#504), is the Claude channel's to put first; pi shows the whole prompt, so it ignores it.
   */
  Schema.Struct({
    type: Schema.Literal("deliver"),
    deliveryId: Schema.String,
    prompt: Schema.String,
    headline: Schema.optional(Schema.String),
    deliverAs: Schema.Literals(["followUp", "steer"]),
  }),
  /** Stop the running turn, for an interrupt-mode Message. */
  Schema.Struct({ type: Schema.Literal("interrupt") }),
]);
export type AdapterFrame = typeof AdapterFrame.Type;

interface Registration {
  readonly id: number;
  readonly queue: Queue.Queue<AdapterFrame, Cause.Done>;
}

export interface AdapterHub {
  /** Makes this adapter the Thread's live one until the scope closes. */
  readonly register: (
    threadId: string,
  ) => Effect.Effect<Stream.Stream<AdapterFrame>, never, Scope.Scope>;
  /**
   * Pushes a frame to the Thread's live adapter. False when it has none. `handOver`, if given,
   * runs immediately before the push, once an adapter is there; when it fails, nothing is pushed.
   */
  readonly push: <E = never>(
    threadId: string,
    frame: AdapterFrame,
    handOver?: Effect.Effect<void, E>,
  ) => Effect.Effect<boolean, E>;
}

export const make = (): AdapterHub => {
  const live = new Map<string, Registration>();
  let next = 0;
  return {
    register: (threadId) =>
      Effect.acquireRelease(
        Effect.gen(function* () {
          const registration: Registration = {
            id: next++,
            queue: yield* Queue.unbounded<AdapterFrame, Cause.Done>(),
          };
          const previous = live.get(threadId);
          live.set(threadId, registration);
          if (previous !== undefined) yield* Queue.end(previous.queue);
          return registration;
        }),
        (registration) =>
          Effect.suspend(() => {
            if (live.get(threadId)?.id === registration.id) live.delete(threadId);
            return Queue.end(registration.queue);
          }),
      ).pipe(Effect.map((registration) => Stream.fromQueue(registration.queue))),
    push: Effect.fn("AdapterHub.push")(function* <E>(
      threadId: string,
      frame: AdapterFrame,
      handOver?: Effect.Effect<void, E>,
    ) {
      if (!live.has(threadId)) return false;
      if (handOver !== undefined) yield* handOver;
      // The adapter may have gone while the send was recorded.
      const registration = live.get(threadId);
      if (registration === undefined) return false;
      return yield* Queue.offer(registration.queue, frame);
    }),
  };
};
