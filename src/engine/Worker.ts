/**
 * The effect worker: claims outbox rows after commit, runs them, and reports every outcome
 * as a command.
 *
 * Ported from t3code `apps/server/src/orchestration-v2/EffectWorker.ts` (commit 73c1866),
 * MIT, see THIRD_PARTY_NOTICES.md: cancellation armed before the durable re-check, execution
 * raced against cancellation, backoff `min(30 s, 100 ms · 2^(n-1))` up to 5 attempts, and
 * slots that wake on notify or at the next claimable time. regent adds the final-failure
 * command `effect.failed` with id `<effect id>:failed`; t3code only marks the row failed.
 * `drain` keeps t3code's name, but waits on the slots instead of claiming work itself. It wakes
 * when a slot's claim starts or ends, not on the outbox's notification: that is a queue the slots
 * take from, so a drain waiting on it would take their wakeups.
 * regent also adds watches (#343): an effect that returns `Again` goes back to pending as a timer,
 * unless it supplies a read-only stillQuiet check. The pending row survives a crash while
 * its subsequent quiet deadlines live in memory. Slots and drain consult both schedules.
 */
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type { Engine } from "./Engine.ts";
import { type Again, type ClaimedEffect, type FollowUp, isAgain } from "./Module.ts";
import type { OutboxRow } from "./Outbox.ts";

const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export const EFFECT_FAILED_COMMAND = "effect.failed";
/** How many times an effect runs before it is failed for good. */
export const MAX_EFFECT_ATTEMPTS = 5;

/** A drain saw more effects run than its ceiling: the daemon did not go idle. */
export class DrainCeilingReached extends Schema.TaggedError<DrainCeilingReached>()(
  "DrainCeilingReached",
  {
    ceiling: Schema.Number,
    /** The types of the effects still running or due when the drain gave up. */
    effectTypes: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `The effect worker ran more than ${this.ceiling} effects without going idle; still due: ${this.effectTypes.join(", ") || "none"}.`;
  }
}

/**
 * A drain passed its deadline: an effect it waits for never returned. Names the effects still
 * running against the count the caller declared held, so an expected hold reads apart from a stall.
 */
export class DrainStalled extends Schema.TaggedError<DrainStalled>()("DrainStalled", {
  deadlineMs: Schema.Number,
  /** As the caller declared it (`DrainOptions.held`). */
  held: Schema.Number,
  /** One type per effect this worker was running. */
  running: Schema.Array(Schema.String),
  /** Every type running on any worker, or pending and due. */
  due: Schema.Array(Schema.String),
}) {
  override get message(): string {
    return (
      `The drain did not finish within ${this.deadlineMs} ms. Running: ${this.running.join(", ") || "none"}; ` +
      `held: ${this.held} declared; running or due anywhere: ${this.due.join(", ") || "none"}. A test that holds an ` +
      `effect on purpose awaits its milestone, then drains with held set to the number it holds.`
    );
  }
}

export interface DrainOptions {
  /**
   * Moves the clock to a time when a waiting effect becomes claimable, so the drain goes on
   * through retries, timers, and watches. Tests pass `TestClock.setTime`. Without it, the drain
   * stops at the first effect that is not yet due. It never moves the clock for a quiet watch
   * alone: one whose last run returned `Again` unchanged, with no command committed since that
   * run began, would find nothing again.
   */
  readonly advance?: (to: number) => Effect.Effect<void>;
  /** How many effects may run before the drain fails. */
  readonly maxEffects?: number;
  /**
   * How many effects the caller holds running on purpose, such as a test whose fake driver keeps
   * a steer waiting: the drain returns while that many claims stay in flight. Only rows on other
   * Threads can run meanwhile, since a Thread's running row blocks its later ones. The caller must
   * know the held effects are already running, or the drain may return while one is being claimed.
   */
  readonly held?: number;
  /**
   * Fails the drain with `DrainStalled` if `wait` completes first. Tests pass a real-time sleep of
   * `ms`, under the test timeout: an effect that never returns does not move the TestClock.
   */
  readonly deadline?: { readonly ms: number; readonly wait: Effect.Effect<void> };
}

const DEFAULT_DRAIN_CEILING = 1_000;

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
  const slots = Math.max(1, options.slots ?? 2);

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
              // this same effect already reported, and the daemon died before settling it. The first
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

  // What `drain` watches: claims in progress, effects run, and a signal for each change to them.
  // `quiet` holds each watch whose last run found nothing, with the commit count when it began:
  // until another command commits, its next run would find nothing too.
  const quiet = new Map<string, number>();
  let inFlight = 0;
  let ran = 0;
  let drained = 0;
  let changed = Deferred.makeUnsafe<void>();
  const signalChange = Effect.sync(() => {
    const previous = changed;
    changed = Deferred.makeUnsafe<void>();
    Deferred.doneUnsafe(previous, Exit.void);
  });

  const runAgain = Effect.fn("Worker.runAgain")(function* (
    row: OutboxRow,
    outcome: Again,
    now: number,
    commitsAtClaim: number,
  ) {
    const payloadJson =
      outcome.payload === undefined
        ? undefined
        : yield* encodeJson(outcome.payload).pipe(Effect.orDie);
    const changed = payloadJson !== undefined && payloadJson !== row.payload_json;
    // Install the exclusion before releasing the row: another slot can wake immediately.
    if (!changed && outcome.stillQuiet !== undefined) {
      outbox.watches.set(row.effect_id, {
        due: now + outcome.afterMs,
        interval: outcome.afterMs,
        check: outcome.stillQuiet,
      });
    }
    const settled = yield* outbox
      .again(row.effect_id, workerId, {
        availableAt: now + outcome.afterMs,
        payloadJson: changed ? payloadJson : undefined,
        now,
      })
      .pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (!Exit.isSuccess(exit) || !exit.value) outbox.watches.delete(row.effect_id);
          }),
        ),
      );
    // An entry from before the last commit no longer marks its watch quiet.
    const commits = engine.commits();
    for (const [id, at] of quiet) if (at !== commits) quiet.delete(id);
    if (settled && !changed) quiet.set(row.effect_id, commitsAtClaim);
  });

  const nextDue = (durable: number | undefined, drainAt?: number) => {
    let next = durable;
    for (const [id, watch] of outbox.watches) {
      if (!Number.isFinite(watch.due)) continue;
      if (drainAt !== undefined && watch.due > drainAt && quiet.get(id) === engine.commits())
        continue;
      next = Math.min(next ?? watch.due, watch.due);
    }
    return next;
  };

  const claimAndRun = Effect.gen(function* () {
    const nowAtClaim = yield* Clock.currentTimeMillis;
    for (const [id, watch] of outbox.watches) {
      if (watch.due > nowAtClaim) continue;
      // Reserve synchronously, before another slot can take this check.
      watch.due = Infinity;
      const commits = engine.commits();
      const same = yield* watch
        .check(quiet.get(id) !== commits)
        .pipe(Effect.catchCause(() => Effect.succeed(false)));
      // Cancellation can remove a watch while its check is in flight.
      if (outbox.watches.get(id) !== watch) return true;
      if (same) {
        watch.due = (yield* Clock.currentTimeMillis) + watch.interval;
        quiet.set(id, commits);
      } else {
        outbox.watches.delete(id);
        quiet.delete(id);
      }
      return true;
    }
    const row = yield* outbox.claimNext(workerId, yield* Clock.currentTimeMillis);
    if (row === undefined) return false;
    // A drain holding effects running waits until the claim is recorded, not only begun.
    yield* signalChange;
    const commitsAtClaim = engine.commits();
    quiet.delete(row.effect_id);

    const handler = engine.effectHandler(row.effect_type);
    if (handler === undefined) {
      const error = `This daemon build has no executor for ${row.effect_type} effects.`;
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
      const outcome = yield* handler.execute(claimed);
      if (isAgain(outcome)) return outcome;
      yield* reportFollowUp(row, outcome);
      return "executed" as const;
    });
    // @effect-diagnostics-next-line anyUnknownInErrorContext:off -- The executor's failure is unknown (see above); only its Cause is used.
    const exit = yield* Effect.exit(Effect.raceFirst(execution, cancellation)).pipe(
      Effect.ensuring(outbox.clearCancellation(row.effect_id)),
    );
    const now = yield* Clock.currentTimeMillis;
    if (Exit.isSuccess(exit)) {
      if (exit.value === "cancelled") return true;
      if (exit.value === "executed") {
        yield* outbox.succeed(row.effect_id, workerId, now);
        return true;
      }
      yield* runAgain(row, exit.value, now, commitsAtClaim);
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

  const runOnce = Effect.acquireUseRelease(
    Effect.suspend(() => {
      inFlight += 1;
      return signalChange;
    }),
    () =>
      claimAndRun.pipe(
        Effect.tap((worked) =>
          Effect.sync(() => {
            if (worked) ran += 1;
          }),
        ),
      ),
    () =>
      Effect.suspend(() => {
        inFlight -= 1;
        return signalChange;
      }),
  );

  /**
   * Waits until no effect is running in this worker and none is due, and returns how many ran
   * since the last drain. It never claims work itself; the `run` loop does. Effects a running
   * effect's report enqueues are waited for too. An effect enqueued by a command that commits
   * after the drain found the worker idle is not. Run one drain at a time: each resets the count.
   * With `held`, it waits until only the held claims are running and nothing else is due.
   */
  const drain: (
    options?: DrainOptions,
  ) => Effect.Effect<number, DrainCeilingReached | DrainStalled> = Effect.fn("Worker.drain")(
    function* (options: DrainOptions = {}) {
      const ceiling = options.maxEffects ?? DEFAULT_DRAIN_CEILING;
      const held = Math.max(0, options.held ?? 0);
      const advance = options.advance;
      while (true) {
        if (ran - drained > ceiling) {
          const effectTypes = yield* outbox
            .dueEffectTypes(yield* Clock.currentTimeMillis)
            .pipe(Effect.orDie);
          return yield* new DrainCeilingReached({ ceiling, effectTypes });
        }
        const seen = changed;
        if (inFlight > held) {
          yield* Deferred.await(seen);
          continue;
        }
        const now = yield* Clock.currentTimeMillis;
        const commits = engine.commits();
        const effectIds = [...quiet].flatMap(([id, at]) => (at === commits ? [id] : []));
        const next = nextDue(
          yield* outbox.nextClaimableAt({ effectIds, now }).pipe(Effect.orDie),
          now,
        );
        // A claim began or ended during the read, so the read may be stale.
        if (changed !== seen) continue;
        if (next === undefined) return ran - drained;
        if (next > now && advance === undefined) return ran - drained;
        if (inFlight >= slots) {
          // Held effects fill every slot, so nothing due can run until the caller releases one.
          return yield* Effect.die(
            new Error(
              `Every one of the ${slots} worker slots runs a held effect, and more is due.`,
            ),
          );
        }
        if (next > now && advance !== undefined) yield* advance(next);
        // Wakes a slot whose sleep was set before the clock moved, or that missed the commit's notification.
        yield* outbox.notifyAvailable;
        yield* Deferred.await(seen);
      }
    },
    (untilIdle, options: DrainOptions = {}) => {
      const deadline = options.deadline;
      if (deadline === undefined) return untilIdle;
      const stalled = Effect.gen(function* () {
        yield* deadline.wait;
        const running = yield* outbox.runningEffectTypes(workerId).pipe(Effect.orDie);
        const due = yield* outbox.dueEffectTypes(yield* Clock.currentTimeMillis).pipe(Effect.orDie);
        const held = options.held ?? 0;
        return yield* new DrainStalled({ deadlineMs: deadline.ms, held, running, due });
      });
      return Effect.raceFirst(untilIdle, stalled);
    },
    Effect.ensuring(
      Effect.sync(() => {
        drained = ran;
      }),
    ),
  );

  /** Runs until interrupted. Fork it in the daemon's scope. */
  const run: Effect.Effect<void, never, Scope.Scope> = Effect.gen(function* () {
    const scope = yield* Effect.scope;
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
        const next = nextDue(
          yield* outbox.nextClaimableAt().pipe(Effect.orElseSucceed(() => undefined)),
        );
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

  return { runOnce, run, drain };
};
