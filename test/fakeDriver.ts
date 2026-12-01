/**
 * A fake Headless Driver for socket-seam tests. It records every start, prompt, and stop, and
 * the test plays the Harness: it starts and ends turns, reports activity, and exits.
 */
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import {
  DriverError,
  type DriverEvent,
  type HeadlessDriver,
  type ProcessExit,
  type StartSpec,
  type TurnOutcome,
} from "../src/headless/Driver.ts";

export interface FakeProcess {
  readonly pid: number;
  readonly spec: StartSpec;
  readonly sessionRef: string;
  readonly prompts: Array<string>;
  stopRequested: boolean;
  exited: boolean;
  readonly startTurn: Effect.Effect<void>;
  readonly endTurn: (outcome?: TurnOutcome, finalText?: string) => Effect.Effect<void>;
  readonly activity: (
    activity: Extract<DriverEvent, { readonly type: "activity" }>["activity"],
  ) => Effect.Effect<void>;
  readonly changeSession: (sessionRef: string) => Effect.Effect<void>;
  /** The process exits by itself, as on a crash. */
  readonly exit: (code?: number) => Effect.Effect<void>;
}

export interface FakeDriverOptions {
  /** When set, `stop` waits for the test to call `exit`, so it can watch the gap. */
  readonly holdStops?: boolean;
}

export const makeFakeDriver = (options: FakeDriverOptions = {}) => {
  const processes: Array<FakeProcess> = [];
  let nextPid = 900_001;
  let sessions = 0;
  /** Fails this many starts before succeeding. */
  let failStarts = 0;

  const driver: HeadlessDriver = {
    start: (spec) =>
      Effect.gen(function* () {
        if (failStarts > 0) {
          failStarts--;
          return yield* new DriverError({ operation: "start", detail: "fake start failure" });
        }
        const events = yield* Queue.unbounded<DriverEvent, Cause.Done>();
        const exitDeferred = yield* Deferred.make<ProcessExit>();
        const sessionRef = spec.sessionRef ?? `/fake/sessions/${++sessions}.jsonl`;
        const exit = (code: number) =>
          Effect.gen(function* () {
            if (fake.exited) return;
            fake.exited = true;
            yield* Queue.end(events);
            yield* Deferred.succeed(exitDeferred, {
              code,
              detail: `fake exited with code ${code}`,
            });
          });
        const fake: FakeProcess = {
          pid: nextPid++,
          spec,
          sessionRef,
          prompts: [],
          stopRequested: false,
          exited: false,
          startTurn: Queue.offer(events, { type: "turn-started" }).pipe(Effect.asVoid),
          endTurn: (outcome = "completed", finalText) =>
            Queue.offer(events, { type: "turn-ended", outcome, finalText }).pipe(Effect.asVoid),
          activity: (activity) =>
            Queue.offer(events, { type: "activity", activity }).pipe(Effect.asVoid),
          changeSession: (ref) =>
            Queue.offer(events, { type: "session-changed", sessionRef: ref }).pipe(Effect.asVoid),
          exit: (code = 1) => exit(code),
        };
        processes.push(fake);
        yield* Effect.addFinalizer(() => exit(0));
        return {
          pid: fake.pid,
          processStart: `fake-start-${fake.pid}`,
          sessionRef,
          prompt: (text: string) =>
            fake.exited
              ? Effect.fail(new DriverError({ operation: "deliver a prompt", detail: "exited" }))
              : Effect.sync(() => {
                  fake.prompts.push(text);
                  return { disposition: "started" as const };
                }),
          events: Stream.fromQueue(events),
          exited: Deferred.await(exitDeferred),
          stop: Effect.gen(function* () {
            fake.stopRequested = true;
            if (options.holdStops !== true) yield* exit(0);
            return yield* Deferred.await(exitDeferred);
          }),
        };
      }),
  };

  return {
    driver,
    processes,
    /** The newest process. */
    get latest(): FakeProcess {
      const last = processes.at(-1);
      if (last === undefined) throw new Error("No fake process has started");
      return last;
    },
    get prompts(): Array<string> {
      return processes.flatMap((process) => process.prompts);
    },
    failNextStarts: (count: number) => {
      failStarts = count;
    },
  };
};

export type FakeDriver = ReturnType<typeof makeFakeDriver>;
