/**
 * Delivery moves that no other socket-level test pinned (#692): the removal experiments of #284,
 * run on each cause of the delivery transition table (`src/headless/deliveryTransitions.ts`),
 * turned nothing red for these. Each test asserts what the Thread received, and what status its
 * Messages reached, through the daemon's interface. So do the branches of what resumes a Thread
 * after a detach's verdict that no other test pinned. Fake pi drivers play every Thread.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type { PeekEvent } from "../src/headless/operations.ts";
import type { DaemonModuleSet } from "../src/daemon/composition.ts";
import { CommandRejected, DaemonEngine, type EngineHandle } from "../src/engine/Module.ts";
import { DELIVERY_SEND } from "../src/headless/reports.ts";
import { awaitingToolBoundary, setupAttach } from "./attachFixture.ts";
import { single } from "./delegateFixture.ts";
import type { FakeProcess } from "./fakeDriver.ts";
import { readOutsideDaemon } from "./realWait.ts";
import { makeWorld } from "./world.ts";

const PROJECT = `[defaults]\nharness = "pi"\nmodel = "openai-codex/gpt-6.2-sol"\n`;

const setup = Effect.gen(function* () {
  const world = yield* makeWorld({
    projects: { alpha: PROJECT },
    drivers: ({ pi }) => ({ pi: pi.driver }),
  });
  const thread = (yield* world.verbs.human.create({ where: { project: "alpha" } })).thread;
  return { ...world, fake: world.pi, thread };
});

describe("a stop", () => {
  it.effect(
    "puts a delivery's Messages not yet claimed back in the inbox, and the user's next Message takes them",
    () =>
      Effect.gen(function* () {
        const { fake, thread, verbs, regent, drain } = yield* setup;
        fake.failNextStarts(1);
        yield* verbs.human.send({ to: { ref: thread.id }, body: "Soon." });
        // The first start fails, so the delivery waits out its retry backoff, unclaimed.
        expect(yield* drain()).toBe(1);

        yield* verbs.human.stop({ thread: { ref: thread.id } });
        // Its retry never comes due: the stop cancelled it.
        yield* drain({ advance: true });
        expect(fake.processes).toHaveLength(0);
        expect(yield* regent.messages(thread.id)).toEqual([["Soon.", "queued", "pending"]]);

        yield* verbs.human.send({ to: { ref: thread.id }, body: "Now." });
        yield* drain();
        expect(fake.latest.prompts).toHaveLength(1);
        expect(fake.latest.prompts[0]).toContain("Soon.");
        expect(fake.latest.prompts[0]).toContain("Now.");
        expect(yield* regent.messages(thread.id)).toEqual([
          ["Soon.", "queued", "delivering"],
          ["Now.", "woke", "delivering"],
        ]);
      }).pipe(Effect.scoped),
  );
});

describe("an archive", () => {
  it.effect(
    "ends a delivery sent to the Thread's process, which an unarchive does not deliver again",
    () =>
      Effect.gen(function* () {
        const { fake, thread, verbs, regent, drain } = yield* setup;
        yield* verbs.human.send({ to: { ref: thread.id }, body: "First." });
        yield* drain();
        // Sent: the process has the prompt, and starts no turn on it.
        expect(fake.latest.prompts).toEqual(["First."]);
        const events = yield* Queue.unbounded<PeekEvent>();
        yield* regent.peek(thread.id).pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const seen = [yield* Queue.take(events)];

        yield* regent.archive(thread.id);
        yield* drain();
        while (seen.at(-1)!.type !== "messages-failed") seen.push(yield* Queue.take(events));
        // Its delivery ended unread: cancelled, never done.
        expect(seen.map((event) => event.type)).not.toContain("delivered");
        expect(yield* regent.messages(thread.id)).toEqual([["First.", "woke", "failed"]]);

        yield* verbs.human.unarchive({ thread: { ref: thread.id } });
        yield* verbs.human.send({ to: { ref: thread.id }, body: "Again." });
        yield* drain();
        expect(fake.processes).toHaveLength(2);
        expect(fake.latest.prompts).toEqual(["Again."]);
      }).pipe(Effect.scoped),
  );
});

/**
 * Refuses the next send the headless module asks to record, before it commits: the delivery stays
 * scheduled, and its effect waits out a retry's backoff.
 */
const refusingSends = () => {
  let armed = false;
  const refuse = (engine: EngineHandle): EngineHandle => ({
    ...engine,
    dispatch: (command, options) => {
      if (command.type !== DELIVERY_SEND || !armed) return engine.dispatch(command, options);
      armed = false;
      return Effect.fail(new CommandRejected({ reason: "refused for the test" }));
    },
  });
  return {
    instrument: (modules: DaemonModuleSet): DaemonModuleSet => ({
      ...modules,
      headless: modules.headless.pipe(Effect.updateService(DaemonEngine, refuse)),
    }),
    refuseNext: () => {
      armed = true;
    },
  };
};

describe("a delivery an attached TUI's adapter is gone for", () => {
  it.effect("goes back to the inbox unsent, and the next adapter to register delivers it", () =>
    Effect.gen(function* () {
      const sends = refusingSends();
      const {
        idleThread,
        attachRunning,
        loadExtension,
        world: { regent, verbs, drain },
      } = yield* setupAttach({ instrument: sends.instrument });
      const { thread, process } = yield* idleThread;
      const { pi, wrapper } = yield* attachRunning(thread.id);
      sends.refuseNext();
      yield* verbs.human.send({ to: { ref: thread.id }, body: "While it switches." });
      // Its send is refused before it commits, so it waits out a retry's backoff, unsent.
      yield* drain();
      // `/new`: pi shuts the old extension down, and the new one has not registered yet.
      yield* pi.emit("session_shutdown", { reason: "new" });
      yield* readOutsideDaemon(
        "the old pi extension's adapter leaves the daemon",
        regent.show(thread.id),
        (detail) => detail.attach?.adapter === false,
      );

      // The retry finds no adapter to push to.
      yield* drain({ advance: true });
      expect(pi.sent).toHaveLength(0);
      expect(yield* regent.messages(thread.id)).toContainEqual([
        "While it switches.",
        expect.any(String),
        "pending",
      ]);

      const next = loadExtension(wrapper.env, "/fake/sessions/new.jsonl");
      yield* next.emit("session_start", {
        reason: "new",
        previousSessionFile: process.sessionRef,
      });
      yield* next.received(1);
      expect(next.sent[0]).toMatchObject({ content: "While it switches." });
    }).pipe(Effect.scoped),
  );
});

/** Plays one headless pi turn on a prompt it was handed: start, then end with `text`. */
const piTurn = (
  process: FakeProcess,
  text: string,
  outcome: "completed" | "interrupted" = "completed",
) =>
  Effect.gen(function* () {
    yield* process.startTurn;
    yield* process.endTurn(outcome, text);
    yield* process.handled;
  });

describe("a detach's verdict", () => {
  it.effect(
    "sends a Thread the user left idle mid-Request its continuation, ahead of the Message it puts back (#44)",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupAttach();
        const {
          fake,
          world: { regent, verbs, drain, processOf, settleWith },
        } = fixture;
        const { thread: lead } = yield* fixture.idleThread;
        const { thread, requestId } = single(
          (yield* verbs.human.delegate({
            where: { project: "alpha" },
            task: "Investigate.",
            parent: { ref: lead.id },
          })).delegated,
        );
        yield* piTurn(yield* processOf(fake, thread.id), "Halfway.", "interrupted");
        const { pi, wrapper } = yield* fixture.attachRunning(thread.id);
        // The user's turn is the Thread's last, and it still serves its Request.
        yield* pi.humanTypes;
        yield* pi.settles();
        yield* drain();
        yield* verbs.human.send({ to: { ref: thread.id }, body: "Handed." });
        yield* pi.received(1);
        yield* drain();
        settleWith(() => "unread");

        expect(yield* wrapper.exited()).toMatchObject({ result: { outcome: "settling" } });
        yield* drain();
        const resumed = fake.processes.filter((process) => process.spec.threadId === thread.id);
        expect(resumed).toHaveLength(2);
        expect(resumed[1]!.prompts).toEqual([
          expect.stringContaining(`You are still serving Request ${requestId}`),
        ]);
        expect(yield* regent.messages(thread.id)).toContainEqual([
          "Handed.",
          expect.any(String),
          "pending",
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "continues the turn the detach cut, though it puts back a continuation the TUI never read (#289)",
    () =>
      Effect.gen(function* () {
        const {
          fake,
          attachRunning,
          world: { layout, regent, verbs, drain, settleWith },
        } = yield* setupAttach({ driver: { holdInterrupts: true } });
        const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
        yield* verbs.human.send({ to: { ref: thread.id }, body: "Long task." });
        yield* drain();
        const process = fake.latest;
        yield* process.startTurn;
        yield* process.handled;
        // The attach stops the turn at its next tool boundary to hand it to the TUI.
        const boundary = yield* awaitingToolBoundary(regent.peek(thread.id));
        const attaching = yield* attachRunning(thread.id).pipe(Effect.forkScoped);
        yield* boundary;
        yield* layout.opened(1);
        yield* process.activity({ kind: "tool-ended", tool: "bash", isError: false });
        yield* process.interrupted(1);
        yield* process.endTurn("interrupted", "Halfway through.");
        yield* process.ackInterrupt;
        const { pi, wrapper } = yield* Fiber.join(attaching);
        // The TUI is handed the handoff's continuation, but the user types before pi runs it.
        yield* pi.received(1);
        expect(pi.sent[0]!.content).toMatch(/The human attached to this session/);
        yield* drain();
        yield* pi.humanTypes;
        yield* drain();
        settleWith(() => "unread");

        // The TUI closes mid-turn: the detach cuts the user's turn, and the verdict puts the
        // continuation back.
        yield* wrapper.exited(0);
        yield* drain();
        expect(fake.processes).toHaveLength(2);
        expect(fake.latest.prompts).toEqual([
          expect.stringMatching(/The TUI the human had open on this session closed/),
        ]);
        expect(yield* regent.messages(thread.id)).toContainEqual([
          expect.stringMatching(/The human attached to this session/),
          "woke",
          "pending",
        ]);
      }).pipe(Effect.scoped),
  );
});
