/**
 * A fake notify port: records each Attention item it is asked to notify, and lets a test wait
 * for the next one without polling.
 */
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type { AttentionItemView } from "../src/attention/attention.ts";
import type { Notifier } from "../src/attention/notify.ts";

export interface FakeNotifier {
  readonly notify: Notifier;
  /** Every item notified so far, in order. */
  readonly items: Array<AttentionItemView>;
  /** Waits for the next item notified after the ones already taken. */
  readonly next: Effect.Effect<AttentionItemView>;
}

export const makeFakeNotifier = (): FakeNotifier => {
  const queue = Effect.runSync(Queue.unbounded<AttentionItemView>());
  const items: Array<AttentionItemView> = [];
  return {
    items,
    notify: (item) =>
      Effect.sync(() => items.push(item)).pipe(
        Effect.andThen(Queue.offer(queue, item)),
        Effect.asVoid,
      ),
    next: Queue.take(queue),
  };
};
