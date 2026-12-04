/**
 * Interrupting a headless turn at once or at the next tool boundary, with the acknowledgement
 * timeout that kills a harness that never answers. Time moves only with the TestClock.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { makeInterrupter } from "../src/headless/Interrupter.ts";

const setup = (options: { readonly ack: boolean }) =>
  Effect.gen(function* () {
    const calls = { interrupts: 0, kills: 0 };
    const never = yield* Deferred.make<void>();
    const interrupter = makeInterrupter({
      interrupt: Effect.suspend(() => {
        calls.interrupts++;
        return options.ack ? Effect.void : Deferred.await(never);
      }),
      kill: Effect.sync(() => {
        calls.kills++;
      }),
      ackTimeout: "15 seconds",
      boundaryTimeout: "30 seconds",
    });
    return { calls, interrupter };
  });

describe("the interrupter", () => {
  it.effect("interrupts at once and reports the acknowledgement", () =>
    Effect.gen(function* () {
      const { calls, interrupter } = yield* setup({ ack: true });
      expect(yield* interrupter.interrupt()).toBe("interrupted");
      expect(calls).toEqual({ interrupts: 1, kills: 0 });
    }),
  );

  it.effect("kills the process when the harness never acknowledges", () =>
    Effect.gen(function* () {
      const { calls, interrupter } = yield* setup({ ack: false });
      const running = yield* Effect.forkChild(interrupter.interrupt());
      yield* TestClock.adjust("14 seconds");
      expect(calls.kills).toBe(0);
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(running)).toBe("killed");
      expect(calls).toEqual({ interrupts: 1, kills: 1 });
    }),
  );

  it.effect("waits for the next tool boundary", () =>
    Effect.gen(function* () {
      const { calls, interrupter } = yield* setup({ ack: true });
      const running = yield* Effect.forkChild(interrupter.interrupt({ atToolBoundary: true }));
      yield* TestClock.adjust("10 seconds");
      expect(calls.interrupts).toBe(0);
      yield* interrupter.toolBoundary;
      expect(yield* Fiber.join(running)).toBe("interrupted");
      expect(calls.interrupts).toBe(1);
    }),
  );

  it.effect("interrupts at once when no tool boundary comes in time", () =>
    Effect.gen(function* () {
      const { calls, interrupter } = yield* setup({ ack: true });
      const running = yield* Effect.forkChild(interrupter.interrupt({ atToolBoundary: true }));
      yield* TestClock.adjust("30 seconds");
      expect(yield* Fiber.join(running)).toBe("interrupted");
      expect(calls.interrupts).toBe(1);
    }),
  );

  it.effect("ignores the tool boundary its own abort causes", () =>
    Effect.gen(function* () {
      const { calls, interrupter } = yield* setup({ ack: false });
      const first = yield* Effect.forkChild(interrupter.interrupt());
      // A boundary-armed interrupt joins the one under way instead of arming.
      const second = yield* Effect.forkChild(interrupter.interrupt({ atToolBoundary: true }));
      // pi ends the tool its abort cut with a tool_execution_end.
      yield* interrupter.toolBoundary;
      yield* TestClock.adjust("15 seconds");
      expect(yield* Fiber.join(first)).toBe("killed");
      expect(yield* Fiber.join(second)).toBe("killed");
      expect(calls).toEqual({ interrupts: 1, kills: 1 });
    }),
  );

  it.effect("ignores tool boundaries while nothing is armed", () =>
    Effect.gen(function* () {
      const { calls, interrupter } = yield* setup({ ack: true });
      yield* interrupter.toolBoundary;
      expect(calls.interrupts).toBe(0);
      const running = yield* Effect.forkChild(interrupter.interrupt({ atToolBoundary: true }));
      yield* TestClock.adjust("1 second");
      expect(calls.interrupts).toBe(0);
      yield* interrupter.toolBoundary;
      expect(yield* Fiber.join(running)).toBe("interrupted");
    }),
  );

  it.effect("does not interrupt a turn that ended before its tool boundary", () =>
    Effect.gen(function* () {
      const { calls, interrupter } = yield* setup({ ack: true });
      const waiting = yield* interrupter.interrupt({ atToolBoundary: true }).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* interrupter.turnEnded;
      expect(yield* Fiber.join(waiting)).toBe("idle");
      expect(calls).toEqual({ interrupts: 0, kills: 0 });
    }),
  );
});

describe("an attach's interrupt at the next tool boundary", () => {
  it.effect("interrupts at once when the user hurries it", () =>
    Effect.gen(function* () {
      const { calls, interrupter } = yield* setup({ ack: true });
      const signal = yield* Deferred.make<"now" | "stand-down">();
      const running = yield* Effect.forkChild(
        interrupter.interruptForAttach(Deferred.await(signal)),
      );
      yield* TestClock.adjust("5 seconds");
      expect(calls.interrupts).toBe(0);
      yield* Deferred.succeed(signal, "now");
      expect(yield* Fiber.join(running)).toBe("interrupted");
      expect(calls.interrupts).toBe(1);
    }),
  );

  it.effect("stands down without interrupting when the attach is called off", () =>
    Effect.gen(function* () {
      const { calls, interrupter } = yield* setup({ ack: true });
      const signal = yield* Deferred.make<"now" | "stand-down">();
      const running = yield* Effect.forkChild(
        interrupter.interruptForAttach(Deferred.await(signal)),
      );
      yield* TestClock.adjust("5 seconds");
      yield* Deferred.succeed(signal, "stand-down");
      expect(yield* Fiber.join(running)).toBe("stood-down");
      // The boundary that comes later interrupts nothing.
      yield* interrupter.toolBoundary;
      yield* TestClock.adjust("30 seconds");
      expect(calls).toEqual({ interrupts: 0, kills: 0 });
    }),
  );

  it.effect("cannot stand down an interrupt already under way", () =>
    Effect.gen(function* () {
      const { calls, interrupter } = yield* setup({ ack: false });
      const signal = yield* Deferred.make<"now" | "stand-down">();
      const running = yield* Effect.forkChild(
        interrupter.interruptForAttach(Deferred.await(signal)),
      );
      yield* Effect.yieldNow;
      yield* interrupter.toolBoundary;
      yield* Effect.yieldNow;
      yield* Deferred.succeed(signal, "stand-down");
      yield* TestClock.adjust("15 seconds");
      expect(yield* Fiber.join(running)).toBe("killed");
      expect(calls).toEqual({ interrupts: 1, kills: 1 });
    }),
  );
});
