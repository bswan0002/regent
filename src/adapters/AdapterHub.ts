/**
 * The live adapters of attached Threads, and the frames the daemon pushes to them: deliveries
 * and interrupts (#1, "In attached mode the daemon delivers through the adapter").
 *
 * An adapter registers by subscribing to the `adapter.deliveries` stream. One adapter per Thread
 * is live at a time: the newest registration wins, and an older one's stream ends (amendment 4
 * of #1). t3code pushes to its provider sessions through its own adapter objects and has no
 * in-harness adapter to push to (prior-art comment on #1, section 11).
 *
 * A frame the hub hands a registration whose socket has died is lost on the way (#650). An adapter
 * that reconnects without a daemon restart can say the last delivery it handed its harness
 * (`Pushed`); the hub, which remembers what it gave the adapter's last registration, then names
 * the deliveries that registration lost. Only a daemon that ran across the drop remembers: after a
 * restart, the attached check settles what the TUI was handed (#633).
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

/** The adapter's own account of its pushes, sent with each registration (#650). */
export const Pushed = Schema.Struct({
  /** The adapter, the same across its reconnects, and new in each process. */
  adapter: Schema.String,
  /** The last delivery it handed its harness, or null when none. */
  last: Schema.NullOr(Schema.String),
});
export type Pushed = typeof Pushed.Type;

/** What a reporting adapter's registration was given, kept past its end for its reconnect. */
interface Given {
  readonly adapter: string;
  readonly deliveryIds: Array<string>;
}

interface Registration {
  readonly id: number;
  readonly queue: Queue.Queue<AdapterFrame, Cause.Done>;
  /** Only an adapter that reports its pushes. */
  readonly given: Given | undefined;
}

/**
 * How many deliveries the hub remembers giving a registration. A TUI that takes one at a time
 * holds at most one; a reconnect that lost more than this many settles the newest.
 */
const GIVEN_KEPT = 32;

/**
 * The deliveries an adapter's last registration was given and never handed on: those after the
 * last it handed, or all of them when it handed none of them.
 */
const lostOf = (given: ReadonlyArray<string>, last: string | null): ReadonlyArray<string> => {
  const handed = last === null ? -1 : given.lastIndexOf(last);
  return given.slice(handed + 1);
};

export interface AdapterHub {
  /**
   * Makes this adapter the Thread's live one until the scope closes. `lost` names the deliveries
   * its previous registration was given and it never handed on, when the Thread's last
   * registration was this adapter's (`pushed`); otherwise it is undefined.
   */
  readonly register: (
    threadId: string,
    pushed?: Pushed,
  ) => Effect.Effect<
    { readonly frames: Stream.Stream<AdapterFrame>; readonly lost?: ReadonlyArray<string> },
    never,
    Scope.Scope
  >;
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
  /** The latest reporting registration's record, which outlives it so its reconnect can read it. */
  const given = new Map<string, Given>();
  let next = 0;
  return {
    register: (threadId, pushed) =>
      Effect.acquireRelease(
        Effect.gen(function* () {
          const before = given.get(threadId);
          const lost =
            pushed !== undefined && before?.adapter === pushed.adapter
              ? lostOf(before.deliveryIds, pushed.last)
              : undefined;
          // What was lost stays on record until a registration's go-live resends it: one cut
          // before its go-live commits leaves it for the next reconnect.
          const record =
            pushed === undefined
              ? undefined
              : { adapter: pushed.adapter, deliveryIds: [...(lost ?? [])] };
          if (record === undefined) given.delete(threadId);
          else given.set(threadId, record);
          const registration: Registration = {
            id: next++,
            queue: yield* Queue.unbounded<AdapterFrame, Cause.Done>(),
            given: record,
          };
          const previous = live.get(threadId);
          live.set(threadId, registration);
          if (previous !== undefined) yield* Queue.end(previous.queue);
          return { registration, lost };
        }),
        ({ registration }) =>
          Effect.suspend(() => {
            if (live.get(threadId)?.id === registration.id) live.delete(threadId);
            return Queue.end(registration.queue);
          }),
      ).pipe(
        Effect.map(({ registration, lost }) => ({
          frames: Stream.fromQueue(registration.queue),
          ...(lost === undefined ? {} : { lost }),
        })),
      ),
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
      // Recorded on the registration the frame goes to, before a reconnect can read its record.
      const record = registration.given;
      if (frame.type === "deliver" && record !== undefined) {
        record.deliveryIds.push(frame.deliveryId);
        if (record.deliveryIds.length > GIVEN_KEPT) record.deliveryIds.shift();
      }
      return yield* Queue.offer(registration.queue, frame);
    }),
  };
};
