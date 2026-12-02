/**
 * `regent detach` and `attach --no-focus` (#177, ADR-0015), at the Daemon socket: the close
 * instruction a running `regent attach --here` gets, the Detach its exit report runs, and the
 * rules that keep a Hook's or an agent's Detach off a TUI that is Ben's. The fake Layout records
 * each open, and `here` plays the wrapper's close and exit.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { ThreadAttach, ThreadDetach } from "../src/attach/operations.ts";
import type { HookOutcome } from "../src/hooks/HookRunner.ts";
import { type AttachSetupOptions, setupAttach } from "./attachFixture.ts";
import type { FakeHookRun } from "./fakeHookRunner.ts";
import { connect, rejected } from "./harness.ts";
import { eventually, settle, waitFor } from "./probe.ts";
import { single } from "./delegateFixture.ts";

/**
 * An Attach fixture with one Thread whose `post-create` Hook ("hand") stays running for the
 * test, which calls the Daemon with that run's credential, as the Hook's own `regent` would.
 */
const withHook = (options: AttachSetupOptions = {}) =>
  Effect.gen(function* () {
    const fixture = yield* setupAttach({
      config: '[hooks.post-create]\nhand = ["hand"]',
      ...options,
    });
    // A Hook's credential lasts only while it runs.
    const done = yield* Deferred.make<HookOutcome>();
    fixture.hooks.play(() => Deferred.await(done));
    const run = yield* fixture.hooks.next.pipe(Effect.forkScoped);
    const { thread } = yield* fixture.idleThread;
    const hookRun: FakeHookRun = yield* Fiber.join(run);
    const asHook = connect(fixture.socketPath, { hook: { credential: hookRun.credential } });
    return { ...fixture, thread, hookRun, asHook };
  });

describe("regent detach", () => {
  it.effect("of a Headless Thread succeeds and changes nothing", () =>
    Effect.gen(function* () {
      const { regent, verbs, idleThread } = yield* setupAttach();
      const { thread } = yield* idleThread;
      const before = yield* regent.show(thread.id);
      expect((yield* verbs.ben.detach({ thread: { ref: thread.id } })).detached).toEqual({
        outcome: "headless",
        thread: `alpha/${thread.name}`,
      });
      const after = yield* eventually(regent.show(thread.id), () => true);
      expect(after.mode).toBe("headless");
      expect(after.lease).toEqual(before.lease);
    }).pipe(Effect.scoped),
  );

  it.effect("closes an Attached Thread's TUI, and its exit Detaches the Thread", () =>
    Effect.gen(function* () {
      const { regent, verbs, idleThread, attachRunning } = yield* setupAttach();
      const { thread } = yield* idleThread;
      const { wrapper } = yield* attachRunning(thread.id);
      expect((yield* verbs.ben.detach({ thread: { ref: thread.id } })).detached).toMatchObject({
        outcome: "closing",
      });
      expect((yield* regent.show(thread.id)).attach?.closingBy).toBe("ben");
      expect(yield* wrapper.instruction).toEqual({ instruction: "close" });
      // Asked again, as a replayed Hook would: still closing, and still told to close.
      expect((yield* verbs.ben.detach({ thread: { ref: thread.id } })).detached).toMatchObject({
        outcome: "closing",
      });
      expect(yield* wrapper.instruction).toEqual({ instruction: "close" });

      yield* wrapper.exited(0);
      const detail = yield* eventually(regent.show(thread.id), (d) => d.mode === "headless");
      expect(detail.lease).toBeNull();
      expect((yield* verbs.ben.detach({ thread: { ref: thread.id } })).detached).toMatchObject({
        outcome: "headless",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("of a Thread mid-turn closes its TUI, and the turn continues Headless", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs, idleThread, attachRunning } = yield* setupAttach();
      const { thread } = yield* idleThread;
      const { pi, wrapper } = yield* attachRunning(thread.id);
      yield* pi.benTypes;
      yield* eventually(regent.show(thread.id), (detail) => detail.turnState === "working");

      expect((yield* verbs.ben.detach({ thread: { ref: thread.id } })).detached).toMatchObject({
        outcome: "closing",
      });
      expect(yield* wrapper.instruction).toEqual({ instruction: "close" });
      // The wrapper hung up the TUI, which went down mid-turn, and reported its exit.
      yield* wrapper.exited(129);
      yield* waitFor(() => fake.processes.length === 2 && fake.latest.prompts.length === 1);
      expect(fake.latest.prompts[0]).toMatch(/TUI the human had open on this session closed/);
      expect((yield* regent.show(thread.id)).mode).toBe("headless");
    }).pipe(Effect.scoped),
  );

  it.effect("of an Attach still opening closes its TUI as soon as it starts", () =>
    Effect.gen(function* () {
      const { layout, regent, verbs, idleThread, wrapperFor } = yield* setupAttach();
      const { thread } = yield* idleThread;
      yield* verbs.ben.attach({ thread: { ref: thread.id } });
      yield* waitFor(() => layout.opens.length === 1);
      expect((yield* verbs.ben.detach({ thread: { ref: thread.id } })).detached).toMatchObject({
        outcome: "closing",
      });
      // The Layout runs its command late: the TUI starts and is told to close at once.
      const wrapper = wrapperFor(layout.opens[0]!.request);
      yield* wrapper.ready();
      yield* wrapper.started;
      expect(yield* wrapper.instruction).toEqual({ instruction: "close" });
      yield* wrapper.exited(129);
      yield* eventually(regent.show(thread.id), (detail) => detail.mode === "headless");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "of an Attach still stopping a turn opens no TUI, and continues the turn Headless",
    () =>
      Effect.gen(function* () {
        const { fake, layout, regent, verbs } = yield* setupAttach({ holdInterrupts: true });
        const thread = (yield* verbs.ben.create({ where: { project: "alpha" } })).thread;
        yield* verbs.ben.send({ to: { ref: thread.id }, body: "Long task." });
        yield* waitFor(() => fake.processes.length === 1 && fake.latest.prompts.length === 1);
        const process = fake.latest;
        yield* process.startTurn;
        yield* eventually(regent.show(thread.id), (detail) => detail.turnState === "working");
        expect((yield* verbs.ben.attach({ thread: { ref: thread.id } })).attached).toMatchObject({
          midTurn: true,
        });
        expect((yield* verbs.ben.detach({ thread: { ref: thread.id } })).detached).toMatchObject({
          outcome: "closing",
        });

        yield* process.activity({ kind: "tool-ended", tool: "bash", isError: false });
        yield* waitFor(() => process.interrupts === 1);
        yield* process.endTurn("interrupted", "Halfway through.");
        yield* process.ackInterrupt;
        yield* waitFor(() => fake.processes.length === 2 && fake.latest.prompts.length === 1);
        expect(fake.latest.prompts[0]).toMatch(/Halfway through\./);
        expect(layout.opens).toHaveLength(0);
        expect((yield* regent.show(thread.id)).mode).toBe("headless");
      }).pipe(Effect.scoped),
  );
});

describe("a Hook's or an agent's regent detach", () => {
  it.effect("keeps a TUI Ben opened, and a Hook's --force closes it", () =>
    Effect.gen(function* () {
      const { regent, thread, attachRunning, asHook } = yield* withHook();
      const { wrapper } = yield* attachRunning(thread.id);
      const hook = yield* asHook;

      expect(yield* hook.dispatch(ThreadDetach, {}, { threadId: thread.id })).toEqual({
        outcome: "kept",
        thread: `alpha/${thread.name}`,
        reason: `you opened alpha/${thread.name}'s TUI, so a Hook cannot close it without --force.`,
      });
      expect((yield* regent.show(thread.id)).attach?.status).toBe("running");

      expect(
        yield* hook.dispatch(ThreadDetach, { force: true }, { threadId: thread.id }),
      ).toMatchObject({ outcome: "closing" });
      expect(yield* wrapper.instruction).toEqual({ instruction: "close" });
    }).pipe(Effect.scoped),
  );

  it.effect("closes a TUI a Hook opened, until Ben types in it", () =>
    Effect.gen(function* () {
      const { regent, thread, layout, wrapperFor, loadExtension, asHook } = yield* withHook();
      const hook = yield* asHook;
      yield* hook.dispatch(ThreadAttach, {}, { threadId: thread.id });
      yield* waitFor(() => layout.opens.length === 1);
      const wrapper = wrapperFor(layout.opens[0]!.request);
      const tui = yield* wrapper.ready();
      yield* wrapper.started;
      const pi = loadExtension(wrapper.env, tui.args[1]!);
      yield* pi.emit("session_start", { reason: "startup" });
      yield* eventually(regent.show(thread.id), (detail) => detail.attach?.adapter === true);

      yield* pi.benTypes;
      yield* eventually(regent.show(thread.id), (detail) => detail.turnState === "working");
      expect(yield* hook.dispatch(ThreadDetach, {}, { threadId: thread.id })).toMatchObject({
        outcome: "kept",
        reason: `you have typed in alpha/${thread.name}'s TUI, so a Hook cannot close it without --force.`,
      });
    }).pipe(Effect.scoped),
  );
});

describe("an agent's regent detach", () => {
  /** A Parent with one Child, each idle Headless, and the agent credentials of each. */
  const family = Effect.gen(function* () {
    const fixture = yield* setupAttach();
    const { fake, verbs, idleThread } = fixture;
    const { thread: parent, process: parentProcess } = yield* idleThread;
    const delegated = single(
      (yield* verbs.ben.delegate({
        where: { project: "alpha" },
        task: "Review it.",
        role: "general",
        parent: { ref: parent.id },
      })).delegated,
    );
    yield* waitFor(() => fake.processes.some((p) => p.spec.threadId === delegated.thread.id));
    const childProcess = fake.processes.find((p) => p.spec.threadId === delegated.thread.id)!;
    yield* childProcess.startTurn;
    yield* childProcess.endTurn("completed", "Reviewed.");
    yield* childProcess.handled;
    const agentOf = (process: typeof parentProcess) => ({
      threadId: process.spec.threadId,
      token: process.spec.env["REGENT_TOKEN"]!,
      session: process.sessionRef,
    });
    return {
      ...fixture,
      parent,
      child: delegated.thread,
      asParent: agentOf(parentProcess),
      asChild: agentOf(childProcess),
    };
  });

  it.effect("reaches its descendants, and is refused for its Parent, a stranger, and itself", () =>
    Effect.gen(function* () {
      const { dispatch, idleThread, parent, child, asParent, asChild } = yield* family;
      expect(yield* dispatch("thread.detach", { from: asParent }, child.id)).toMatchObject({
        outcome: "headless",
      });
      // Even --force, which is refused on a TUI, is a no-op on its Headless descendant.
      expect(
        yield* dispatch("thread.detach", { from: asParent, force: true }, child.id),
      ).toMatchObject({ outcome: "headless" });

      const { thread: stranger } = yield* idleThread;
      for (const [from, target] of [
        [asChild, parent],
        [asParent, stranger],
        [asParent, parent],
      ] as const) {
        const refusal = yield* rejected(dispatch("thread.detach", { from }, target.id));
        expect(refusal.error.message).toMatch(
          /is not a descendant of .*, so .* cannot Detach it: an agent may Detach only its own Children/,
        );
      }
    }).pipe(Effect.scoped),
  );

  it.effect("keeps its descendant's TUI that Ben opened, and cannot force it", () =>
    Effect.gen(function* () {
      const { dispatch, regent, attachRunning, child, asParent } = yield* family;
      yield* attachRunning(child.id);
      expect(yield* dispatch("thread.detach", { from: asParent }, child.id)).toMatchObject({
        outcome: "kept",
        reason: `you opened alpha/${child.name}'s TUI, so an agent cannot close it.`,
      });
      const forced = yield* rejected(
        dispatch("thread.detach", { from: asParent, force: true }, child.id),
      );
      expect(forced.error.message).toMatch(/An agent cannot force a Detach/);
      expect((yield* regent.show(child.id)).attach?.status).toBe("running");
    }).pipe(Effect.scoped),
  );
});

describe("attach --no-focus", () => {
  it.effect("of an Attached Thread neither focuses it nor opens it again", () =>
    Effect.gen(function* () {
      const { regent, thread, layout, attachRunning, asHook, dispatch } = yield* withHook();
      yield* attachRunning(thread.id);
      const hook = yield* asHook;
      expect(yield* hook.dispatch(ThreadAttach, {}, { threadId: thread.id })).toMatchObject({
        outcome: "attached",
        block: "block:test",
      });
      // Ben's own --no-focus too.
      expect(yield* dispatch("thread.attach", { focus: false }, thread.id)).toMatchObject({
        outcome: "attached",
      });
      yield* settle;
      expect(layout.focuses).toEqual([]);
      expect(layout.opens).toHaveLength(1);
      void regent;
    }).pipe(Effect.scoped),
  );
});
