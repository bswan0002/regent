/**
 * `regent detach` and `attach --no-focus` (#177, ADR-0015), at the Daemon socket: the close
 * instruction a running `regent attach --here` gets, the Detach its exit report runs, and the
 * rules that keep a Hook's or an agent's Detach off a TUI that is the user's. The fake Layout records
 * each open, and `here` plays the wrapper's close and exit.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type { HookOutcome } from "../src/hooks/HookRunner.ts";
import { type AttachSetupOptions, setupAttach, setupFamily } from "./attachFixture.ts";
import type { FakeHookRun } from "./fakeHookRunner.ts";
import { rejected } from "./harness.ts";
import { readOutsideDaemon } from "./realWait.ts";

/**
 * An Attach fixture with one Thread whose `post-create` Hook ("hand") stays running for the
 * test, which calls the Daemon with that run's credential, as the Hook's own `regent` would.
 * The Hook's run is an effect that stays in flight, so the tests drain with `held: 1`.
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
    const asHook = fixture.verbs.hook(hookRun.credential);
    return { ...fixture, thread, hookRun, asHook };
  });

describe("regent detach", () => {
  it.effect("of a Headless Thread succeeds and changes nothing", () =>
    Effect.gen(function* () {
      const { regent, verbs, idleThread, drain } = yield* setupAttach();
      const { thread } = yield* idleThread;
      yield* drain();
      const before = yield* regent.show(thread.id);
      expect((yield* verbs.human.detach({ thread: { ref: thread.id } })).detached).toEqual({
        outcome: "headless",
        thread: `alpha/${thread.name}`,
      });
      expect(yield* drain()).toBe(0);
      const after = yield* regent.show(thread.id);
      expect(after.mode).toBe("headless");
      expect(after.lease).toEqual(before.lease);
    }).pipe(Effect.scoped),
  );

  it.effect("closes an Attached Thread's TUI, and its exit Detaches the Thread", () =>
    Effect.gen(function* () {
      const { regent, verbs, idleThread, attachRunning, drain } = yield* setupAttach();
      const { thread } = yield* idleThread;
      const { wrapper } = yield* attachRunning(thread.id);
      expect((yield* verbs.human.detach({ thread: { ref: thread.id } })).detached).toMatchObject({
        outcome: "closing",
      });
      expect((yield* regent.show(thread.id)).attach?.closingBy).toBe("human");
      expect(yield* wrapper.instruction).toEqual({ instruction: "close" });
      // Asked again, as a replayed Hook would: still closing, and still told to close.
      expect((yield* verbs.human.detach({ thread: { ref: thread.id } })).detached).toMatchObject({
        outcome: "closing",
      });
      expect(yield* wrapper.instruction).toEqual({ instruction: "close" });

      yield* wrapper.exited(0);
      yield* drain();
      const detail = yield* regent.show(thread.id);
      expect(detail.mode).toBe("headless");
      expect(detail.lease).toBeNull();
      expect((yield* verbs.human.detach({ thread: { ref: thread.id } })).detached).toMatchObject({
        outcome: "headless",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("of a Thread mid-turn closes its TUI, and the turn continues Headless", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs, idleThread, attachRunning, drain } = yield* setupAttach();
      const { thread } = yield* idleThread;
      const { pi, wrapper } = yield* attachRunning(thread.id);
      yield* pi.humanTypes;
      yield* drain();
      expect((yield* regent.show(thread.id)).turnState).toBe("working");

      expect((yield* verbs.human.detach({ thread: { ref: thread.id } })).detached).toMatchObject({
        outcome: "closing",
      });
      expect(yield* wrapper.instruction).toEqual({ instruction: "close" });
      // The wrapper hung up the TUI, which went down mid-turn, and reported its exit.
      yield* wrapper.exited(129);
      yield* drain();
      expect(fake.processes).toHaveLength(2);
      expect(fake.latest.prompts).toHaveLength(1);
      expect(fake.latest.prompts[0]).toMatch(/TUI the human had open on this session closed/);
      expect((yield* regent.show(thread.id)).mode).toBe("headless");
    }).pipe(Effect.scoped),
  );

  it.effect("of an Attach still opening closes its TUI as soon as it starts", () =>
    Effect.gen(function* () {
      const { layout, regent, verbs, idleThread, wrapperFor, drain } = yield* setupAttach();
      const { thread } = yield* idleThread;
      yield* verbs.human.attach({ thread: { ref: thread.id } });
      yield* layout.opened(1);
      expect((yield* verbs.human.detach({ thread: { ref: thread.id } })).detached).toMatchObject({
        outcome: "closing",
      });
      // The Layout runs its command late: the TUI starts and is told to close at once.
      const wrapper = wrapperFor(layout.opens[0]!.request);
      yield* wrapper.ready();
      yield* wrapper.started;
      expect(yield* wrapper.instruction).toEqual({ instruction: "close" });
      yield* wrapper.exited(129);
      yield* drain();
      expect((yield* regent.show(thread.id)).mode).toBe("headless");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "of an Attach still stopping a turn opens no TUI, and continues the turn Headless",
    () =>
      Effect.gen(function* () {
        const { fake, layout, regent, verbs, drain } = yield* setupAttach({
          holdInterrupts: true,
        });
        const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
        yield* verbs.human.send({ to: { ref: thread.id }, body: "Long task." });
        yield* drain();
        expect(fake.processes).toHaveLength(1);
        const process = fake.latest;
        expect(process.prompts).toHaveLength(1);
        yield* process.startTurn;
        yield* process.handled;
        expect((yield* regent.show(thread.id)).turnState).toBe("working");
        expect((yield* verbs.human.attach({ thread: { ref: thread.id } })).attached).toMatchObject({
          midTurn: true,
        });
        expect((yield* verbs.human.detach({ thread: { ref: thread.id } })).detached).toMatchObject({
          outcome: "closing",
        });

        yield* process.activity({ kind: "tool-ended", tool: "bash", isError: false });
        yield* process.interrupted(1);
        yield* process.endTurn("interrupted", "Halfway through.");
        yield* process.ackInterrupt;
        yield* drain();
        expect(fake.processes).toHaveLength(2);
        expect(fake.latest.prompts).toHaveLength(1);
        expect(fake.latest.prompts[0]).toMatch(/Halfway through\./);
        expect(layout.opens).toHaveLength(0);
        expect((yield* regent.show(thread.id)).mode).toBe("headless");
      }).pipe(Effect.scoped),
  );
});

describe("a Hook's or an agent's regent detach", () => {
  it.effect("keeps a TUI the user opened, and a Hook's --force closes it", () =>
    Effect.gen(function* () {
      const { regent, thread, attachRunning, asHook } = yield* withHook();
      const { wrapper } = yield* attachRunning(thread.id);

      expect((yield* asHook.detach({ thread: { ref: thread.id } })).detached).toEqual({
        outcome: "kept",
        thread: `alpha/${thread.name}`,
        reason: `you opened alpha/${thread.name}'s TUI, so a Hook cannot close it without --force.`,
      });
      expect((yield* regent.show(thread.id)).attach?.status).toBe("running");

      expect(
        (yield* asHook.detach({ thread: { ref: thread.id }, force: true })).detached,
      ).toMatchObject({ outcome: "closing" });
      expect(yield* wrapper.instruction).toEqual({ instruction: "close" });
    }).pipe(Effect.scoped),
  );

  it.effect("closes a TUI a Hook opened, until the user types in it", () =>
    Effect.gen(function* () {
      const { regent, thread, layout, wrapperFor, loadExtension, asHook, drain } =
        yield* withHook();
      yield* asHook.attach({ thread: { ref: thread.id } });
      yield* layout.opened(1);
      const wrapper = wrapperFor(layout.opens[0]!.request);
      const tui = yield* wrapper.ready();
      yield* wrapper.started;
      const pi = loadExtension(wrapper.env, tui.args[1]!);
      yield* pi.emit("session_start", { reason: "startup" });
      yield* readOutsideDaemon(
        "the pi extension's Adapter registers with the Daemon over its own socket",
        regent.show(thread.id),
        (detail) => detail.attach?.adapter === true,
      );

      yield* pi.humanTypes;
      yield* drain({ held: 1 });
      expect((yield* regent.show(thread.id)).turnState).toBe("working");
      expect((yield* asHook.detach({ thread: { ref: thread.id } })).detached).toMatchObject({
        outcome: "kept",
        reason: `you have typed in alpha/${thread.name}'s TUI, so a Hook cannot close it without --force.`,
      });
    }).pipe(Effect.scoped),
  );
});

describe("an agent's regent detach", () => {
  it.effect("reaches its descendants, and is refused for its Parent, a stranger, and itself", () =>
    Effect.gen(function* () {
      const { fake, verbs, processOf, idleThread, parent, child } = yield* setupFamily();
      const asParent = verbs.of(yield* processOf(fake, parent.id));
      const asChild = verbs.of(yield* processOf(fake, child.id));
      expect((yield* asParent.detach({ thread: { ref: child.id } })).detached).toMatchObject({
        outcome: "headless",
      });
      // Even --force, which is refused on a TUI, is a no-op on its Headless descendant.
      expect(
        (yield* asParent.detach({ thread: { ref: child.id }, force: true })).detached,
      ).toMatchObject({ outcome: "headless" });

      const { thread: stranger } = yield* idleThread;
      for (const [from, target] of [
        [asChild, parent],
        [asParent, stranger],
        [asParent, parent],
      ] as const) {
        const refusal = yield* rejected(from.detach({ thread: { ref: target.id } }));
        expect(refusal.error.message).toMatch(
          /is not a descendant of .*, so .* cannot Detach it: an agent may Detach only its own Children/,
        );
      }
    }).pipe(Effect.scoped),
  );

  it.effect("keeps its descendant's TUI that the user opened, and cannot force it", () =>
    Effect.gen(function* () {
      const { fake, verbs, processOf, regent, attachRunning, parent, child } = yield* setupFamily();
      const asParent = verbs.of(yield* processOf(fake, parent.id));
      yield* attachRunning(child.id);
      expect((yield* asParent.detach({ thread: { ref: child.id } })).detached).toMatchObject({
        outcome: "kept",
        reason: `you opened alpha/${child.name}'s TUI, so an agent cannot close it.`,
      });
      const forced = yield* rejected(asParent.detach({ thread: { ref: child.id }, force: true }));
      expect(forced.error.message).toMatch(/An agent cannot force a Detach/);
      expect((yield* regent.show(child.id)).attach?.status).toBe("running");
    }).pipe(Effect.scoped),
  );
});

describe("attach --no-focus", () => {
  it.effect("of an Attached Thread neither focuses it nor opens it again", () =>
    Effect.gen(function* () {
      const { thread, layout, verbs, attachRunning, asHook, drain } = yield* withHook();
      yield* attachRunning(thread.id);
      expect((yield* asHook.attach({ thread: { ref: thread.id } })).attached).toMatchObject({
        outcome: "attached",
        block: "block:test",
      });
      // The user's own --no-focus too.
      expect(
        (yield* verbs.human.attach({ thread: { ref: thread.id }, focus: false })).attached,
      ).toMatchObject({
        outcome: "attached",
      });
      // Only the Hook's run is still in flight: no focus or open effect ran.
      yield* drain({ held: 1 });
      expect(layout.focuses).toEqual([]);
      expect(layout.opens).toHaveLength(1);
    }).pipe(Effect.scoped),
  );
});
