/**
 * A stop request lets sent deliveries settle before the daemon stops (#384). Prior art: Cyclops's
 * `daemon.quiesce` (`docs/research/prior-art-cyclops.md`, idea 3); t3code keeps no delivery record.
 */
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { EngineHandle } from "../engine/Module.ts";
import type { ThreadRow } from "../threads/row.ts";
import { qualifiedName } from "../threads/vocabulary.ts";

/**
 * Waits up to `within` until no delivery is `sent` and no delivery effect runs, and returns the
 * Threads, as `project:name`, that still have one.
 */
export const awaitSentSettled = Effect.fn("quiesce.awaitSentSettled")(
  function* (
    sql: SqlClient.SqlClient,
    engine: EngineHandle,
    /** The Threads of the delivery effects running now: each may yet send. */
    delivering: SubscriptionRef.SubscriptionRef<ReadonlyArray<string>>,
    within: Duration.Duration,
  ) {
    const unsettled = Effect.gen(function* () {
      const running = yield* SubscriptionRef.get(delivering);
      const rows = yield* sql<Pick<ThreadRow, "project" | "name">>`
        SELECT project, name FROM threads
        WHERE thread_id IN (SELECT thread_id FROM deliveries WHERE status = 'sent')
          ${running.length === 0 ? sql`` : sql`OR ${sql.in("thread_id", running)}`}
        ORDER BY project, name
      `;
      return rows.map(qualifiedName);
    });
    // Subscribed before the first read, so a delivery that settles between the two is not missed.
    // `changes` starts with the current value, so that read comes first.
    const settled = Effect.gen(function* () {
      const committed = yield* engine.subscribe;
      yield* Stream.merge(committed, SubscriptionRef.changes(delivering)).pipe(
        Stream.mapEffect(() => unsettled),
        Stream.takeUntil((threads) => threads.length === 0),
        Stream.runDrain,
      );
    });
    yield* settled.pipe(Effect.scoped, Effect.timeoutOption(within));
    return yield* unsettled;
  },
  Effect.catch((error) =>
    Effect.logWarning("Could not tell whether sent deliveries settled before the stop", {
      cause: String(error),
    }).pipe(Effect.as<ReadonlyArray<string>>([])),
  ),
);
