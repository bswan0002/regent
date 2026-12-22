/**
 * The `fleet` subscribe stream (#44, "Fleet stream and the thread-list TUI"): a snapshot of the
 * fleet, then updates as it changes, read by `regent tui`.
 *
 * Prior art: t3code's shell stream (`apps/server/src/orchestration-v2/ShellStream.ts`, commit
 * 73c1866) sends a snapshot, then `thread.updated` and `thread.removed` deltas, through a buffer
 * that keeps only the latest delta per Thread (`bufferShellLiveStream`). regent keeps the same
 * wire shape and gets the same coalescing differently: committed engine events only mark the
 * fleet dirty, and each update is the difference between the fleet as read now and the fleet the
 * reader last got, computed when the reader takes it. A slow reader so gets fewer, newer updates,
 * never stale ones. The marks wait in a bounded buffer; when it overflows they are dropped with a
 * marker (amendment 14 of #1), and the reader then gets a fresh snapshot, as #44 asks.
 *
 * Deviation from t3code: no sequence cursor or resume. A reader that reconnects subscribes again
 * and gets a snapshot; a local fleet is small enough that this costs nothing.
 */
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type { AttentionItemView } from "../attention/attention.ts";
import { bounded, type Dropped } from "../engine/boundedFeed.ts";

/** What the fleet looks like at one moment: its Threads, and every open attention item. */
export interface Fleet<T extends { readonly id: string }> {
  readonly threads: ReadonlyArray<T>;
  readonly attention: ReadonlyArray<AttentionItemView>;
}

export type FleetEvent<T extends { readonly id: string }> =
  /** The whole fleet. The first event, and again after a `dropped` marker. */
  | ({ readonly type: "snapshot" } & Fleet<T>)
  /**
   * What changed since the last event: Threads added or changed, in fleet order, and the ids of
   * those that left it. `attention` is the whole open list, present only when it changed.
   */
  | {
      readonly type: "update";
      readonly threads: ReadonlyArray<T>;
      readonly removed: ReadonlyArray<string>;
      readonly attention?: ReadonlyArray<AttentionItemView>;
    }
  | Dropped;

// Snapshots are immutable. Subscribers seeing the same snapshot can reuse the
// encodings, and replacing a snapshot makes its keys eligible for collection.
const encoded = new WeakMap<object, string>();
const encode = (value: object) => {
  const previous = encoded.get(value);
  if (previous !== undefined) return previous;
  const text = JSON.stringify(value);
  encoded.set(value, text);
  return text;
};

/** A committed engine event, as a mark that the fleet may have changed. */
const DIRTY = "dirty" as const;

/**
 * `changes`: committed engine events, subscribed before this is called, so nothing falls
 * between them and the first read. `read`: the fleet as it is now.
 */
export const fleetStream = Effect.fn("fleetStream")(function* <
  T extends { readonly id: string },
  E,
>(changes: Stream.Stream<unknown>, read: Effect.Effect<Fleet<T>, E>, capacity: number) {
  /** What the reader was sent: each Thread's encoded row by id, and the encoded open list. */
  let sent = new Map<string, string>();
  let sentAttention = "";

  const remember = (fleet: Fleet<T>) => {
    sent = new Map(fleet.threads.map((thread) => [thread.id, encode(thread)]));
    sentAttention = encode(fleet.attention);
  };

  const snapshot = read.pipe(
    Effect.map((fleet): FleetEvent<T> => {
      remember(fleet);
      return { type: "snapshot", threads: fleet.threads, attention: fleet.attention };
    }),
  );

  const update = read.pipe(
    Effect.map((fleet): ReadonlyArray<FleetEvent<T>> => {
      const threads = fleet.threads.filter((thread) => sent.get(thread.id) !== encode(thread));
      const present = new Set(fleet.threads.map((thread) => thread.id));
      const removed = [...sent.keys()].filter((id) => !present.has(id));
      const attention = encode(fleet.attention);
      const attentionChanged = attention !== sentAttention;
      remember(fleet);
      if (threads.length === 0 && removed.length === 0 && !attentionChanged) return [];
      return [
        {
          type: "update",
          threads,
          removed,
          ...(attentionChanged ? { attention: fleet.attention } : {}),
        },
      ];
    }),
  );

  const first = yield* snapshot;
  const marks = yield* bounded(
    Stream.map(changes, () => DIRTY),
    capacity,
  );
  const later = marks.pipe(
    // Pulled one at a time as the reader takes events, so each read is as late as it can be.
    Stream.mapEffect((mark) =>
      typeof mark === "string"
        ? update
        : snapshot.pipe(Effect.map((fresh): ReadonlyArray<FleetEvent<T>> => [mark, fresh])),
    ),
    Stream.flatMap((events) => Stream.fromIterable(events)),
  );
  return Stream.concat(Stream.make(first), later);
});
