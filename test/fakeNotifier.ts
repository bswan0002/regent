/**
 * Records each new Attention item, and lets a test wait for the next one without polling. A probe
 * module that reacts to every opened item with an effect after commit, as a `post-attention` Hook
 * runs, whatever Hooks the test's config has.
 */
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import {
  AttentionOpened,
  type AttentionItemView,
  type AttentionRow,
  toItemView,
} from "../src/attention/attention.ts";
import { effect, type ModuleFactory, reaction } from "../src/engine/Module.ts";

export interface FakeNotifier {
  /** Run it among the Daemon's modules. */
  readonly module: ModuleFactory;
  /** Every item notified so far, in order. */
  readonly items: Array<AttentionItemView>;
  /** Waits for the next item notified after the ones already taken. */
  readonly next: Effect.Effect<AttentionItemView>;
}

const NOTIFIED = "probe.attention-notified";

export const makeFakeNotifier = (): FakeNotifier => {
  const queue = Effect.runSync(Queue.unbounded<AttentionItemView>());
  const items: Array<AttentionItemView> = [];
  const module: ModuleFactory = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return {
      name: "probe-notifier",
      reactions: {
        [AttentionOpened.name]: reaction(AttentionOpened, (event) =>
          sql<AttentionRow & { readonly label: string | null }>`
            SELECT a.*, t.project || '/' || t.name AS label FROM attention_items a
            LEFT JOIN threads t ON t.thread_id = a.thread_id
            WHERE a.item_id = ${event.payload.itemId}
          `.pipe(
            Effect.map((rows) =>
              rows.map((row) => ({
                id: `notified:${row.item_id}`,
                type: NOTIFIED,
                payload: toItemView(row, row.label),
              })),
            ),
          ),
        ),
      },
      effects: {
        [NOTIFIED]: effect(Schema.Unknown, {
          processBound: false,
          execute: ({ payload }) =>
            Effect.sync(() => items.push(payload as AttentionItemView)).pipe(
              Effect.andThen(Queue.offer(queue, payload as AttentionItemView)),
              Effect.asVoid,
            ),
        }),
      },
    };
  });
  return { module, items, next: Queue.take(queue) };
};
