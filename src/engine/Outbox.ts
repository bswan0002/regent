/**
 * The effect outbox: effects a committed command asked for, run by the worker after commit.
 *
 * Ported from t3code `apps/server/src/orchestration-v2/EffectOutbox.ts` (commit 73c1866),
 * MIT, see THIRD_PARTY_NOTICES.md. Kept: in-order claims per Thread, the release of a claim guarded by
 * `claim_owner`, cancellation signals armed at claim, and the process-loss reconcile.
 * Dropped: title-generation slots and restart-continuation exclusions, which regent lacks.
 * Deviation: a timer (an effect enqueued with `delayMs`, not yet tried) does not hold back the
 * Thread's effects that are due before it (#51), so in-order claims hold among due effects only.
 */
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type * as Statement from "effect/sql/Statement";
import * as NodeSqliteClient from "../sqlite/NodeSqliteClient.ts";
import type { NewEffect } from "./Module.ts";

export type EffectStatus = "pending" | "running" | "succeeded" | "failed" | "cancelled";

export interface OutboxRow {
  readonly effect_id: string;
  readonly command_id: string;
  readonly thread_id: string | null;
  readonly effect_type: string;
  readonly payload_json: string;
  readonly status: EffectStatus;
  readonly attempt_count: number;
  readonly available_at: number;
  readonly claim_owner: string | null;
  readonly last_error: string | null;
}

/** Rows a drain passes over while they are not yet due: its quiet watches. */
export interface Skip {
  readonly effectIds: ReadonlyArray<string>;
  readonly now: number;
}

/** A pending row with a cheaper way to tell whether its executor needs to run.
 * Losing this map on restart makes the original deadline authoritative again. */
export interface Watch {
  due: number;
  readonly interval: number;
  readonly check: (commandsCommitted: boolean) => Effect.Effect<boolean>;
}

export interface Outbox {
  readonly watches: Map<string, Watch>;
  /** Inside the command's transaction. */
  readonly enqueue: (input: {
    readonly commandId: string;
    readonly threadId: string | undefined;
    readonly effects: ReadonlyArray<NewEffect>;
    readonly now: number;
  }) => Effect.Effect<void, SqlError>;
  /**
   * Inside the command's transaction. Spares the effects `commandId` itself enqueued.
   * Returns the ids it cancelled.
   */
  readonly cancelPending: (input: {
    readonly commandId: string;
    readonly threadId: string | undefined;
    readonly effectTypes: ReadonlyArray<string> | undefined;
    readonly spareEffectTypes?: ReadonlyArray<string> | undefined;
    /** Other Threads to cancel for instead of the command's own (a cascade, #50). */
    readonly threadIds?: ReadonlyArray<string> | undefined;
    /** Only effects not yet claimed. */
    readonly pendingOnly?: boolean | undefined;
    readonly reason: string;
    readonly now: number;
  }) => Effect.Effect<ReadonlyArray<string>, SqlError>;
  /** After commit. */
  readonly signalCancellations: (effectIds: ReadonlyArray<string>) => Effect.Effect<void>;
  readonly notifyAvailable: Effect.Effect<void>;
  readonly awaitAvailable: Effect.Effect<void>;
  readonly claimNext: (
    workerId: string,
    now: number,
  ) => Effect.Effect<OutboxRow | undefined, SqlError>;
  /**
   * When the next effect becomes claimable. `skip` leaves out the named rows while they are not
   * yet due, and lets them hold back none of their Thread's later rows: `drain`'s quiet watches.
   * Once the clock reaches a later row, a skipped row is due first, so it still runs first.
   */
  readonly nextClaimableAt: (skip?: Skip) => Effect.Effect<number | undefined, SqlError>;
  /** The types of the effects running, or pending and due at `now`, for a drain's error. */
  readonly dueEffectTypes: (now: number) => Effect.Effect<ReadonlyArray<string>, SqlError>;
  /** The type of each effect this worker has claimed and not yet settled, for a drain's error. */
  readonly runningEffectTypes: (workerId: string) => Effect.Effect<ReadonlyArray<string>, SqlError>;
  readonly awaitCancellation: (effectId: string) => Effect.Effect<void>;
  readonly clearCancellation: (effectId: string) => Effect.Effect<void>;
  readonly status: (effectId: string) => Effect.Effect<EffectStatus | undefined, SqlError>;
  readonly succeed: (
    effectId: string,
    workerId: string,
    now: number,
  ) => Effect.Effect<boolean, SqlError>;
  readonly retry: (
    effectId: string,
    workerId: string,
    input: { readonly error: string; readonly availableAt: number; readonly now: number },
  ) => Effect.Effect<boolean, SqlError>;
  /** A watch runs again (`Module.ts` `Again`): pending at `availableAt`, its attempts reset. */
  readonly again: (
    effectId: string,
    workerId: string,
    input: {
      readonly availableAt: number;
      readonly payloadJson: string | undefined;
      readonly now: number;
    },
  ) => Effect.Effect<boolean, SqlError>;
  readonly fail: (
    effectId: string,
    workerId: string,
    input: { readonly error: string; readonly now: number },
  ) => Effect.Effect<boolean, SqlError>;
  /**
   * After a daemon ended, before per-Thread recovery: cancel every pending process-bound
   * effect, since its process is gone (t3code `EffectOutbox.ts:556-588`).
   */
  readonly cancelProcessBound: (input: {
    readonly processBoundTypes: ReadonlyArray<string>;
    readonly now: number;
  }) => Effect.Effect<number, SqlError>;
  /**
   * After per-Thread recovery, before the worker starts: requeue the replay-safe effects that
   * were running when the daemon ended.
   */
  readonly requeueReplaySafe: (now: number) => Effect.Effect<number, SqlError>;
}

export const make: (sql: SqlClient.SqlClient) => Effect.Effect<Outbox> = Effect.fn("Outbox.make")(
  function* (sql) {
    const watches = new Map<string, Watch>();
    const available = yield* Queue.dropping<void>(64);
    const cancellationSignals = new Map<string, Deferred.Deferred<void>>();
    const notifyAvailable = Queue.offer(available, undefined).pipe(Effect.asVoid);

    // A row is claimable only when no earlier pending row and no running row exist for its
    // Thread, so retry backoff holds back the Thread's later effects. A timer (an effect enqueued
    // with `delayMs` and not yet tried) holds back only effects due after it, so a question's
    // timer never delays the Thread's deliveries (#51). `skip` names rows that hold back nothing
    // while they are not yet due: `drain`'s quiet watches (#443).
    const notSkipped = (skip: Skip | undefined, row: "active" | "candidate") => {
      if (skip === undefined || skip.effectIds.length === 0) return sql`1 = 1`;
      const ids = sql.in(skip.effectIds);
      return row === "active"
        ? sql`NOT (active.available_at > ${skip.now} AND active.effect_id IN ${ids})`
        : sql`NOT (candidate.available_at > ${skip.now} AND candidate.effect_id IN ${ids})`;
    };

    // Sleeping watches neither claim a slot nor delay later work for the same Thread.
    const awake = (alias: "active" | "candidate") =>
      watches.size === 0
        ? sql`1 = 1`
        : sql`NOT (${sql.in(`${alias}.effect_id`, [...watches.keys()])})`;

    const claimable = (availableBefore: number | undefined, skip?: Skip) => sql`
      ${availableBefore === undefined ? sql`1 = 1` : sql`candidate.available_at <= ${availableBefore}`}
      AND candidate.status = 'pending' AND ${awake("candidate")}
      AND NOT EXISTS (
        SELECT 1 FROM effect_outbox AS active
        WHERE active.thread_id IS candidate.thread_id
          AND (
            active.status = 'running'
            OR (
              active.status = 'pending' AND ${awake("active")} AND active.rowid < candidate.rowid
              AND NOT (active.attempt_count = 0 AND active.available_at > candidate.available_at)
              AND ${notSkipped(skip, "active")}
            )
          )
      )
    `;

    const cancellationSignal = (effectId: string) => {
      const existing = cancellationSignals.get(effectId);
      if (existing !== undefined) return existing;
      const created = Deferred.makeUnsafe<void>();
      cancellationSignals.set(effectId, created);
      return created;
    };

    const release = (effectId: string, workerId: string, set: Statement.Statement<unknown>) =>
      sql<{ readonly effect_id: string }>`
        UPDATE effect_outbox SET ${set}
        WHERE effect_id = ${effectId} AND status = 'running' AND claim_owner = ${workerId}
        RETURNING effect_id
      `.pipe(
        Effect.tap((rows) =>
          rows.length === 1
            ? Effect.sync(() => cancellationSignals.delete(effectId)).pipe(
                Effect.andThen(notifyAvailable),
              )
            : Effect.void,
        ),
        Effect.map((rows) => rows.length === 1),
      );

    return {
      watches,
      enqueue: ({ commandId, threadId, effects, now }) =>
        Effect.forEach(
          effects,
          (effect) => sql`
            INSERT INTO effect_outbox (
              effect_id, command_id, thread_id, effect_type, payload_json,
              status, attempt_count, available_at, created_at, updated_at
            ) VALUES (
              ${effect.id}, ${commandId}, ${effect.threadId === undefined ? (threadId ?? null) : effect.threadId}, ${effect.type},
              ${JSON.stringify(effect.payload ?? null)}, 'pending', 0,
              ${now + (effect.delayMs ?? 0)}, ${now}, ${now}
            )
            ON CONFLICT (effect_id) DO NOTHING
          `,
          { discard: true },
        ),
      // Deviation from t3code's `cancelUnsettledEffects`: `spareEffectTypes` leaves effects that
      // act for other Threads, such as a Reply's delivery to its requester (#48).
      // Also a deviation: `threadIds` and `pendingOnly` serve a stop or archive cascade (#50).
      cancelPending: ({
        commandId,
        threadId,
        effectTypes,
        spareEffectTypes,
        threadIds,
        pendingOnly,
        reason,
        now,
      }) =>
        (effectTypes !== undefined && effectTypes.length === 0) ||
        (threadIds !== undefined && threadIds.length === 0)
          ? Effect.succeed([])
          : sql<{ readonly effect_id: string }>`
              UPDATE effect_outbox
              SET status = 'cancelled', claim_owner = NULL, completed_at = ${now},
                  updated_at = ${now}, last_error = ${reason}
              WHERE ${
                threadIds === undefined
                  ? sql`thread_id IS ${threadId ?? null}`
                  : sql.in("thread_id", threadIds)
              }
                AND command_id != ${commandId}
                AND ${pendingOnly === true ? sql`status = 'pending'` : sql`status IN ('pending', 'running')`}
                AND ${effectTypes === undefined ? sql`1 = 1` : sql.in("effect_type", effectTypes)}
                AND ${
                  spareEffectTypes === undefined || spareEffectTypes.length === 0
                    ? sql`1 = 1`
                    : sql`NOT (${sql.in("effect_type", spareEffectTypes)})`
                }
              RETURNING effect_id
            `.pipe(Effect.map((rows) => rows.map((row) => row.effect_id))),
      signalCancellations: Effect.fn("Outbox.signalCancellations")(function* (effectIds) {
        for (const effectId of effectIds) {
          watches.delete(effectId);
          const signal = cancellationSignals.get(effectId);
          if (signal !== undefined) yield* Deferred.succeed(signal, undefined);
        }
        if (effectIds.length > 0) yield* notifyAvailable;
      }),
      notifyAvailable,
      awaitAvailable: Queue.take(available),
      claimNext: (workerId, now) =>
        sql<OutboxRow>`
          UPDATE effect_outbox
          SET status = 'running', attempt_count = attempt_count + 1,
              claim_owner = ${workerId}, updated_at = ${now}, last_error = NULL
          WHERE effect_id = (
            SELECT candidate.effect_id FROM effect_outbox AS candidate
            WHERE ${claimable(now)}
            ORDER BY candidate.available_at ASC, candidate.rowid ASC
            LIMIT 1
          )
          RETURNING *
        `.pipe(
          Effect.map((rows) => {
            const row = rows[0];
            if (row !== undefined)
              cancellationSignals.set(row.effect_id, Deferred.makeUnsafe<void>());
            return row;
          }),
        ),
      nextClaimableAt: (skip) =>
        sql<{ readonly available_at: number | null }>`
        SELECT MIN(candidate.available_at) AS available_at
        FROM effect_outbox AS candidate
        WHERE ${claimable(undefined, skip)} AND ${notSkipped(skip, "candidate")}
      `.pipe(
          NodeSqliteClient.readOnly,
          Effect.map((rows) => rows[0]?.available_at ?? undefined),
        ),
      dueEffectTypes: (now) =>
        sql<{ readonly effect_type: string }>`
          SELECT DISTINCT effect_type FROM effect_outbox
          WHERE status = 'running' OR (status = 'pending' AND available_at <= ${now})
          ORDER BY effect_type
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.map((rows) => rows.map((row) => row.effect_type)),
        ),
      runningEffectTypes: (workerId) =>
        sql<{ readonly effect_type: string }>`
          SELECT effect_type FROM effect_outbox
          WHERE status = 'running' AND claim_owner = ${workerId}
          ORDER BY effect_type
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.map((rows) => rows.map((row) => row.effect_type)),
        ),
      awaitCancellation: (effectId) => Deferred.await(cancellationSignal(effectId)),
      clearCancellation: (effectId) => Effect.sync(() => cancellationSignals.delete(effectId)),
      status: (effectId) =>
        sql<{ readonly status: EffectStatus }>`
          SELECT status FROM effect_outbox WHERE effect_id = ${effectId}
        `.pipe(Effect.map((rows) => rows[0]?.status)),
      succeed: (effectId, workerId, now) =>
        release(
          effectId,
          workerId,
          sql`status = 'succeeded', claim_owner = NULL, completed_at = ${now}, updated_at = ${now}, last_error = NULL`,
        ),
      retry: (effectId, workerId, { error, availableAt, now }) =>
        release(
          effectId,
          workerId,
          sql`status = 'pending', available_at = ${availableAt}, claim_owner = NULL, updated_at = ${now}, last_error = ${error}`,
        ),
      again: (effectId, workerId, { availableAt, payloadJson, now }) =>
        release(
          effectId,
          workerId,
          sql`status = 'pending', attempt_count = 0, available_at = ${availableAt}, claim_owner = NULL, updated_at = ${now}, last_error = NULL${
            payloadJson === undefined ? sql`` : sql`, payload_json = ${payloadJson}`
          }`,
        ),
      fail: (effectId, workerId, { error, now }) =>
        release(
          effectId,
          workerId,
          sql`status = 'failed', claim_owner = NULL, completed_at = ${now}, updated_at = ${now}, last_error = ${error}`,
        ),
      cancelProcessBound: Effect.fn("Outbox.cancelProcessBound")(function* ({
        processBoundTypes,
        now,
      }) {
        if (processBoundTypes.length === 0) return 0;
        const cancelled = yield* sql`
          UPDATE effect_outbox
          SET status = 'cancelled', claim_owner = NULL, completed_at = ${now}, updated_at = ${now},
              last_error = 'Cancelled because the daemon ended before the effect completed.'
          WHERE status IN ('pending', 'running') AND ${sql.in("effect_type", processBoundTypes)}
          RETURNING effect_id
        `;
        return cancelled.length;
      }),
      requeueReplaySafe: Effect.fn("Outbox.requeueReplaySafe")(function* (now) {
        const requeued = yield* sql`
          UPDATE effect_outbox
          SET status = 'pending', claim_owner = NULL, available_at = ${now}, updated_at = ${now},
              last_error = 'Requeued after the previous daemon ended.'
          WHERE status = 'running'
          RETURNING effect_id
        `;
        return requeued.length;
      }),
    } satisfies Outbox;
  },
);
