/**
 * The polling waits on real time, for work that no daemon signal marks: an Ink frame rendering, or
 * another process writing, registering, or exiting. Await the daemon's own work with `drain`
 * (harness.ts), never with these. Lint bars polling loops in tests and test/ helpers; only this
 * file suppresses that rule. Each call's `reason` names the outside work it waits for.
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

/** The TestClock `it.effect` installs, or undefined under `it.live`, which runs on the real clock. */
const testClock = Effect.withFiber((fiber) => {
  const clock = fiber.getRef(Clock.Clock);
  return Effect.succeed("withLive" in clock ? (clock as TestClock.TestClock) : undefined);
});

const realPause = Effect.flatMap(testClock, (test) => {
  // oxlint-disable-next-line regent/no-real-time-wait-in-tests -- under it.live, the clock is real: the poll interval for work outside the daemon (see the header).
  if (test === undefined) return Effect.sleep("5 millis");
  // oxlint-disable-next-line regent/no-real-time-wait-in-tests -- the poll interval for work outside the daemon (see the header).
  return test.withLive(Effect.sleep("5 millis"));
});
/** Completes after `ms` of real time, under `it.effect` as under `it.live`: a deadline, not a poll. */
export const realDeadline = (ms: number): Effect.Effect<void> =>
  Effect.flatMap(testClock, (test) => {
    // oxlint-disable-next-line regent/no-real-time-wait-in-tests -- a deadline on real time for work that may never return (see the header).
    if (test === undefined) return Effect.sleep(ms);
    // oxlint-disable-next-line regent/no-real-time-wait-in-tests -- a deadline on real time for work that may never return (see the header).
    return test.withLive(Effect.sleep(ms));
  });
const realNow = Effect.flatMap(testClock, (test) =>
  test === undefined ? Clock.currentTimeMillis : test.withLive(Clock.currentTimeMillis),
);

/**
 * Polls `check` on real time until it holds, and dies naming `reason` after `timeoutMs`.
 * `reason` says what outside the daemon is being waited for, such as "the TUI renders the row".
 */
export const waitOutsideDaemon = (
  reason: string,
  check: () => boolean,
  options: { readonly timeoutMs?: number } = {},
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const deadline = (yield* realNow) + (options.timeoutMs ?? 5_000);
    while (!check()) {
      if ((yield* realNow) > deadline) {
        return yield* Effect.die(new Error(`Timed out waiting until ${reason}`));
      }
      yield* realPause;
    }
  });

/**
 * Reads until the value passes `check`, as `waitOutsideDaemon` does for a plain condition, and
 * returns it. For daemon state that another process's work sets, such as a channel server
 * registering as the Thread's adapter: the drain does not see work in another process.
 */
export const readOutsideDaemon = <A, E, R>(
  reason: string,
  read: Effect.Effect<A, E, R>,
  check: (value: A) => boolean,
  options: { readonly timeoutMs?: number } = {},
): Effect.Effect<A, E, R> =>
  Effect.gen(function* () {
    const deadline = (yield* realNow) + (options.timeoutMs ?? 5_000);
    while (true) {
      const value = yield* read;
      if (check(value)) return value;
      if ((yield* realNow) > deadline) {
        return yield* Effect.die(new Error(`Timed out waiting until ${reason}`));
      }
      yield* realPause;
    }
  });
