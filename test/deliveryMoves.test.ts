/**
 * Pins the delivery moves and verdict resumes that #284's removal experiments, run for #692,
 * found no other socket-level test pinned. Each test fails when its move or branch is flipped.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type { PeekEvent } from "../src/headless/operations.ts";
import type { DaemonModuleSet } from "../src/daemon/composition.ts";
import { CommandRejected, DaemonEngine, type EngineHandle } from "../src/engine/Module.ts";
import { DriverError } from "../src/headless/Driver.ts";
import { DELIVERY_SEND } from "../src/headless/reports.ts";
import { awaitingToolBoundary, setupAttach } from "./attachFixture.ts";
import { piTurn, single } from "./delegateFixture.ts";
import { crashImage, tempStateDir } from "./harness.ts";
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

        yield* verbs.human.archive({ thread: { ref: thread.id } });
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
    instrument: (modules: DaemonModuleSet) => ({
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
        const threadProcesses = fake.processes.filter(
          (process) => process.spec.threadId === thread.id,
        );
        expect(threadProcesses).toHaveLength(2);
        expect(threadProcesses[1]!.prompts).toEqual([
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
        yield* process.handled;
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
  it.effect(
    "after a crash with the TUI gone, continues the cut turn, though the detach puts back a continuation (#289)",
    () =>
      Effect.gen(function* () {
        const sends = refusingSends();
        const dirs = { root: yield* tempStateDir, stateDir: yield* tempStateDir };
        const scope = yield* Scope.fork(yield* Effect.scope, "sequential");
        const first = yield* setupAttach({
          ...dirs,
          instrument: sends.instrument,
          driver: { holdInterrupts: true },
        }).pipe(Scope.provide(scope));
        const {
          fake,
          wrapperFor,
          loadExtension,
          world: { layout, regent, verbs, drain },
        } = first;
        const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
        yield* verbs.human.send({ to: { ref: thread.id }, body: "Long task." });
        yield* drain();
        const process = fake.latest;
        yield* process.startTurn;
        yield* process.handled;
        const boundary = yield* awaitingToolBoundary(regent.peek(thread.id));
        yield* verbs.human.attach({ thread: { ref: thread.id } });
        yield* boundary;
        yield* layout.opened(1);
        yield* process.activity({ kind: "tool-ended", tool: "bash", isError: false });
        yield* process.interrupted(1);
        yield* process.endTurn("interrupted", "Halfway through.");
        yield* process.handled;
        yield* process.ackInterrupt;
        const wrapper = wrapperFor(layout.opens.at(-1)!.request);
        const tui = yield* wrapper.ready();
        // The TUI's pid will not match after the crash, so the restart detaches it.
        yield* wrapper.startedAs(globalThis.process.pid, "Thu Jan  1 00:00:00 1970");
        // The handoff's continuation is refused its send, so it stays scheduled for the TUI.
        sends.refuseNext();
        const pi = loadExtension(wrapper.env, tui.args[1]!);
        yield* pi.emit("session_start", { reason: "startup" });
        yield* readOutsideDaemon(
          "the pi extension's adapter registers with the daemon over its own socket",
          regent.show(thread.id),
          (detail) => detail.attach?.adapter === true,
        );
        yield* drain();
        expect(pi.sent).toHaveLength(0);
        yield* pi.humanTypes;
        yield* drain();

        const image = yield* crashImage(dirs.stateDir);
        yield* Scope.close(scope, Exit.void);
        yield* image.restore;
        const next = yield* setupAttach(dirs);
        yield* next.world.drain();
        expect(next.fake.prompts).toEqual([
          expect.stringMatching(/The TUI the human had open on this session closed/),
        ]);
        expect(yield* next.world.regent.messages(thread.id)).toContainEqual([
          expect.stringMatching(/The human attached to this session/),
          "woke",
          "pending",
        ]);
      }).pipe(Effect.scoped),
  );
});

describe("a new attach before a detach's verdict", () => {
  it.effect(
    "hands the new TUI what the old TUI was handed, once, marked as a possible repeat (#705)",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupAttach();
        const {
          world: { regent, verbs, drain, settleWith },
        } = fixture;
        const { thread } = yield* fixture.idleThread;
        const first = yield* fixture.attachRunning(thread.id);
        yield* verbs.human.send({ to: { ref: thread.id }, body: "Handed." });
        yield* first.pi.received(1);
        yield* drain();
        // The record can't be read yet, so the settle waits out a retry's backoff, pending.
        settleWith(() =>
          Effect.fail(new DriverError({ operation: "read the session", detail: "unreachable" })),
        );
        expect(yield* first.wrapper.exited()).toMatchObject({ result: { outcome: "settling" } });
        yield* drain();

        const second = yield* fixture.attachRunning(thread.id);
        // Its handoff cancelled the settle, so nothing else will answer the old TUI's delivery.
        yield* second.pi.received(1);
        yield* drain({ advance: true });
        expect(first.pi.sent.map((sent) => sent.content)).toEqual(["Handed."]);
        expect(second.pi.sent.map((sent) => sent.content)).toEqual([
          expect.stringMatching(/^\[regent: This Message may be a repeat\.[\s\S]*Handed\.$/),
        ]);
        expect(yield* regent.messages(thread.id)).toContainEqual([
          "Handed.",
          expect.any(String),
          "delivering",
        ]);
      }).pipe(Effect.scoped),
  );
});
