/**
 * A fake wait runner (#710): records each start, spawns nothing, and plays the command's end when
 * the test says. `end` returns once the daemon has recorded the end, so a drain after it delivers
 * the return Message. A second start of the same wait records nothing and returns the first pid,
 * as the process runner does. A kill records the wait, then plays its watch hearing the command
 * die (`lost`), as the process runner's watch would, which the daemon must leave to the killer.
 * A killed wait's command stays dead: a later daemon's watch of it hears it gone at once (#731).
 */
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Option from "effect/Option";
import type { WaitEnd, WaitHandle, WaitRunner, WaitSpawn } from "../src/waits/WaitRunner.ts";

export interface FakeWaitRun extends WaitSpawn {
  readonly pid: number;
}

/** How the command ended: an exit code and output, or a whole end. */
type Played = { readonly code: number; readonly tail?: string } | WaitEnd;

export interface FakeWaitRunner {
  readonly runner: WaitRunner;
  /** Every start so far, in order. */
  readonly runs: Array<FakeWaitRun>;
  /** Waits for the next start after the ones already taken. */
  readonly next: Effect.Effect<FakeWaitRun>;
  /**
   * Ends the wait's command, once the daemon watches it, and returns once the end is recorded. A
   * wait a kill ended has no command left: its end does nothing.
   */
  readonly end: (waitId: string, played: Played) => Effect.Effect<void>;
  /** Every kill so far, in order: the captured pid's process group. */
  readonly kills: Array<WaitHandle>;
  /** Sets the output a kill of the wait reads back as its tail. */
  readonly output: (waitId: string, tail: string) => void;
}

interface Watcher {
  readonly report: (end: WaitEnd) => Effect.Effect<void>;
  readonly done: Deferred.Deferred<void>;
}

export const makeFakeWaitRunner = (): FakeWaitRunner => {
  const queue = Effect.runSync(Queue.unbounded<FakeWaitRun>());
  const runs: Array<FakeWaitRun> = [];
  /** Each wait's current watch, or the end waiting for one, as a daemon restart replaces it. */
  const watchers = new Map<string, Deferred.Deferred<Watcher>>();
  const watcherOf = (waitId: string) => {
    let watcher = watchers.get(waitId);
    if (watcher === undefined) {
      watcher = Deferred.makeUnsafe<Watcher>();
      watchers.set(waitId, watcher);
    }
    return watcher;
  };
  let nextPid = 40_000;
  const kills: Array<WaitHandle> = [];
  const outputs = new Map<string, string>();
  /** The waits a kill has signalled: their command is gone, as a SIGTERM leaves it. */
  const dead = new Set<string>();
  return {
    runs,
    kills,
    output: (waitId, tail) => void outputs.set(waitId, tail),
    next: Queue.take(queue),
    runner: {
      start: (spawn) =>
        Effect.gen(function* () {
          const earlier = runs.find((run) => run.waitId === spawn.waitId);
          if (earlier !== undefined) return { pid: earlier.pid };
          const run = { ...spawn, pid: nextPid++ };
          runs.push(run);
          yield* Queue.offer(queue, run);
          return { pid: run.pid };
        }),
      watch: (wait, report) =>
        Effect.gen(function* () {
          if (dead.has(wait.waitId)) {
            return yield* report({
              ending: { kind: "lost", detail: "It ended without recording an exit status." },
              tail: "",
            });
          }
          const done = yield* Deferred.make<void>();
          // A later daemon's watch replaces an earlier one's.
          if (!(yield* Deferred.succeed(watcherOf(wait.waitId), { report, done }))) {
            watchers.set(wait.waitId, Deferred.makeUnsafe<Watcher>());
            yield* Deferred.succeed(watcherOf(wait.waitId), { report, done });
          }
          const watcherSlot = watcherOf(wait.waitId);
          // A daemon that stops takes its watch along: an end played after waits for the next.
          yield* Deferred.await(done).pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                if (watchers.get(wait.waitId) === watcherSlot) watchers.delete(wait.waitId);
              }),
            ),
          );
        }),
      kill: (wait) =>
        Effect.gen(function* () {
          kills.push(wait);
          dead.add(wait.waitId);
          const watcher = yield* Deferred.poll(watcherOf(wait.waitId));
          if (Option.isSome(watcher)) {
            const { report, done } = yield* watcher.value;
            yield* report({
              ending: { kind: "lost", detail: "It was killed by SIGTERM." },
              tail: "",
            });
            yield* Deferred.succeed(done, undefined);
            // That watch has ended: a later kill, as a restarted daemon's, plays no other.
            watchers.delete(wait.waitId);
          }
          return { tail: outputs.get(wait.waitId) ?? "" };
        }),
    },
    end: (waitId, played) =>
      Effect.gen(function* () {
        // A kill ended it already: there is no command left to end.
        if (dead.has(waitId)) return;
        const watcher = yield* Deferred.await(watcherOf(waitId));
        yield* watcher.report(
          "ending" in played
            ? played
            : { ending: { kind: "exited", code: played.code }, tail: played.tail ?? "" },
        );
        yield* Deferred.succeed(watcher.done, undefined);
      }),
  };
};
