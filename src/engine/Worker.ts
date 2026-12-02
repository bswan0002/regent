/**
 * The effect worker: claims outbox rows after commit, runs them, and reports every outcome
 * as a command.
 *
 * Ported from t3code `apps/server/src/orchestration-v2/EffectWorker.ts` (commit 73c1866),
 * MIT, see THIRD_PARTY_NOTICES.md: cancellation armed before the durable re-check, execution
 * raced against cancellation, backoff `min(30 s, 100 ms · 2^(n-1))` up to 5 attempts, and
 * slots that wake on notify or at the next claimable time. regent adds the final-failure
 * command `effect.failed` with id `<effect id>:failed`; t3code only marks the row failed.
 */
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type { Engine } from "./Engine.ts";
import type { ClaimedEffect, FollowUp } from "./Module.ts";
import type { OutboxRow } from "./Outbox.ts";

const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

export const EFFECT_FAILED_COMMAND = "effect.failed";
/** How many times an effect runs before it is failed for good. */
export const MAX_EFFECT_ATTEMPTS = 5;

const backoffMs = (attempt: number): number =>
  Math.min(30_000, 100 * 2 ** Math.max(0, attempt - 1));

export interface WorkerOptions {
  readonly workerId: string;
  readonly maxAttempts?: number;
  readonly slots?: number;
  readonly livenessPollMs?: number;
}

/** After this wait a slot claims other work; the hung effect keeps its row, which blocks only its Thread. */
const SLOT_WAIT = Duration.seconds(30);

export const make = (engine: Engine, options: WorkerOptions) => {
  const { outbox } = engine;
  const { workerId } = options;
  const maxAttempts = Math.max(1, options.maxAttempts ?? MAX_EFFECT_ATTEMPTS);

  const reportFinalFailure = (row: OutboxRow, error: string) =>
    engine
      .dispatch({
        commandId: `${row.effect_id}:failed`,
        type: EFFECT_FAILED_COMMAND,
        ...(row.thread_id === null ? {} : { threadId: row.thread_id }),
        payload: {
          effectId: row.effect_id,
          effectType: row.effect_type,
          error,
          attempts: row.attempt_count,
        },
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logError("Could not report a failed effect", {
            effectId: row.effect_id,
            cause: Cause.pretty(cause),
          }),
        ),
      );

  const reportFollowUp = (row: OutboxRow, followUp: FollowUp | void) =>
    followUp === undefined
      ? Effect.void
      : engine
          .dispatch(
            {
              commandId: `${row.effect_id}:done`,
              type: followUp.type,
              ...(followUp.threadId === undefined ? {} : { threadId: followUp.threadId }),
              payload: followUp.payload,
            },
            followUp.hook === undefined ? {} : { hook: followUp.hook },
          )
          .pipe(
            // A refusal is the domain's answer, not a failed effect.
            Effect.catchTags({
              CommandRejected: (rejection) =>
                Effect.logInfo("An effect's report was rejected", {
                  effectId: row.effect_id,
                  reason: rejection.reason,
                }),
              // The report's id derives from this effect's id, so a conflict means an earlier run of
              // this same effect already reported, and the Daemon died before settling it. The first
              // outcome stands, so settle this run as succeeded. Logged as a warning, because a
              // module whose re-runs report differently should know.
              CommandIdConflict: () =>
                Effect.logWarning(
                  "A re-run effect's outcome was already reported; keeping the first report",
                  {
                    effectId: row.effect_id,
                  },
                ),
            }),
            Effect.asVoid,
          );

  const runOnce = Effect.gen(function* () {
    const row = yield* outbox.claimNext(workerId, yield* Clock.currentTimeMillis);
    if (row === undefined) return false;

    const handler = engine.effectHandler(row.effect_type);
    if (handler === undefined) {
      const error = `This Daemon build has no executor for ${row.effect_type} effects.`;
      yield* reportFinalFailure(row, error);
      yield* outbox.fail(row.effect_id, workerId, { error, now: yield* Clock.currentTimeMillis });
      return true;
    }

    // Arm cancellation before re-reading durable state, closing the read-to-registration race.
    const cancellation = outbox
      .awaitCancellation(row.effect_id)
      .pipe(Effect.as("cancelled" as const));
    if ((yield* outbox.status(row.effect_id)) === "cancelled") {
      yield* outbox.clearCancellation(row.effect_id);
      return true;
    }

    const execution = Effect.gen(function* () {
      const payload = yield* handler.decodePayload(
        yield* decodeJson(row.payload_json).pipe(Effect.orDie),
      );
      const claimed: ClaimedEffect = {
        id: row.effect_id,
        commandId: row.command_id,
        threadId: row.thread_id ?? undefined,
        type: row.effect_type,
        payload,
        attempt: row.attempt_count,
      };
      // @effect-diagnostics-next-line anyUnknownInErrorContext:off -- A Module's executor may fail with anything; the worker retries or fails the effect on any failure.
      const followUp = yield* handler.execute(claimed);
      yield* reportFollowUp(row, followUp);
      return "executed" as const;
    });
    // @effect-diagnostics-next-line anyUnknownInErrorContext:off -- The executor's failure is unknown (see above); only its Cause is used.
    const exit = yield* Effect.exit(Effect.raceFirst(execution, cancellation)).pipe(
      Effect.ensuring(outbox.clearCancellation(row.effect_id)),
    );
    const now = yield* Clock.currentTimeMillis;
    if (Exit.isSuccess(exit)) {
      if (exit.value === "cancelled") return true;
      yield* outbox.succeed(row.effect_id, workerId, now);
      return true;
    }

    const error = Cause.pretty(exit.cause);
    yield* Effect.logWarning("Effect failed", {
      effectId: row.effect_id,
      effectType: row.effect_type,
      attempt: row.attempt_count,
      error,
    });
    if (row.attempt_count >= maxAttempts) {
      yield* reportFinalFailure(row, error);
      yield* outbox.fail(row.effect_id, workerId, { error, now });
    } else {
      yield* outbox.retry(row.effect_id, workerId, {
        error,
        availableAt: now + backoffMs(row.attempt_count),
        now,
      });
    }
    return true;
  });

  /** Runs until interrupted. Fork it in the Daemon's scope. */
  const run: Effect.Effect<void, never, Scope.Scope> = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const slots = Math.max(1, options.slots ?? 2);
    const livenessPollMs = options.livenessPollMs ?? 30_000;
    const slot = Effect.gen(function* () {
      while (true) {
        const attempt = yield* runOnce.pipe(
          Effect.map((worked) => (worked ? ("worked" as const) : ("idle" as const))),
          Effect.catchCause((cause) =>
            Effect.logWarning("Effect worker failed", { cause: Cause.pretty(cause) }).pipe(
              Effect.as("failed" as const),
            ),
          ),
          Effect.forkIn(scope),
        );
        const outcome = yield* Fiber.join(attempt).pipe(
          Effect.timeoutOption(SLOT_WAIT),
          Effect.map(Option.getOrElse(() => "worked" as const)),
        );
        if (outcome === "worked") {
          yield* Effect.yieldNow;
          continue;
        }
        if (outcome === "failed") {
          yield* Effect.sleep(Duration.millis(Math.min(1_000, livenessPollMs)));
          continue;
        }
        const next = yield* outbox.nextClaimableAt.pipe(Effect.orElseSucceed(() => undefined));
        const now = yield* Clock.currentTimeMillis;
        const sleepMs =
          next === undefined ? livenessPollMs : Math.min(livenessPollMs, Math.max(1, next - now));
        yield* Effect.raceFirst(outbox.awaitAvailable, Effect.sleep(Duration.millis(sleepMs)));
      }
    });
    yield* Effect.all(
      Array.from({ length: slots }, () => slot),
      { concurrency: "unbounded", discard: true },
    );
  });

  return { runOnce, run };
};
