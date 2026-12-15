/**
 * The Daemon's one block watch (`src/attach/blockWatch.ts`) against the fake layout: one Rex
 * event stream and one batched check for every attach, a close only on Rex's word, and a stream
 * that ends read as nothing at all.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { makeBlockWatch, type WatchedAttach } from "../src/attach/blockWatch.ts";
import { makeFakeLayout } from "./fakeLayout.ts";

/** Lets the watch's fibers run what the last step woke: the fake answers at once. */
const settle = Effect.forEach(Array.from({ length: 50 }), () => Effect.yieldNow, {
  discard: true,
});

const attach = (n: number, block = `block:${n}`): WatchedAttach => ({
  attachId: `attach-${n}`,
  threadId: `thread-${n}`,
  block,
});

const setup = Effect.gen(function* () {
  const fake = makeFakeLayout();
  const closed: Array<string> = [];
  let failClosed = false;
  // The test's own scope owns the watch's; one test closes it early.
  const scope = yield* Scope.fork(yield* Effect.scope);
  const watch = yield* makeBlockWatch({
    layout: fake.layout,
    closed: (watched) =>
      failClosed
        ? Effect.fail("the engine refused it")
        : Effect.sync(() => {
            closed.push(watched.attachId);
          }),
  }).pipe(Scope.provide(scope));
  return {
    fake,
    closed,
    watch,
    scope,
    setFailClosed: (fail: boolean) => {
      failClosed = fail;
    },
  };
});

describe("the block watch", () => {
  it.effect(
    "serves every attach with one stream and one check, and asks Rex nothing while idle",
    () =>
      Effect.gen(function* () {
        const { fake, watch } = yield* setup;
        for (const n of [1, 2, 3]) expect(yield* watch.observe(attach(n))).toBe("open");
        yield* settle;
        expect(fake.streams).toEqual({ running: 1, started: 1 });
        // The start's check, and those 1 s and 5 s later, for a change before Rex subscribed it.
        yield* TestClock.adjust("5 seconds");
        yield* settle;
        const atStart = fake.checks.length;
        expect(fake.checks.at(-1)).toEqual(["block:1", "block:2", "block:3"]);

        // Idle under the backstop: no check at all, where each attach once asked Rex every 2 s.
        yield* TestClock.adjust("23 seconds");
        yield* settle;
        expect(fake.checks).toHaveLength(atStart);
        // A change in a session that holds no watched block asks nothing either.
        yield* fake.change("session:elsewhere");
        expect(fake.checks).toHaveLength(atStart);
        // One in theirs asks once, for all three.
        yield* fake.change();
        expect(fake.checks).toHaveLength(atStart + 1);
        // The backstop asks once 30 s after the last check, on the next of its 2 s ticks.
        yield* TestClock.adjust("32 seconds");
        yield* settle;
        expect(fake.checks).toHaveLength(atStart + 2);
      }).pipe(Effect.scoped),
  );

  it.effect("reports each attach whose block Rex closed, once", () =>
    Effect.gen(function* () {
      const { fake, watch, closed } = yield* setup;
      yield* watch.observe(attach(1));
      yield* watch.observe(attach(2));
      // Two attaches on one block, as a shared TUI and its wait have none, but the watch allows.
      yield* watch.observe(attach(3, "block:1"));
      yield* settle;
      yield* fake.closeBlock("block:1");
      expect(closed.toSorted()).toEqual(["attach-1", "attach-3"]);
      expect(yield* watch.observe(attach(1))).toBe("closed");
      expect(yield* watch.observe(attach(2))).toBe("open");
      yield* fake.change();
      expect(closed).toHaveLength(2);
    }).pipe(Effect.scoped),
  );

  it.effect("reports a close again at the next check when its report failed", () =>
    Effect.gen(function* () {
      const { fake, watch, closed, setFailClosed } = yield* setup;
      yield* watch.observe(attach(1));
      yield* settle;
      setFailClosed(true);
      yield* fake.closeBlock("block:1");
      expect(closed).toEqual([]);
      setFailClosed(false);
      yield* fake.change();
      expect(closed).toEqual(["attach-1"]);
    }).pipe(Effect.scoped),
  );

  it.effect("reads Rex's failure as no answer, never a close (#755)", () =>
    Effect.gen(function* () {
      const { fake, watch, closed } = yield* setup;
      yield* watch.observe(attach(1));
      yield* settle;
      fake.blockOpenFails = true;
      fake.closedBlocks.add("block:1");
      yield* fake.change();
      expect(yield* watch.observe(attach(1))).toEqual({ failed: "no Rex server is running" });
      expect(closed).toEqual([]);
      fake.blockOpenFails = false;
      yield* fake.change();
      expect(closed).toEqual(["attach-1"]);
    }).pipe(Effect.scoped),
  );

  it.effect("asks again within 2 s after Rex failed, and keeps a failure for the next read", () =>
    Effect.gen(function* () {
      const { fake, watch, closed } = yield* setup;
      yield* watch.observe(attach(1));
      yield* settle;
      fake.blockOpenFails = true;
      yield* fake.change();
      // Rex answers again before the attach's watch reads: the failure is still read once.
      fake.blockOpenFails = false;
      yield* fake.change();
      expect(yield* watch.observe(attach(1))).toEqual({ failed: "no Rex server is running" });
      expect(yield* watch.observe(attach(1))).toBe("open");

      // A close Rex could not answer for is found by the next tick, with no event of it.
      fake.blockOpenFails = true;
      fake.closedBlocks.add("block:1");
      yield* fake.change();
      expect(closed).toEqual([]);
      fake.blockOpenFails = false;
      yield* TestClock.adjust("2 seconds");
      yield* settle;
      expect(closed).toEqual(["attach-1"]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "reads a lost stream as nothing: asks Rex every 2 s until it is back, then asks again",
    () =>
      Effect.gen(function* () {
        const { fake, watch, closed } = yield* setup;
        yield* watch.observe(attach(1));
        yield* TestClock.adjust("1 second");
        yield* settle;
        fake.endStreams("rex events exited with code 4: server went away");
        yield* settle;
        expect(fake.streams.running).toBe(0);
        expect(closed).toEqual([]);
        expect(yield* watch.observe(attach(1))).toBe("open");

        // Down: the stream starts again after a 1 s backoff, and is checked again at once.
        const before = fake.checks.length;
        yield* TestClock.adjust("1 second");
        yield* settle;
        expect(fake.streams).toEqual({ running: 1, started: 2 });
        expect(fake.checks.length).toBeGreaterThan(before);

        // It ends again at once: the backoff doubles, and Rex is asked every 2 s meanwhile, so a
        // close while it is down is still found, by the check, not an event.
        fake.endStreams("rex events exited with code 4: server went away");
        yield* settle;
        fake.closedBlocks.add("block:1");
        yield* TestClock.adjust("2 seconds");
        yield* settle;
        expect(closed).toEqual(["attach-1"]);
        expect(fake.streams).toEqual({ running: 1, started: 3 });
      }).pipe(Effect.scoped),
  );

  it.effect(
    "runs the stream only while there is a block to watch, and stops it with its scope",
    () =>
      Effect.gen(function* () {
        const { fake, watch, scope } = yield* setup;
        yield* watch.observe(attach(1));
        yield* watch.observe(attach(2));
        yield* settle;
        yield* watch.forget("attach-1");
        expect(fake.streams.running).toBe(1);
        yield* watch.forget("attach-2");
        expect(fake.streams.running).toBe(0);
        // Nothing is watched: the clock asks nothing.
        const checks = fake.checks.length;
        yield* TestClock.adjust("1 minute");
        yield* settle;
        expect(fake.checks).toHaveLength(checks);

        yield* watch.observe(attach(3));
        yield* settle;
        expect(fake.streams).toEqual({ running: 1, started: 2 });
        expect(fake.checks.at(-1)).toEqual(["block:3"]);
        yield* Scope.close(scope, Exit.void);
        expect(fake.streams.running).toBe(0);
      }).pipe(Effect.scoped),
  );

  it.effect("checks a block it has just been given, whatever session it is in", () =>
    Effect.gen(function* () {
      const { fake, watch, closed } = yield* setup;
      yield* watch.observe(attach(1));
      yield* settle;
      fake.closedBlocks.add("block:2");
      yield* watch.observe(attach(2));
      yield* settle;
      expect(closed).toEqual(["attach-2"]);
    }).pipe(Effect.scoped),
  );
});
