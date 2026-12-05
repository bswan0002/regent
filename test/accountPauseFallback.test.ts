/**
 * A paused account whose reset time is unknown or far away, and the ways a pause ends early
 * (#425). A limit with no reset time pauses the account for a fallback period that doubles on
 * each fallback in a row; one past 8 days pauses it with no automatic resume. The user's Message gets
 * through, and any turn that completes on the account lifts the pause. pi Threads on the fake
 * driver play the harness, as in `accountPause.test.ts`.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { type AttachSetupOptions, setupAttach } from "./attachFixture.ts";
import { single } from "./delegateFixture.ts";
import type { FakeProcess } from "./fakeDriver.ts";

type Running = Effect.Success<ReturnType<typeof setupAttach>>;

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const setup = (options: AttachSetupOptions = {}) => setupAttach(options);

const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));

const only = <A>(items: ReadonlyArray<A>): A => {
  expect(items).toHaveLength(1);
  return items[0]!;
};

const promptsOf = (daemon: Running, threadId: string) =>
  daemon.fake.processes
    .filter((process) => process.spec.threadId === threadId)
    .flatMap((process) => process.prompts);

const latestOf = (daemon: Running, threadId: string) =>
  daemon.fake.processes.findLast((process) => process.spec.threadId === threadId)!;

/** The process's next turn fails at the usage limit, with the reset time given, if any. */
const failsAtLimit = (daemon: Running, process: FakeProcess, resetsAt?: number) =>
  Effect.gen(function* () {
    yield* process.startTurn;
    yield* process.endTurn("failed", "You've hit your limit.", {
      class: "usage-limit",
      ...(resetsAt === undefined ? {} : { resetsAt }),
    });
    yield* process.handled;
    yield* daemon.world.drain();
  });

/** The user gives the idle Thread a job, and its turn fails at the usage limit. */
const hitsLimit = (daemon: Running, threadId: string, process: FakeProcess, resetsAt?: number) =>
  Effect.gen(function* () {
    yield* daemon.world.verbs.human.send({ to: { ref: threadId }, body: "Big job." });
    yield* daemon.world.drain();
    yield* failsAtLimit(daemon, process, resetsAt);
  });

/** How long, from now, the Thread's account stays paused. */
const pausedFor = (daemon: Running, threadId: string) =>
  Effect.gen(function* () {
    const paused = (yield* daemon.world.regent.show(threadId)).paused;
    expect(paused).toBeDefined();
    const until = DateTime.toEpochMillis(DateTime.makeUnsafe(paused!.until));
    return until - (yield* Clock.currentTimeMillis);
  });

/** The pause lifts at its timer, and the Thread's continuation starts a turn that fails again. */
const resumesIntoLimit = (daemon: Running, threadId: string) =>
  Effect.gen(function* () {
    yield* daemon.world.drain({ advance: true });
    expect((yield* daemon.world.regent.show(threadId)).paused).toBeUndefined();
    const resumed = latestOf(daemon, threadId);
    expect(resumed.prompts.at(-1)).toContain("usage limit");
    yield* failsAtLimit(daemon, resumed);
  });

describe("a usage limit with no reset time", () => {
  it.effect(
    "pauses for 30 minutes, doubling on each fallback in a row up to 5 hours, and starts over after a completed turn",
    () =>
      Effect.gen(function* () {
        const daemon = yield* setup();
        const a = yield* daemon.idleThread;
        yield* hitsLimit(daemon, a.thread.id, a.process);
        expect(yield* pausedFor(daemon, a.thread.id)).toBe(30 * MINUTE);
        expect((yield* daemon.world.regent.show(a.thread.id)).paused).toMatchObject({
          basis: "fallback",
        });
        const item = only(yield* daemon.world.regent.attention());
        expect(item).toMatchObject({ kind: "usage-limit", threadId: a.thread.id });
        expect(item.summary).toContain("about");

        const lengths: Array<number> = [];
        for (let i = 0; i < 5; i++) {
          yield* resumesIntoLimit(daemon, a.thread.id);
          lengths.push(yield* pausedFor(daemon, a.thread.id));
        }
        expect(lengths.map((ms) => ms / MINUTE)).toEqual([60, 120, 240, 300, 300]);
        expect((yield* daemon.world.regent.attention()).map((open) => open.kind)).toEqual([
          "usage-limit",
        ]);

        // The next resume completes its turn: the back-off starts over.
        yield* daemon.world.drain({ advance: true });
        const resumed = latestOf(daemon, a.thread.id);
        yield* resumed.startTurn;
        yield* resumed.endTurn("completed", "Done.");
        yield* resumed.handled;
        yield* daemon.world.drain();
        yield* hitsLimit(daemon, a.thread.id, latestOf(daemon, a.thread.id));
        expect(yield* pausedFor(daemon, a.thread.id)).toBe(30 * MINUTE);
      }).pipe(Effect.scoped),
  );

  it.effect("pauses for usage_limit_fallback_seconds", () =>
    Effect.gen(function* () {
      const daemon = yield* setup({ config: "usage_limit_fallback_seconds = 600\n" });
      const a = yield* daemon.idleThread;
      yield* hitsLimit(daemon, a.thread.id, a.process);
      expect(yield* pausedFor(daemon, a.thread.id)).toBe(10 * MINUTE);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves a running pause as it is: a later failure never shortens it", () =>
    Effect.gen(function* () {
      const daemon = yield* setup();
      const a = yield* daemon.idleThread;
      const b = yield* daemon.idleThread;
      yield* daemon.world.verbs.human.send({ to: { ref: b.thread.id }, body: "Also big." });
      yield* daemon.world.drain();
      yield* b.process.startTurn;
      yield* b.process.handled;
      const resetsAt = (yield* Clock.currentTimeMillis) + 2 * 60 * MINUTE;
      yield* hitsLimit(daemon, a.thread.id, a.process, resetsAt);

      // b's turn was running, and fails with no reset time: the reported reset holds.
      yield* b.process.endTurn("failed", "You've hit your limit.", { class: "usage-limit" });
      yield* b.process.handled;
      yield* daemon.world.drain();
      expect((yield* daemon.world.regent.show(a.thread.id)).paused).toEqual({
        account: expect.any(String),
        until: iso(resetsAt),
      });
    }).pipe(Effect.scoped),
  );
});

describe("a usage limit that resets more than 8 days away", () => {
  it.effect("pauses the account with no automatic resume, and says so", () =>
    Effect.gen(function* () {
      const daemon = yield* setup();
      const a = yield* daemon.idleThread;
      const b = yield* daemon.idleThread;
      const resetsAt = (yield* Clock.currentTimeMillis) + 9 * DAY;
      yield* hitsLimit(daemon, a.thread.id, a.process, resetsAt);
      expect((yield* daemon.world.regent.show(a.thread.id)).paused).toMatchObject({
        until: iso(resetsAt),
        basis: "far",
      });
      const item = only(yield* daemon.world.regent.attention());
      expect(item.summary).toContain("no automatic resume");
      yield* daemon.world.verbs.of(a.process).send({ to: { ref: b.thread.id }, body: "From a." });
      yield* daemon.world.drain();

      yield* TestClock.adjust("10 days");
      yield* daemon.world.drain({ advance: true });

      expect(promptsOf(daemon, a.thread.id)).toHaveLength(2);
      expect(promptsOf(daemon, b.thread.id)).toHaveLength(1);
      expect((yield* daemon.world.regent.show(b.thread.id)).paused).toBeDefined();
      expect((yield* daemon.world.regent.attention()).map((open) => open.kind)).toEqual([
        "usage-limit",
      ]);
    }).pipe(Effect.scoped),
  );
});

describe("during a pause", () => {
  it.effect(
    "delivers the user's Message alone, and its completed turn lifts the pause for the whole account",
    () =>
      Effect.gen(function* () {
        const daemon = yield* setup();
        const a = yield* daemon.idleThread;
        const b = yield* daemon.idleThread;
        const c = yield* daemon.idleThread;
        yield* hitsLimit(daemon, a.thread.id, a.process, (yield* Clock.currentTimeMillis) + DAY);
        yield* daemon.world.verbs.of(c.process).send({ to: { ref: b.thread.id }, body: "From c." });
        yield* daemon.world.drain();
        expect(promptsOf(daemon, b.thread.id)).toHaveLength(1);

        const sent = yield* daemon.world.verbs.human.send({
          to: { ref: b.thread.id },
          body: "Try it.",
        });
        expect(sent.sent.outcome).toBe("woke");
        yield* daemon.world.drain();
        const prompts = promptsOf(daemon, b.thread.id);
        expect(prompts).toHaveLength(2);
        expect(prompts[1]).toContain("Try it.");
        expect(prompts[1]).not.toContain("From c.");
        // Still paused for the others.
        expect((yield* daemon.world.regent.show(c.thread.id)).paused).toBeDefined();

        yield* b.process.startTurn;
        yield* b.process.endTurn("completed", "It works.");
        yield* b.process.handled;
        yield* daemon.world.drain();

        expect((yield* daemon.world.regent.show(c.thread.id)).paused).toBeUndefined();
        expect(yield* daemon.world.regent.attention()).toEqual([]);
        expect(promptsOf(daemon, b.thread.id).at(-1)).toContain("From c.");
        const continued = promptsOf(daemon, a.thread.id).at(-1);
        expect(continued).toContain("usage limit");
        expect(continued).toContain("Continue where you left off.");
      }).pipe(Effect.scoped),
  );

  it.effect("raises no request-stalled for a responder whose account is paused", () =>
    Effect.gen(function* () {
      const daemon = yield* setup({ config: "request_attention_after_seconds = 600\n" });
      const delegated = single(
        (yield* daemon.world.verbs.human.delegate({
          where: { project: "alpha" },
          task: "Stall here.",
        })).delegated,
      );
      const child = yield* daemon.fake.started(delegated.thread.id);
      yield* failsAtLimit(daemon, child, (yield* Clock.currentTimeMillis) + DAY);

      // The Request's watch runs once it is the threshold old, and every minute after.
      yield* TestClock.adjust("1 hour");
      yield* daemon.world.drain();
      expect((yield* daemon.world.regent.show(delegated.thread.id)).paused).toBeDefined();

      expect((yield* daemon.world.regent.attention()).map((item) => item.kind)).toEqual([
        "usage-limit",
      ]);
    }).pipe(Effect.scoped),
  );
});
