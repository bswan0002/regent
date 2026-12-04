/**
 * Delivery modes `steer` and `interrupt` for Headless Threads (ticket #8), driven over the
 * Daemon socket as the CLI drives it, with a fake Driver playing the Harness.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type { FakeDriverOptions } from "./fakeDriver.ts";
import { makeWorld } from "./world.ts";
import type { PeekEvent } from "../src/headless/operations.ts";

const MODEL = "openai-codex/gpt-6.2-sol";
/** How long a Harness may take to acknowledge an interrupt (`Interrupter.ts`). */
const ACK_TIMEOUT_MS = 15_000;

const setup = (options: FakeDriverOptions = {}) =>
  Effect.gen(function* () {
    const world = yield* makeWorld({
      projects: { alpha: `[defaults]\nharness = "pi"\nmodel = "${MODEL}"\n` },
      pi: options,
      drivers: ({ pi }) => ({ pi: pi.driver }),
    });
    /** Queries, and the Daemon commands no verb runs. Verbs run through `verbs` (#249). */
    const regent = {
      show: world.regent.show,
      messages: world.regent.messages,
      peek: world.regent.peek,
    };
    return { fake: world.pi, regent, verbs: world.verbs, drain: world.drain };
  });

/** A Thread whose Headless process is in a turn started by a first Message. */
const busyThread = (options: FakeDriverOptions = {}) =>
  Effect.gen(function* () {
    const { fake, regent, verbs, drain } = yield* setup(options);
    const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
    yield* verbs.human.send({ to: { ref: thread.id }, body: "First task." });
    yield* drain();
    expect(fake.processes).toHaveLength(1);
    expect(fake.latest.prompts).toHaveLength(1);
    yield* fake.latest.startTurn;
    yield* fake.latest.handled;
    yield* drain();
    expect((yield* regent.show(thread.id)).recentTurns).toHaveLength(1);
    return { fake, regent, verbs, drain, thread, process: fake.latest };
  });

describe("steer", () => {
  it.effect("delivers into the running turn and counts as steered once the Harness reads it", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs, drain, thread, process } = yield* busyThread();

      const sent = (yield* verbs.human.send({
        to: { ref: thread.id },
        body: "Use the other API.",
        mode: "steer",
      })).sent;
      expect(sent.outcome).toBe("steer-requested");
      yield* drain();
      expect(process.steers).toHaveLength(1);
      expect(process.steers[0]!.text).toBe("Use the other API.");
      expect(fake.prompts).toHaveLength(1);
      expect(yield* regent.messages(thread.id)).toContainEqual([
        "Use the other API.",
        "steer-requested",
        "delivering",
      ]);

      yield* process.readSteer(process.steers[0]!.ref);
      yield* process.handled;
      yield* drain();
      expect(yield* regent.messages(thread.id)).toContainEqual([
        "Use the other API.",
        "steered",
        "delivered",
      ]);

      // Read, so the turn's end has nothing left to deliver.
      yield* process.endTurn();
      yield* process.handled;
      yield* drain();
      expect(fake.prompts).toHaveLength(1);
      expect(process.steers).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("goes back to the Inbox when the Harness drops it unread", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs, drain, thread, process } = yield* busyThread();
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Steer me.", mode: "steer" });
      yield* drain();
      expect(process.steers).toHaveLength(1);

      yield* process.dropInput(process.steers[0]!.ref);
      yield* process.handled;
      yield* drain();
      expect(yield* regent.messages(thread.id)).toContainEqual(["Steer me.", "queued", "pending"]);

      yield* process.endTurn();
      yield* process.handled;
      yield* drain();
      expect(fake.prompts).toHaveLength(2);
      expect(fake.prompts[1]).toBe("Steer me.");
    }).pipe(Effect.scoped),
  );

  it.effect("goes back to the Inbox when the Harness refuses it, and runs after the turn", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs, drain, thread, process } = yield* busyThread();
      fake.failNextWrites(1, "refused");
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Steer me.", mode: "steer" });
      yield* drain();
      expect(process.steers).toEqual([]);
      expect(process.stopRequested).toBe(false);
      expect(yield* regent.messages(thread.id)).toContainEqual(["Steer me.", "queued", "pending"]);

      yield* process.endTurn();
      yield* process.handled;
      yield* drain();
      expect(fake.prompts).toEqual(["First task.", "Steer me."]);
    }).pipe(Effect.scoped),
  );

  it.effect("stops the process when the Harness never answers it, and settles it on the exit", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs, drain, thread, process } = yield* busyThread();
      fake.failNextWrites(1, "after-send");
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Steer me.", mode: "steer" });
      yield* drain({ advance: true });
      expect(process.steers).toHaveLength(1);
      expect(process.exited).toBe(true);
      // The world's default verdict is unread: the steer is back in the Inbox, and waits while
      // the cut turn is continued, so a Harness that fails every write cannot loop.
      expect(fake.processes).toHaveLength(2);
      const next = fake.latest;
      expect(next.prompts).toEqual([expect.stringContaining("Continue where you left off.")]);
      expect(yield* regent.messages(thread.id)).toContainEqual(["Steer me.", "queued", "pending"]);

      yield* next.startTurn;
      yield* next.endTurn();
      yield* next.handled;
      yield* drain();
      expect(next.prompts).toHaveLength(2);
      expect(next.prompts[1]).toBe("Steer me.");
    }).pipe(Effect.scoped),
  );

  it.effect("is queued for the next turn when the turn ends before the Harness reads it", () =>
    Effect.gen(function* () {
      const { regent, verbs, drain, thread, process } = yield* busyThread();
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Too late.", mode: "steer" });
      yield* drain();
      expect(process.steers).toHaveLength(1);

      yield* process.endTurn();
      yield* process.handled;
      yield* drain();
      const late = (yield* regent.messages(thread.id)).find((m) => m[0] === "Too late.");
      expect(late?.[1]).toBe("queued");
    }).pipe(Effect.scoped),
  );

  it.effect("counts as steered when the Harness echoes it before the steer's own reply", () =>
    Effect.gen(function* () {
      const { regent, verbs, drain, thread, process } = yield* busyThread({
        echoSteersEarly: true,
      });
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Fast echo.", mode: "steer" });
      yield* process.steered(1);
      // The echo reaches the Supervisor while the steer has not returned yet.
      yield* process.handled;
      yield* drain({ held: 1 });
      yield* process.releaseSteer;
      yield* drain();
      expect(yield* regent.messages(thread.id)).toContainEqual([
        "Fast echo.",
        "steered",
        "delivered",
      ]);
      yield* process.endTurn();
      yield* process.handled;
      yield* drain();
      expect(yield* regent.messages(thread.id)).toContainEqual([
        "Fast echo.",
        "steered",
        "delivered",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("shows the change of outcome in Peek", () =>
    Effect.gen(function* () {
      const { regent, verbs, drain, thread, process } = yield* busyThread();
      const subscribed = yield* Deferred.make<void>();
      // Peek's events reach the client over the socket, after the Daemon is done: collect them
      // until the outcome arrives.
      const peeking = yield* regent.peek(thread.id).pipe(
        Stream.tap(() => Deferred.succeed(subscribed, undefined)),
        Stream.takeUntil((event: PeekEvent) => event.type === "outcome"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* Deferred.await(subscribed);

      const sent = (yield* verbs.human.send({
        to: { ref: thread.id },
        body: "Peek at me.",
        mode: "steer",
      })).sent;
      yield* drain();
      expect(process.steers).toHaveLength(1);
      yield* process.readSteer(process.steers[0]!.ref);
      const seen = yield* Fiber.join(peeking);
      expect(seen).toContainEqual(
        expect.objectContaining({
          type: "message",
          messageId: sent.messageId,
          outcome: "steer-requested",
        }),
      );
      expect(seen).toContainEqual(
        expect.objectContaining({ type: "steering", messageIds: [sent.messageId] }),
      );
      expect(seen).toContainEqual(
        expect.objectContaining({
          type: "outcome",
          messageIds: [sent.messageId],
          outcome: "steered",
        }),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("Wakes an idle Thread like any Message", () =>
    Effect.gen(function* () {
      const { fake, verbs, drain } = yield* setup();
      const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
      expect(
        (yield* verbs.human.send({ to: { ref: thread.id }, body: "Hello.", mode: "steer" })).sent
          .outcome,
      ).toBe("woke");
      yield* drain();
      expect(fake.prompts).toEqual(["Hello."]);
    }).pipe(Effect.scoped),
  );

  it.effect("takes the sender's earlier waiting Messages with it, in order", () =>
    Effect.gen(function* () {
      const { regent, verbs, drain, thread, process } = yield* busyThread();
      expect(
        (yield* verbs.human.send({ to: { ref: thread.id }, body: "Queued first." })).sent.outcome,
      ).toBe("queued");
      expect(
        (yield* verbs.human.send({
          to: { ref: thread.id },
          body: "Steered second.",
          mode: "steer",
        })).sent.outcome,
      ).toBe("steer-requested");
      yield* drain();
      expect(process.steers).toHaveLength(1);
      expect(process.steers[0]!.text).toMatch(
        /\[1\] From the human:\nQueued first\.\n\n\[2\] From the human:\nSteered second\./,
      );
      yield* process.readSteer(process.steers[0]!.ref);
      yield* process.handled;
      yield* drain();
      expect((yield* regent.messages(thread.id)).filter((m) => m[0] !== "First task.")).toEqual([
        ["Queued first.", "steered", "delivered"],
        ["Steered second.", "steered", "delivered"],
      ]);
    }).pipe(Effect.scoped),
  );
});

describe("interrupt", () => {
  it.effect("stops the running turn, then delivers the Inbox in arrival order", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs, drain, thread, process } = yield* busyThread();
      expect(
        (yield* verbs.human.send({ to: { ref: thread.id }, body: "Earlier." })).sent.outcome,
      ).toBe("queued");
      expect(
        (yield* verbs.human.send({
          to: { ref: thread.id },
          body: "Stop and do this.",
          mode: "interrupt",
        })).sent.outcome,
      ).toBe("interrupt-requested");
      yield* drain();
      expect(process.interrupts).toBe(1);
      expect(fake.prompts).toHaveLength(1);

      // The Harness ends the turn as it acknowledges.
      yield* process.endTurn("interrupted");
      yield* process.handled;
      yield* drain();
      expect(fake.prompts).toHaveLength(2);
      expect(fake.prompts[1]).toMatch(
        /\[1\] From the human:\nEarlier\.\n\n\[2\] From the human:\nStop and do this\./,
      );
      expect(fake.processes).toHaveLength(1);
      const detail = yield* regent.show(thread.id);
      expect(detail.recentMessages).toContainEqual(
        expect.objectContaining({ body: "Stop and do this.", outcome: "interrupted" }),
      );
      expect(detail.recentTurns[detail.recentTurns.length - 1]).toMatchObject({
        status: "interrupted",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("kills a Harness that never acknowledges, and delivers through a new process", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs, drain, thread, process } = yield* busyThread({
        holdInterrupts: true,
      });
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Urgent.", mode: "interrupt" });
      // The acknowledgement timer starts as the interrupt reaches the Harness.
      yield* process.interrupted(1);
      const interruptedAt = yield* Clock.currentTimeMillis;
      yield* drain({ held: 1 });
      yield* TestClock.adjust(ACK_TIMEOUT_MS);
      // The kill waits until the exit is recorded, and the interrupt's effect then settles.
      yield* drain();
      // Stopped when the timer ran out, not before.
      expect(yield* process.stopRequest).toBe(interruptedAt + ACK_TIMEOUT_MS);
      expect(process.exited).toBe(true);
      expect(fake.processes).toHaveLength(2);
      expect(fake.latest.prompts).toEqual(["Urgent."]);
      const detail = yield* regent.show(thread.id);
      expect(detail.recentMessages).toContainEqual(
        expect.objectContaining({ body: "Urgent.", outcome: "interrupted" }),
      );
      expect(detail.recentTurns.at(-1)).toMatchObject({ status: "interrupted" });
    }).pipe(Effect.scoped),
  );

  it.effect("records the Message as queued when the turn ends before the interrupt lands", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs, drain, thread, process } = yield* busyThread({
        holdInterrupts: true,
      });
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Too slow.", mode: "interrupt" });
      yield* process.interrupted(1);
      yield* process.endTurn("completed", "Done anyway.");
      yield* process.handled;
      yield* drain({ held: 1 });
      expect((yield* regent.show(thread.id)).recentTurns[0]!.status).toBe("completed");
      // The Thread's effects run in order: its next delivery waits for the interrupt to settle.
      expect(fake.prompts).toHaveLength(1);
      yield* process.ackInterrupt;
      yield* drain();
      expect(fake.prompts).toHaveLength(2);
      expect(yield* regent.messages(thread.id)).toContainEqual([
        "Too slow.",
        "queued",
        "delivering",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("Wakes an idle Thread like any Message", () =>
    Effect.gen(function* () {
      const { fake, verbs, drain } = yield* setup();
      const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
      expect(
        (yield* verbs.human.send({ to: { ref: thread.id }, body: "Hello.", mode: "interrupt" }))
          .sent.outcome,
      ).toBe("woke");
      yield* drain();
      expect(fake.prompts).toEqual(["Hello."]);
      expect(fake.processes[0]!.interrupts).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.effect("queues behind a prompt still on its way, when there is no turn to stop yet", () =>
    Effect.gen(function* () {
      const { fake, verbs, drain } = yield* setup();
      const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Start." });
      yield* drain();
      expect(fake.prompts).toEqual(["Start."]);
      // Accepted, but the Harness has not started its turn.
      expect(
        (yield* verbs.human.send({ to: { ref: thread.id }, body: "Now!", mode: "interrupt" })).sent,
      ).toMatchObject({
        outcome: "queued",
        fallback: expect.stringMatching(/no turn is running yet/),
      });
      expect(
        (yield* verbs.human.send({ to: { ref: thread.id }, body: "Steer!", mode: "steer" })).sent,
      ).toMatchObject({
        outcome: "queued",
        fallback: expect.stringMatching(/no turn is running yet/),
      });
      expect(
        (yield* verbs.human.send({ to: { ref: thread.id }, body: "Plain." })).sent,
      ).not.toHaveProperty("fallback");
    }).pipe(Effect.scoped),
  );
});
