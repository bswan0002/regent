/**
 * A fake hook runner: records each run with its payload, and plays the hook through a handler the
 * test sets, which can call the daemon with the run's credential as a real hook's `regent` would.
 * Without one, every hook succeeds at once.
 */
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import { HOOK_CREDENTIAL_VARIABLE } from "../src/hooks/HookRuns.ts";
import type { HookOutcome, HookRunner } from "../src/hooks/HookRunner.ts";

export interface FakeHookRun {
  readonly argv: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  /** The parsed stdin. */
  readonly payload: {
    readonly event: string;
    readonly hook: string;
    readonly depth: number;
    readonly thread: { readonly id: string; readonly name: string } | null;
    readonly [key: string]: unknown;
  };
  readonly credential: string;
}

export type HookPlay = (run: FakeHookRun) => Effect.Effect<HookOutcome>;

export interface FakeHookRunner {
  readonly runner: HookRunner;
  /** Every run so far, in order. */
  readonly runs: Array<FakeHookRun>;
  /** Waits for the next run after the ones already taken. */
  readonly next: Effect.Effect<FakeHookRun>;
  /** How later runs behave. */
  readonly play: (handler: HookPlay) => void;
}

const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

export const makeFakeHookRunner = (): FakeHookRunner => {
  const queue = Effect.runSync(Queue.unbounded<FakeHookRun>());
  const runs: Array<FakeHookRun> = [];
  let handler: HookPlay = () => Effect.succeed({ ok: true });
  return {
    runs,
    next: Queue.take(queue),
    play: (next) => {
      handler = next;
    },
    runner: (run) =>
      Effect.gen(function* () {
        const recorded: FakeHookRun = {
          argv: run.argv,
          cwd: run.cwd,
          env: run.env,
          timeoutMs: run.timeoutMs,
          payload: (yield* decodeJson(run.input).pipe(Effect.orDie)) as FakeHookRun["payload"],
          credential: run.env[HOOK_CREDENTIAL_VARIABLE] ?? "",
        };
        runs.push(recorded);
        yield* Queue.offer(queue, recorded);
        return yield* handler(recorded);
      }),
  };
};
