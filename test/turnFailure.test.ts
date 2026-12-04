/**
 * A failed turn keeps why it failed (#420): the class, reset time and label its Driver reports
 * travel through the Turn ledger into the turn's record, which `regent show` prints. A fake pi
 * Driver plays the Harness.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type { PeekEvent } from "../src/headless/operations.ts";
import { setupMessaging } from "./messagingFixture.ts";

const RESETS = "2026-12-03T16:10:00.000Z";

const idleThread = Effect.gen(function* () {
  const fixture = yield* setupMessaging;
  const thread = (yield* fixture.verbs.human.create({ where: { project: "alpha" }, name: "a" }))
    .thread;
  const process = yield* fixture.wake(thread.id);
  return { ...fixture, thread, process };
});

describe("a failed turn's failure", () => {
  it.effect("keeps the class, reset time and label the Driver reported, and Peek shows them", () =>
    Effect.gen(function* () {
      const { regent, drain, thread, process } = yield* idleThread;
      const events = yield* Queue.unbounded<PeekEvent>();
      yield* regent.peek(thread.id).pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      // The stream's first event says the subscription is live.
      yield* Queue.take(events);
      yield* process.startTurn;
      yield* process.endTurn("failed", "API Error: usage limit reached", {
        class: "usage-limit",
        resetsAt: Date.parse(RESETS),
        label: "rate_limit",
      });
      yield* process.handled;
      yield* drain();
      expect((yield* regent.show(thread.id)).recentTurns[0]).toMatchObject({
        status: "failed",
        failure: { class: "usage-limit", resetsAt: RESETS, label: "rate_limit" },
      });
      let peeked = yield* Queue.take(events);
      while (peeked.type !== "turn-ended") peeked = yield* Queue.take(events);
      expect(peeked).toMatchObject({
        outcome: "failed",
        failure: { class: "usage-limit", resetsAt: RESETS, label: "rate_limit" },
      });
    }).pipe(Effect.scoped),
  );

  it.effect("is unknown when the Driver reported none, and the Inbox moves on as before", () =>
    Effect.gen(function* () {
      const { regent, verbs, drain, thread, process } = yield* idleThread;
      yield* process.startTurn;
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Next." });
      yield* drain();
      expect(process.prompts).toHaveLength(1);
      yield* process.endTurn("failed");
      yield* process.handled;
      yield* drain();
      expect(process.prompts.at(-1)).toMatch(/Next\.$/);
      expect((yield* regent.show(thread.id)).recentTurns[0]).toMatchObject({
        status: "failed",
        failure: { class: "unknown", resetsAt: null, label: null },
      });
    }).pipe(Effect.scoped),
  );

  it.effect("is absent from a turn that did not fail", () =>
    Effect.gen(function* () {
      const { regent, drain, thread, process } = yield* idleThread;
      yield* process.startTurn;
      yield* process.endTurn("completed", "Done.");
      yield* process.handled;
      yield* drain();
      expect((yield* regent.show(thread.id)).recentTurns[0]).toMatchObject({
        status: "completed",
        failure: null,
      });
    }).pipe(Effect.scoped),
  );
});
