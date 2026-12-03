/**
 * A wait on real time, for work that no Daemon signal marks: an Ink frame rendering, or a
 * subprocess writing its output or exiting. Work the Daemon does after a command is awaited with
 * `drain` (harness.ts), never with this. Once probe.ts's polling helpers are gone (#316), it is
 * the only real-time wait.
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

const realPause = TestClock.withLive(Effect.sleep("5 millis"));
const realNow = TestClock.withLive(Clock.currentTimeMillis);

/**
 * Polls `check` on real time until it holds, and dies naming `reason` after `timeoutMs`.
 * `reason` says what outside the Daemon is being waited for, such as "the TUI renders the row".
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
 * returns it. For Daemon state that another process's work sets, such as a channel server
 * registering as the Thread's Adapter: the drain does not see work in another process.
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
