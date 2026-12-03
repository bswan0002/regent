/**
 * Delivery modes `steer` and `interrupt` for Headless Threads (ticket #8), driven over the
 * Daemon socket as the CLI drives it, with a fake Driver playing the Harness.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type { FakeDriverOptions } from "./fakeDriver.ts";
import { eventually, settle, waitFor } from "./probe.ts";
import { makeWorld } from "./world.ts";
import type { PeekEvent } from "../src/headless/operations.ts";

const MODEL = "openai-codex/gpt-6.2-sol";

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
    return { fake: world.pi, regent, verbs: world.verbs };
  });

/** A Thread whose Headless process is in a turn started by a first Message. */
const busyThread = (options: FakeDriverOptions = {}) =>
  Effect.gen(function* () {
    const { fake, regent, verbs } = yield* setup(options);
    const thread = (yield* verbs.ben.create({ where: { project: "alpha" } })).thread;
    yield* verbs.ben.send({ to: { ref: thread.id }, body: "First task." });
    yield* waitFor(() => fake.processes.length === 1 && fake.latest.prompts.length === 1);
    yield* fake.latest.startTurn;
    yield* eventually(regent.show(thread.id), (detail) => detail.recentTurns.length === 1);
    return { fake, regent, verbs, thread, process: fake.latest };
  });

describe("steer", () => {
  it.effect("delivers into the running turn and counts as steered once the Harness reads it", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs, thread, process } = yield* busyThread();

      const sent = (yield* verbs.ben.send({
        to: { ref: thread.id },
        body: "Use the other API.",
        mode: "steer",
      })).sent;
      expect(sent.outcome).toBe("steer-requested");
      yield* waitFor(() => process.steers.length === 1);
      expect(process.steers[0]!.text).toBe("Use the other API.");
      expect(fake.prompts).toHaveLength(1);
      yield* eventually(regent.messages(thread.id), (messages) =>
        messages.some(
          (m) =>
            m[0] === "Use the other API." && m[1] === "steer-requested" && m[2] === "delivering",
        ),
      );

      yield* process.readSteer(process.steers[0]!.ref);
      yield* eventually(regent.messages(thread.id), (messages) =>
        messages.some(
          (m) => m[0] === "Use the other API." && m[1] === "steered" && m[2] === "delivered",
        ),
      );

      // Read, so the turn's end has nothing left to deliver.
      yield* process.endTurn();
      yield* process.handled;
      yield* settle;
      expect(fake.prompts).toHaveLength(1);
      expect(process.steers).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("goes back to the Inbox when the Harness drops it unread", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs, thread, process } = yield* busyThread();
      yield* verbs.ben.send({ to: { ref: thread.id }, body: "Steer me.", mode: "steer" });
      yield* waitFor(() => process.steers.length === 1);

      yield* process.dropInput(process.steers[0]!.ref);
      yield* eventually(regent.messages(thread.id), (messages) =>
        messages.some((m) => m[0] === "Steer me." && m[1] === "queued" && m[2] === "pending"),
      );

      yield* process.endTurn();
      yield* waitFor(() => fake.prompts.length === 2);
      expect(fake.prompts[1]).toBe("Steer me.");
    }).pipe(Effect.scoped),
  );

  it.effect("is queued for the next turn when the turn ends before the Harness reads it", () =>
    Effect.gen(function* () {
      const { regent, verbs, thread, process } = yield* busyThread();
      yield* verbs.ben.send({ to: { ref: thread.id }, body: "Too late.", mode: "steer" });
      yield* waitFor(() => process.steers.length === 1);

      yield* process.endTurn();
      yield* eventually(regent.messages(thread.id), (messages) =>
        messages.some((m) => m[0] === "Too late." && m[1] === "queued"),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("counts as steered when the Harness echoes it before the steer's own reply", () =>
    Effect.gen(function* () {
      const { regent, verbs, thread, process } = yield* busyThread({ echoSteersEarly: true });
      yield* verbs.ben.send({ to: { ref: thread.id }, body: "Fast echo.", mode: "steer" });
      yield* waitFor(() => process.steers.length === 1);
      // The echo reaches the Supervisor while the steer has not returned yet.
      yield* settle;
      yield* process.releaseSteer;
      yield* eventually(regent.messages(thread.id), (messages) =>
        messages.some((m) => m[0] === "Fast echo." && m[1] === "steered" && m[2] === "delivered"),
      );
      yield* process.endTurn();
      yield* process.handled;
      expect(yield* regent.messages(thread.id)).toContainEqual([
        "Fast echo.",
        "steered",
        "delivered",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("shows the change of outcome in Peek", () =>
    Effect.gen(function* () {
      const { regent, verbs, thread, process } = yield* busyThread();
      const seen: Array<PeekEvent> = [];
      const peeking = yield* regent.peek(thread.id).pipe(
        Stream.runForEach((event) => Effect.sync(() => seen.push(event))),
        Effect.forkScoped,
      );
      yield* waitFor(() => seen.length > 0);

      const sent = (yield* verbs.ben.send({
        to: { ref: thread.id },
        body: "Peek at me.",
        mode: "steer",
      })).sent;
      yield* waitFor(() => process.steers.length === 1);
      yield* process.readSteer(process.steers[0]!.ref);
      yield* waitFor(() => seen.some((event) => event.type === "outcome"));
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
      yield* Fiber.interrupt(peeking);
    }).pipe(Effect.scoped),
  );

  it.effect("Wakes an idle Thread like any Message", () =>
    Effect.gen(function* () {
      const { fake, verbs } = yield* setup();
      const thread = (yield* verbs.ben.create({ where: { project: "alpha" } })).thread;
      expect(
        (yield* verbs.ben.send({ to: { ref: thread.id }, body: "Hello.", mode: "steer" })).sent
          .outcome,
      ).toBe("woke");
      yield* waitFor(() => fake.prompts.length === 1);
      expect(fake.prompts).toEqual(["Hello."]);
    }).pipe(Effect.scoped),
  );

  it.effect("takes the sender's earlier waiting Messages with it, in order", () =>
    Effect.gen(function* () {
      const { regent, verbs, thread, process } = yield* busyThread();
      expect(
        (yield* verbs.ben.send({ to: { ref: thread.id }, body: "Queued first." })).sent.outcome,
      ).toBe("queued");
      expect(
        (yield* verbs.ben.send({ to: { ref: thread.id }, body: "Steered second.", mode: "steer" }))
          .sent.outcome,
      ).toBe("steer-requested");
      yield* waitFor(() => process.steers.length === 1);
      expect(process.steers[0]!.text).toMatch(
        /\[1\] From the human:\nQueued first\.\n\n\[2\] From the human:\nSteered second\./,
      );
      yield* process.readSteer(process.steers[0]!.ref);
      yield* eventually(regent.messages(thread.id), (messages) =>
        messages
          .filter((m) => m[0] !== "First task.")
          .every((m) => m[1] === "steered" && m[2] === "delivered"),
      );
    }).pipe(Effect.scoped),
  );
});

describe("interrupt", () => {
  it.effect("stops the running turn, then delivers the Inbox in arrival order", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs, thread, process } = yield* busyThread();
      expect(
        (yield* verbs.ben.send({ to: { ref: thread.id }, body: "Earlier." })).sent.outcome,
      ).toBe("queued");
      expect(
        (yield* verbs.ben.send({
          to: { ref: thread.id },
          body: "Stop and do this.",
          mode: "interrupt",
        })).sent.outcome,
      ).toBe("interrupt-requested");
      yield* waitFor(() => process.interrupts === 1);
      expect(fake.prompts).toHaveLength(1);

      // The Harness ends the turn as it acknowledges.
      yield* process.endTurn("interrupted");
      yield* waitFor(() => fake.prompts.length === 2);
      expect(fake.prompts[1]).toMatch(
        /\[1\] From the human:\nEarlier\.\n\n\[2\] From the human:\nStop and do this\./,
      );
      expect(fake.processes).toHaveLength(1);
      const detail = yield* eventually(regent.show(thread.id), (detail) =>
        detail.recentMessages.some(
          (m) => m.body === "Stop and do this." && m.outcome === "interrupted",
        ),
      );
      expect(detail.recentTurns[detail.recentTurns.length - 1]).toMatchObject({
        status: "interrupted",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("kills a Harness that never acknowledges, and delivers through a new process", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs, thread, process } = yield* busyThread({ holdInterrupts: true });
      yield* verbs.ben.send({ to: { ref: thread.id }, body: "Urgent.", mode: "interrupt" });
      yield* waitFor(() => process.interrupts === 1);
      yield* settle;
      expect(process.stopRequested).toBe(false);

      // The timer may be scheduled after the clock first moves: step on each poll, without overshooting.
      yield* TestClock.adjust("15 seconds");
      yield* waitFor(() => process.exited, { advance: "1 second" });
      yield* waitFor(() => fake.processes.length === 2 && fake.latest.prompts.length === 1);
      expect(fake.latest.prompts).toEqual(["Urgent."]);
      const detail = yield* eventually(regent.show(thread.id), (detail) =>
        detail.recentMessages.some((m) => m.body === "Urgent." && m.outcome === "interrupted"),
      );
      expect(detail.recentTurns.at(-1)).toMatchObject({ status: "interrupted" });
    }).pipe(Effect.scoped),
  );

  it.effect("records the Message as queued when the turn ends before the interrupt lands", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs, thread, process } = yield* busyThread({ holdInterrupts: true });
      yield* verbs.ben.send({ to: { ref: thread.id }, body: "Too slow.", mode: "interrupt" });
      yield* waitFor(() => process.interrupts === 1);
      yield* process.endTurn("completed", "Done anyway.");
      yield* eventually(
        regent.show(thread.id),
        (detail) => detail.recentTurns[0]!.status === "completed",
      );
      // The Thread's effects run in order: its next delivery waits for the interrupt to settle.
      yield* process.ackInterrupt;
      yield* waitFor(() => fake.prompts.length === 2);
      const messages = yield* eventually(regent.messages(thread.id), (messages) =>
        messages.some((m) => m[0] === "Too slow." && m[1] === "queued"),
      );
      expect(messages).toContainEqual(["Too slow.", "queued", "delivering"]);
    }).pipe(Effect.scoped),
  );

  it.effect("Wakes an idle Thread like any Message", () =>
    Effect.gen(function* () {
      const { fake, verbs } = yield* setup();
      const thread = (yield* verbs.ben.create({ where: { project: "alpha" } })).thread;
      expect(
        (yield* verbs.ben.send({ to: { ref: thread.id }, body: "Hello.", mode: "interrupt" })).sent
          .outcome,
      ).toBe("woke");
      yield* waitFor(() => fake.prompts.length === 1);
      expect(fake.processes[0]!.interrupts).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.effect("queues behind a prompt still on its way, when there is no turn to stop yet", () =>
    Effect.gen(function* () {
      const { fake, verbs } = yield* setup();
      const thread = (yield* verbs.ben.create({ where: { project: "alpha" } })).thread;
      yield* verbs.ben.send({ to: { ref: thread.id }, body: "Start." });
      yield* waitFor(() => fake.prompts.length === 1);
      // Accepted, but the Harness has not started its turn.
      expect(
        (yield* verbs.ben.send({ to: { ref: thread.id }, body: "Now!", mode: "interrupt" })).sent,
      ).toMatchObject({
        outcome: "queued",
        fallback: expect.stringMatching(/no turn is running yet/),
      });
      expect(
        (yield* verbs.ben.send({ to: { ref: thread.id }, body: "Steer!", mode: "steer" })).sent,
      ).toMatchObject({
        outcome: "queued",
        fallback: expect.stringMatching(/no turn is running yet/),
      });
      expect(
        (yield* verbs.ben.send({ to: { ref: thread.id }, body: "Plain." })).sent,
      ).not.toHaveProperty("fallback");
    }).pipe(Effect.scoped),
  );
});
