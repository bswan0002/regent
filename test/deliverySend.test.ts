/**
 * A delivery's send (#412, ADR-0017): regent records it just before the Driver writes the prompt,
 * so a failure before it is retried and a failure after it is not, and a process that exits
 * before it leaves the delivery for the next one (#375). Driven over the Daemon socket with the
 * fake pi Driver, which runs the send before it records a prompt.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { DaemonEngine, type EngineHandle } from "../src/engine/Module.ts";
import type { PeekEvent } from "../src/headless/operations.ts";
import { DELIVERY_SEND, DeliverySend, type SendPayload } from "../src/headless/reports.ts";
import { rejected } from "./harness.ts";
import { makeWorld } from "./world.ts";

const PROJECT = `[defaults]\nharness = "pi"\nmodel = "openai-codex/gpt-6.2-sol"\n`;

/** A send the Daemon was asked to record, and whether it committed. */
interface SendSeen {
  readonly payload: typeof SendPayload.Type;
  readonly committed: boolean;
}

const setup = Effect.gen(function* () {
  const sends: Array<SendSeen> = [];
  // Records each send the Headless module dispatches, and its answer.
  const watchSends = (engine: EngineHandle): EngineHandle => ({
    ...engine,
    dispatch: (command, options) =>
      engine.dispatch(command, options).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (command.type !== DELIVERY_SEND) return;
            sends.push({
              payload: command.payload as typeof SendPayload.Type,
              committed: Exit.isSuccess(exit),
            });
          }),
        ),
      ),
  });
  const world = yield* makeWorld({
    projects: { alpha: PROJECT },
    drivers: ({ pi }) => ({ pi: pi.driver }),
    instrument: (modules) => ({
      ...modules,
      headless: modules.headless.pipe(Effect.updateService(DaemonEngine, watchSends)),
    }),
  });
  const thread = (yield* world.verbs.ben.create({ where: { project: "alpha" } })).thread;
  return { ...world, fake: world.pi, thread, sends };
});

describe("a delivery's send", () => {
  it.effect("is recorded before the process gets the prompt, and shows in Peek", () =>
    Effect.gen(function* () {
      const { fake, thread, verbs, regent, sends, drain } = yield* setup;
      const events = yield* Queue.unbounded<PeekEvent>();
      yield* regent.peek(thread.id).pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      yield* Queue.take(events);
      fake.holdNextWrites(1, "before-send");
      yield* verbs.ben.send({ to: { ref: thread.id }, body: "Do it." });
      yield* fake.writeHeld;
      expect(sends).toEqual([]);
      yield* fake.releaseWrites;
      yield* drain();

      const process = fake.latest;
      expect(process.prompts).toHaveLength(1);
      expect(sends).toEqual([
        {
          payload: expect.objectContaining({ text: process.prompts[0] }),
          committed: true,
        },
      ]);
      const seen: Array<PeekEvent> = [];
      while (seen.at(-1)?.type !== "accepted") seen.push(yield* Queue.take(events));
      const types = seen.map((event) => event.type);
      expect(types.indexOf("sent")).toBeGreaterThan(types.indexOf("process-started"));
      expect(types.indexOf("sent")).toBeLessThan(types.indexOf("accepted"));
      const sent = seen.find((event) => event.type === "sent");
      expect(sent).toMatchObject({ messageIds: [expect.any(String)] });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "is refused once its delivery is not scheduled, or for a process without the Lease",
    () =>
      Effect.gen(function* () {
        const { thread, verbs, sends, dispatch, drain } = yield* setup;
        yield* verbs.ben.send({ to: { ref: thread.id }, body: "Do it." });
        yield* drain();
        const [first] = sends;
        expect(first?.committed).toBe(true);
        const payload = first!.payload;

        // The same delivery again, now sent.
        expect(
          yield* rejected(dispatch(DeliverySend, payload, thread.id, "send-again")),
        ).toMatchObject({ error: { message: expect.stringMatching(/not scheduled/) } });
        // A delivery still scheduled, for a generation that holds no Lease.
        expect(
          yield* rejected(
            dispatch(
              DeliverySend,
              { ...payload, deliveryId: "delivery:none", generation: "not-the-holder" },
              thread.id,
              "send-unknown",
            ),
          ),
        ).toMatchObject({ error: { message: expect.stringMatching(/not scheduled/) } });
      }).pipe(Effect.scoped),
  );

  it.effect(
    "for a process that exits before it commits, stays scheduled and goes to the next process (#375)",
    () =>
      Effect.gen(function* () {
        const { fake, thread, verbs, regent, sends, drain } = yield* setup;
        fake.holdNextWrites(1, "before-send");
        yield* verbs.ben.send({ to: { ref: thread.id }, body: "Do it." });
        yield* fake.writeHeld;
        const first = fake.latest;

        // The process dies, and its exit commits, before the Driver records the send.
        yield* first.failResume("No conversation found");
        yield* first.released;
        expect((yield* regent.show(thread.id)).lease).toBeNull();
        yield* fake.releaseWrites;
        yield* drain({ advance: true });

        expect(fake.processes).toHaveLength(2);
        const [old, next] = sends;
        // The old process's send is refused, so it was given nothing.
        expect(old).toMatchObject({ committed: false });
        expect(first.prompts).toEqual([]);
        // The next process holds the Lease, and its send commits.
        expect(next).toMatchObject({ committed: true });
        expect(next!.payload.generation).not.toBe(old!.payload.generation);
        expect(fake.latest.prompts).toHaveLength(1);
        expect(fake.latest.prompts[0]).toMatch(/Do it\./);
        yield* fake.latest.startTurn;
        yield* fake.latest.handled;
        yield* drain();
        expect(yield* regent.messages(thread.id)).toEqual([["Do it.", "woke", "delivered"]]);
      }).pipe(Effect.scoped),
  );

  it.effect("after a Driver failure past it, is not retried as a new prompt", () =>
    Effect.gen(function* () {
      const { fake, thread, verbs, regent, drain } = yield* setup;
      fake.failNextWrites(1, "after-send");
      yield* verbs.ben.send({ to: { ref: thread.id }, body: "Do it." });
      yield* drain({ advance: true });

      expect(fake.prompts).toEqual(["Do it."]);
      expect(yield* regent.attention()).toEqual([]);
      // The Harness may have it, so it is neither failed nor sent again (#411 settles it).
      expect(yield* regent.messages(thread.id)).toEqual([["Do it.", "woke", "delivering"]]);
    }).pipe(Effect.scoped),
  );

  it.effect("after Driver failures before it, is retried, and delivered once", () =>
    Effect.gen(function* () {
      const { fake, thread, verbs, regent, sends, drain } = yield* setup;
      fake.failNextWrites(2, "before-send");
      yield* verbs.ben.send({ to: { ref: thread.id }, body: "Do it." });
      yield* drain({ advance: true });

      expect(fake.prompts).toEqual(["Do it."]);
      expect(sends.filter((send) => send.committed)).toHaveLength(1);
      expect(yield* regent.attention()).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "after Driver failures before it on every attempt, fails the delivery with an Attention item",
    () =>
      Effect.gen(function* () {
        const { fake, thread, verbs, regent, sends, drain } = yield* setup;
        fake.failNextWrites(100, "before-send");
        yield* verbs.ben.send({ to: { ref: thread.id }, body: "Do it." });
        yield* drain({ advance: true });

        expect(fake.prompts).toEqual([]);
        expect(sends).toEqual([]);
        expect(yield* regent.messages(thread.id)).toEqual([["Do it.", "woke", "failed"]]);
        expect(yield* regent.attention()).toEqual([
          expect.objectContaining({
            kind: "headless-failure",
            summary: expect.stringMatching(/fake failure before the send/),
          }),
        ]);
      }).pipe(Effect.scoped),
  );
});
