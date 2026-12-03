/**
 * A probe domain module for engine tests. Its fake port records every effect execution,
 * as the spec's fake Driver records deliveries. Tests read state only through its query
 * and the recorded calls.
 */
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { eventDefinition, newEvent } from "../src/engine/Event.ts";
import {
  command,
  CommandRejected,
  effect,
  type FollowUp,
  type ModuleFactory,
  projector,
  query,
  stage,
} from "../src/engine/Module.ts";
import { queryOperation } from "../src/engine/Operation.ts";

export interface ProbeCall {
  readonly effectId: string;
  readonly effectType: string;
  readonly key: string;
  readonly attempt: number;
  readonly at: number;
  /** Whether the command that asked for the effect was visible as committed when it ran. */
  readonly sawCommit: boolean;
}

const StartPayload = Schema.Struct({
  key: Schema.String,
  failTimes: Schema.optionalKey(Schema.Number),
  processBound: Schema.optionalKey(Schema.Boolean),
  /** Makes the projector fail inside the transaction, after the effect is enqueued. */
  poison: Schema.optionalKey(Schema.Boolean),
  /** The effect never finishes its first attempt. */
  hang: Schema.optionalKey(Schema.Boolean),
  /** The command also cancels the Thread's unsettled effects. */
  cancelOthers: Schema.optionalKey(Schema.Boolean),
  /** The effect is a timer: it runs no sooner than this. */
  delayMs: Schema.optionalKey(Schema.Number),
  /** How many follow-up effects the effect's report enqueues, each after the last. */
  chain: Schema.optionalKey(Schema.Number),
});
const EffectPayload = Schema.Struct({
  key: Schema.String,
  failTimes: Schema.Number,
  hang: Schema.optionalKey(Schema.Boolean),
  chain: Schema.optionalKey(Schema.Number),
});
const ChainPayload = Schema.Struct({ key: Schema.String, chain: Schema.Number });

const DonePayload = Schema.Struct({ key: Schema.String, attempt: Schema.Number });

/** A probe module declares its own events, as it does its operations: no product definition. */
const ProbeStarted = eventDefinition("probe.started", { payload: StartPayload });
const ProbeDone = eventDefinition("probe.done", { payload: DonePayload });
const ProbeDecided = eventDefinition("probe.decided", {
  payload: Schema.Struct({ first: Schema.Number, second: Schema.Number }),
});
const ProbeCancelled = eventDefinition("probe.cancelled", { payload: Schema.Struct({}) });
const ProbeChained = eventDefinition("probe.chained", { payload: ChainPayload });

class ProbeFailed extends Schema.TaggedError<ProbeFailed>()("ProbeFailed", {
  key: Schema.String,
  attempt: Schema.Number,
}) {
  override get message(): string {
    return `probe ${this.key} failed attempt ${this.attempt}`;
  }
}

/** A probe module may declare its own operations; the engine needs no catalogue for them. */
export const ProbeHistory = queryOperation("probe.history", {
  input: Schema.Struct({ threadId: Schema.String }),
  result: Schema.Array(Schema.Struct({ type: Schema.String, payload: Schema.Unknown })),
});

/** Counts a Thread's `probe.started` events twice, pausing between the reads (`makeProbe`'s `between`). */
export const ProbeCountTwice = queryOperation("probe.count-twice", {
  input: Schema.Struct({ threadId: Schema.String }),
  result: Schema.Struct({ first: Schema.Number, second: Schema.Number }),
});

export const makeProbe = () => {
  const calls: Array<ProbeCall> = [];
  /** `probe.count-twice` has made its first read and waits for `resume`. */
  const between = { read: Deferred.makeUnsafe<void>(), resume: Deferred.makeUnsafe<void>() };
  /** `probe.decide-twice` has made its first read and waits for `resume`. */
  const deciding = { read: Deferred.makeUnsafe<void>(), resume: Deferred.makeUnsafe<void>() };
  /** An effect with `hang` has started its hanging attempt. */
  const hung = Deferred.makeUnsafe<void>();
  /** Waiters for `hanging`, each resolved once that many effects hang. */
  let hangCount = 0;
  const hangWaiters: Array<{ readonly count: number; readonly reached: Deferred.Deferred<void> }> =
    [];
  /** Waits until `count` effects with `hang` have started their hanging attempts. */
  const hanging = (count: number): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (hangCount >= count) return Effect.void;
      const reached = Deferred.makeUnsafe<void>();
      hangWaiters.push({ count, reached });
      return Deferred.await(reached);
    });

  const module: ModuleFactory = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const execute = (claimed: {
      id: string;
      type: string;
      threadId: string | undefined;
      attempt: number;
      payload: typeof EffectPayload.Type;
    }): Effect.Effect<FollowUp, ProbeFailed | SqlError> =>
      Effect.gen(function* () {
        const committed = yield* sql`
          SELECT 1 FROM events WHERE event_type = 'probe.started'
            AND json_extract(payload_json, '$.key') = ${claimed.payload.key}
        `;
        calls.push({
          effectId: claimed.id,
          effectType: claimed.type,
          key: claimed.payload.key,
          attempt: claimed.attempt,
          at: yield* Clock.currentTimeMillis,
          sawCommit: committed.length > 0,
        });
        if (claimed.payload.hang === true && claimed.attempt === 1) {
          yield* Deferred.succeed(hung, undefined);
          hangCount += 1;
          for (const waiter of hangWaiters) {
            if (hangCount >= waiter.count) yield* Deferred.succeed(waiter.reached, undefined);
          }
          return yield* Effect.never;
        }
        if (claimed.attempt <= claimed.payload.failTimes) {
          return yield* new ProbeFailed({ key: claimed.payload.key, attempt: claimed.attempt });
        }
        const chain = claimed.payload.chain ?? 0;
        if (chain > 0) {
          return {
            type: "probe.chain",
            ...(claimed.threadId === undefined ? {} : { threadId: claimed.threadId }),
            payload: { key: claimed.payload.key, chain: chain - 1 },
          };
        }
        return {
          type: "probe.done",
          ...(claimed.threadId === undefined ? {} : { threadId: claimed.threadId }),
          // The attempt makes a re-run's report differ from the first one.
          payload: { key: claimed.payload.key, attempt: claimed.attempt },
        };
      });

    const countStarted = (threadId: string) =>
      sql<{ readonly n: number }>`
        SELECT count(*) AS n FROM events
        WHERE thread_id = ${threadId} AND event_type = 'probe.started'
      `.pipe(Effect.map((rows) => rows[0]!.n));

    return {
      name: "probe",
      commands: {
        "probe.start": command(StartPayload, ({ commandId, payload }) =>
          payload.key.startsWith("reject")
            ? Effect.fail(new CommandRejected({ reason: `Probe ${payload.key} is refused.` }))
            : stage([newEvent(ProbeStarted, payload)]).pipe(
                Effect.as({
                  effects: [
                    {
                      id: `probe:${commandId}`,
                      type: payload.processBound === true ? "probe.bound-effect" : "probe.effect",
                      payload: {
                        key: payload.key,
                        failTimes: payload.failTimes ?? 0,
                        ...(payload.hang === undefined ? {} : { hang: payload.hang }),
                        ...(payload.chain === undefined ? {} : { chain: payload.chain }),
                      },
                      ...(payload.delayMs === undefined ? {} : { delayMs: payload.delayMs }),
                    },
                  ],
                  ...(payload.cancelOthers === true
                    ? { cancelUnsettledEffects: { reason: "Superseded." } }
                    : {}),
                  result: { started: payload.key },
                }),
              ),
        ),
        "probe.chain": command(ChainPayload, ({ commandId, payload }) =>
          stage([newEvent(ProbeChained, payload)]).pipe(
            Effect.as({
              effects: [
                {
                  id: `probe:${commandId}`,
                  type: "probe.effect",
                  payload: { key: payload.key, failTimes: 0, chain: payload.chain },
                },
              ],
            }),
          ),
        ),
        "probe.done": command(DonePayload, ({ payload }) =>
          stage([newEvent(ProbeDone, payload)]).pipe(Effect.as({})),
        ),
        /** Decides from another Thread's `probe.started` count, read twice (`deciding`). */
        "probe.decide-twice": command(
          Schema.Struct({ otherThreadId: Schema.String }),
          ({ payload }) =>
            Effect.gen(function* () {
              const first = yield* countStarted(payload.otherThreadId);
              yield* Deferred.succeed(deciding.read, undefined);
              yield* Deferred.await(deciding.resume);
              const second = yield* countStarted(payload.otherThreadId);
              yield* stage([newEvent(ProbeDecided, { first, second })]);
              return { result: { first, second } };
            }),
        ),
        "probe.cancel": command(Schema.Struct({}), () =>
          stage([newEvent(ProbeCancelled, {})]).pipe(
            Effect.as({ cancelUnsettledEffects: { reason: "Probe cancelled." } }),
          ),
        ),
      },
      projectors: [
        projector(ProbeStarted, (event) =>
          event.payload.poison === true
            ? sql`INSERT INTO no_such_table VALUES (1)`.pipe(Effect.asVoid)
            : Effect.void,
        ),
      ],
      effects: {
        "probe.effect": effect(EffectPayload, { processBound: false, execute }),
        "probe.bound-effect": effect(EffectPayload, { processBound: true, execute }),
      },
      queries: {
        "probe.count-twice": query(ProbeCountTwice, ({ threadId }) =>
          Effect.gen(function* () {
            const count = countStarted(threadId);
            const first = yield* count;
            yield* Deferred.succeed(between.read, undefined);
            yield* Deferred.await(between.resume);
            return { first, second: yield* count };
          }),
        ),
        "probe.history": query(ProbeHistory, ({ threadId }) =>
          sql<{ readonly event_type: string; readonly payload_json: string }>`
            SELECT event_type, payload_json FROM events WHERE thread_id = ${threadId} ORDER BY sequence
          `.pipe(
            Effect.map((rows) =>
              rows.map((row) => ({ type: row.event_type, payload: JSON.parse(row.payload_json) })),
            ),
          ),
        ),
      },
    };
  });

  return { module, calls, between, deciding, hung, hanging };
};

const realPause = TestClock.withLive(Effect.sleep("5 millis"));
const realNow = TestClock.withLive(Clock.currentTimeMillis);

/**
 * Waits for a condition the Daemon reaches asynchronously. With `advance`, also moves the
 * TestClock forward that much on each poll, so retries and timers come due.
 */
export const waitFor = (
  check: () => boolean,
  options: { readonly advance?: Duration.Input; readonly timeoutMs?: number } = {},
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const deadline = (yield* realNow) + (options.timeoutMs ?? 5_000);
    while (!check()) {
      if ((yield* realNow) > deadline) return yield* Effect.die(new Error("waitFor timed out"));
      yield* realPause;
      if (options.advance !== undefined) yield* TestClock.adjust(options.advance);
    }
  });

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/**
 * Reads until the value passes `check`, as `waitFor` does for a plain condition. With `advance`,
 * also moves the TestClock forward that much on each poll.
 */
export const eventually = <A, E>(
  read: Effect.Effect<A, E>,
  check: (value: A) => boolean,
  options: { readonly advance?: Duration.Input; readonly timeoutMs?: number } = {},
): Effect.Effect<A, E> =>
  Effect.gen(function* () {
    const deadline = (yield* realNow) + (options.timeoutMs ?? 5_000);
    while (true) {
      const value = yield* read;
      if (check(value)) return value;
      if ((yield* realNow) > deadline) {
        const shown = yield* encodeJson(value).pipe(Effect.orElseSucceed(() => String(value)));
        return yield* Effect.die(new Error(`eventually timed out; last value ${shown}`));
      }
      yield* realPause;
      if (options.advance !== undefined) yield* TestClock.adjust(options.advance);
    }
  });

/** Lets the Daemon run with no clock movement, to show that something does not happen. */
export const settle: Effect.Effect<void> = Effect.gen(function* () {
  for (let i = 0; i < 10; i++) yield* realPause;
});
