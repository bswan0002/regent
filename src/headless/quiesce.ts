/**
 * A stop request lets sent deliveries settle before the Daemon stops (#384), so a prompt handed
 * to the Harness moments before is read before its turn is cut, and is not resent on restart.
 *
 * Prior art: Cyclops's `daemon.quiesce` (`docs/research/prior-art-cyclops.md`, idea 3) stops new
 * attempts, waits with a limit for those past the paste, and lists the ones that did not settle.
 * t3code has no counterpart: it keeps no delivery record.
 */
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import type { EngineHandle } from "../engine/Module.ts";

/**
 * Waits up to `within` until no delivery is `sent`, and returns the Threads, as `project/name`,
 * that still have one.
 */
export const awaitSentSettled = Effect.fn("quiesce.awaitSentSettled")(
  function* (sql: SqlClient.SqlClient, engine: EngineHandle, within: Duration.Duration) {
    const unsettled = sql<{ readonly project: string; readonly name: string }>`
      SELECT DISTINCT threads.project, threads.name
      FROM deliveries JOIN threads ON threads.thread_id = deliveries.thread_id
      WHERE deliveries.status = 'sent'
      ORDER BY threads.project, threads.name
    `.pipe(Effect.map((rows) => rows.map(({ project, name }) => `${project}/${name}`)));
    // Subscribed before the first read, so a delivery that settles between the two is not missed.
    const settled = Effect.gen(function* () {
      const committed = yield* engine.subscribe;
      if ((yield* unsettled).length === 0) return;
      yield* committed.pipe(
        Stream.mapEffect(() => unsettled),
        Stream.takeUntil((threads) => threads.length === 0),
        Stream.runDrain,
      );
    });
    yield* settled.pipe(Effect.scoped, Effect.timeoutOption(within));
    return yield* unsettled;
  },
  Effect.catchCause((cause) =>
    Effect.logWarning("Could not tell whether sent deliveries settled before the stop", {
      cause: String(cause),
    }).pipe(Effect.as<ReadonlyArray<string>>([])),
  ),
);
