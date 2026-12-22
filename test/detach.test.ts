/**
 * `regent detach` and `attach --no-focus` (#177, ADR-0015), at the daemon socket: the close
 * instruction a running `regent attach --here` gets, the detach its exit report runs, and the
 * rules that keep a hook's or an agent's detach off a TUI that is the user's. The fake layout records
 * each open, and `here` plays the wrapper's close and exit.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Spawns a TUI of the test's own, and reads the events a watch recorded.
import * as NodeChildProcess from "node:child_process";
import * as NodeSqlite from "node:sqlite";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { processStart } from "../src/headless/processIdentity.ts";
import { statePaths } from "../src/paths.ts";
import type { HookOutcome } from "../src/hooks/HookRunner.ts";
import {
  type AttachSetupOptions,
  awaitingToolBoundary,
  setupAttach,
  setupFamily,
} from "./attachFixture.ts";
import { makeCli } from "./cliInProcess.ts";
import type { FakeLayout } from "./fakeLayout.ts";
import type { Drain } from "./harness.ts";
import type { FakeHookRun } from "./fakeHookRunner.ts";
import { readOutsideDaemon, realDeadline } from "./realWait.ts";

/**
 * An attach fixture with one Thread whose `post-create` hook ("hand") stays running for the
 * test, which calls the daemon with that run's credential, as the hook's own `regent` would.
 * The hook's run is an effect that stays in flight, so the tests drain with `held: 1`.
 */
const withHook = (options: AttachSetupOptions = {}) =>
  Effect.gen(function* () {
    const fixture = yield* setupAttach({
      config: '[hooks.post-create]\nhand = ["hand"]',
      ...options,
    });
    // A hook's credential lasts only while it runs.
    const done = yield* Deferred.make<HookOutcome>();
    fixture.world.hooks.play(() => Deferred.await(done));
    const run = yield* fixture.world.hooks.next.pipe(Effect.forkScoped);
    const { thread } = yield* fixture.idleThread;
    const hookRun: FakeHookRun = yield* Fiber.join(run);
    const asHook = fixture.world.verbs.hook(hookRun.credential);
    return { ...fixture, thread, hookRun, asHook };
  });

describe("regent detach", () => {
  it.effect("of a headless Thread succeeds and changes nothing", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        world: { regent, verbs, drain },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      yield* drain();
      const before = yield* regent.show(thread.id);
      expect((yield* verbs.human.detach({ thread: { ref: thread.id } })).detached).toEqual({
        outcome: "headless",
        thread: `alpha:${thread.name}`,
      });
      expect(yield* drain()).toBe(0);
      const after = yield* regent.show(thread.id);
      expect(after.mode).toBe("headless");
      expect(after.lease).toEqual(before.lease);
    }).pipe(Effect.scoped),
  );

  it.effect("closes an attached Thread's TUI, and its exit detaches the Thread", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        attachRunning,
        world: { regent, verbs, drain },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      const { wrapper } = yield* attachRunning(thread.id);
      expect((yield* verbs.human.detach({ thread: { ref: thread.id } })).detached).toMatchObject({
        outcome: "closing",
      });
      expect((yield* regent.show(thread.id)).attach?.closingBy).toBe("human");
      yield* wrapper.closed;
      // Asked again, as a replayed hook would: still closing.
      expect((yield* verbs.human.detach({ thread: { ref: thread.id } })).detached).toMatchObject({
        outcome: "closing",
      });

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

  it.effect("regent list --json shows the attach from its handoff until the detach (#500)", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        wrapperFor,
        world: { regent, verbs, layout, drain, root, stateDir },
      } = yield* setupAttach({
        driver: {
          holdStops: true,
        },
      });
      const { thread, process } = yield* idleThread;
      const attachOf = () =>
        Effect.gen(function* () {
          const listed = yield* makeCli({ root, stateDir }).json(["list", "--all"]);
          return listed.threads.find((row: { id: string }) => row.id === thread.id).attach;
        });
      yield* drain();
      expect(yield* attachOf()).toBeNull();

      yield* verbs.human.attach({ thread: { ref: thread.id } });
      yield* process.stopRequest;
      expect(yield* attachOf()).toEqual({ status: "handoff", block: null });

      // The layout opened at once (#501); the handoff ends at the exit.
      yield* layout.opened(1);
      yield* process.exit(0);
      yield* drain();
      expect(yield* attachOf()).toEqual({ status: "opening", block: null });

      const wrapper = wrapperFor(layout.opens[0]!.request);
      yield* wrapper.ready();
      yield* wrapper.started;
      yield* drain();
      expect(yield* attachOf()).toEqual({ status: "running", block: "block:test" });

      yield* verbs.human.detach({ thread: { ref: thread.id } });
      expect(yield* attachOf()).toEqual({ status: "closing", block: "block:test" });
      expect((yield* regent.show(thread.id)).attach).toMatchObject({
        status: "running",
        closingBy: "human",
      });

      yield* wrapper.exited(0);
      yield* drain();
      expect(yield* attachOf()).toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("of a Thread mid-turn closes its TUI, and the turn continues headless", () =>
    Effect.gen(function* () {
      const {
        fake,
        idleThread,
        attachRunning,
        world: { regent, verbs, drain },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      const { pi, wrapper } = yield* attachRunning(thread.id);
      yield* pi.humanTypes;
      yield* drain();
      expect((yield* regent.show(thread.id)).turnState).toBe("working");

      expect((yield* verbs.human.detach({ thread: { ref: thread.id } })).detached).toMatchObject({
        outcome: "closing",
      });
      yield* wrapper.closed;
      // The wrapper hung up the TUI, which went down mid-turn, and reported its exit.
      yield* wrapper.exited(129);
      yield* drain();
      expect(fake.processes).toHaveLength(2);
      expect(fake.latest.prompts).toHaveLength(1);
      expect(fake.latest.prompts[0]).toMatch(/TUI the human had open on this session closed/);
      expect((yield* regent.show(thread.id)).mode).toBe("headless");
    }).pipe(Effect.scoped),
  );

  it.effect("of an attach still opening closes its TUI as soon as it starts", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        wrapperFor,
        world: { layout, regent, verbs, drain },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      yield* verbs.human.attach({ thread: { ref: thread.id } });
      yield* layout.opened(1);
      // The idle Thread's handoff is over, so the attach waits only for its wrapper.
      yield* drain();
      expect((yield* verbs.human.detach({ thread: { ref: thread.id } })).detached).toMatchObject({
        outcome: "closing",
      });
      // The layout runs its command late: the TUI starts and is told to close at once.
      const wrapper = wrapperFor(layout.opens[0]!.request);
      yield* wrapper.ready();
      yield* wrapper.started;
      yield* wrapper.closed;
      yield* wrapper.exited(129);
      yield* drain();
      expect((yield* regent.show(thread.id)).mode).toBe("headless");
    }).pipe(Effect.scoped),
  );

  /** A Thread mid-turn, attached: the yield waits for the turn's next tool boundary. */
  const attachMidTurn = Effect.gen(function* () {
    const fixture = yield* setupAttach({
      driver: {
        holdInterrupts: true,
      },
    });
    const {
      fake,
      world: { layout, regent, verbs, drain },
    } = fixture;
    const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
    yield* verbs.human.send({ to: { ref: thread.id }, body: "Long task." });
    yield* drain();
    const process = fake.latest;
    yield* process.startTurn;
    yield* process.handled;
    expect((yield* regent.show(thread.id)).turnState).toBe("working");
    const boundary = yield* awaitingToolBoundary(regent.peek(thread.id));
    expect((yield* verbs.human.attach({ thread: { ref: thread.id } })).attached).toMatchObject({
      midTurn: true,
    });
    // The layout opens before the handoff waits (#501), and its wrapper joins the attach.
    yield* layout.opened(1);
    yield* fixture.world.dispatch("thread.attach", { here: true }, thread.id);
    yield* boundary;
    return { ...fixture, thread, process };
  });

  it.effect("of an attach still waiting for a tool boundary leaves the turn running headless", () =>
    Effect.gen(function* () {
      const {
        fake,
        thread,
        process,
        world: { regent, verbs, drain },
      } = yield* attachMidTurn;
      expect((yield* verbs.human.detach({ thread: { ref: thread.id } })).detached).toMatchObject({
        outcome: "closing",
      });
      yield* drain();
      // The yield stood down: nothing was interrupted, and the Thread never left headless.
      expect((yield* regent.show(thread.id)).mode).toBe("headless");
      yield* process.activity({ kind: "tool-ended", tool: "bash", isError: false });
      yield* drain();
      expect(process.interrupts).toBe(0);
      yield* process.endTurn("completed", "All done.");
      yield* process.handled;
      yield* drain();
      expect(fake.processes).toHaveLength(1);
      expect((yield* regent.show(thread.id)).recentTurns[0]).toMatchObject({
        status: "completed",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("of an attach whose yield already stopped the turn continues it headless", () =>
    Effect.gen(function* () {
      const {
        fake,
        thread,
        process,
        world: { regent, verbs, drain },
      } = yield* attachMidTurn;
      yield* process.activity({ kind: "tool-ended", tool: "bash", isError: false });
      yield* process.interrupted(1);
      expect((yield* verbs.human.detach({ thread: { ref: thread.id } })).detached).toMatchObject({
        outcome: "closing",
      });
      yield* process.endTurn("interrupted", "Halfway through.");
      yield* process.ackInterrupt;
      yield* drain();
      expect(fake.processes).toHaveLength(2);
      expect(fake.latest.prompts).toHaveLength(1);
      expect(fake.latest.prompts[0]).toMatch(/Halfway through\./);
      expect((yield* regent.show(thread.id)).mode).toBe("headless");
    }).pipe(Effect.scoped),
  );
});

describe("a hook's or an agent's regent detach", () => {
  it.effect("keeps a TUI the user opened, and a hook's --force closes it", () =>
    Effect.gen(function* () {
      const {
        thread,
        attachRunning,
        asHook,
        world: { regent },
      } = yield* withHook();
      const { wrapper } = yield* attachRunning(thread.id);

      expect((yield* asHook.detach({ thread: { ref: thread.id } })).detached).toEqual({
        outcome: "kept",
        thread: `alpha:${thread.name}`,
        reason: `you opened alpha:${thread.name}'s TUI, so a hook cannot close it without --force.`,
      });
      expect((yield* regent.show(thread.id)).attach?.status).toBe("running");

      expect(
        (yield* asHook.detach({ thread: { ref: thread.id }, force: true })).detached,
      ).toMatchObject({ outcome: "closing" });
      yield* wrapper.closed;
    }).pipe(Effect.scoped),
  );

  it.effect("closes a TUI a hook opened, until the user types in it", () =>
    Effect.gen(function* () {
      const {
        thread,
        wrapperFor,
        loadExtension,
        asHook,
        world: { regent, layout, drain },
      } = yield* withHook();
      yield* asHook.attach({ thread: { ref: thread.id } });
      yield* layout.opened(1);
      const wrapper = wrapperFor(layout.opens[0]!.request);
      const tui = yield* wrapper.ready();
      yield* wrapper.started;
      const pi = loadExtension(wrapper.env, tui.args[1]!);
      yield* pi.emit("session_start", { reason: "startup" });
      yield* readOutsideDaemon(
        "the pi extension's adapter registers with the daemon over its own socket",
        regent.show(thread.id),
        (detail) => detail.attach?.adapter === true,
      );

      yield* pi.humanTypes;
      yield* drain({ held: 1 });
      expect((yield* regent.show(thread.id)).turnState).toBe("working");
      expect((yield* asHook.detach({ thread: { ref: thread.id } })).detached).toMatchObject({
        outcome: "kept",
        reason: `you have typed in alpha:${thread.name}'s TUI, so a hook cannot close it without --force.`,
      });
    }).pipe(Effect.scoped),
  );
});

describe("an agent's regent detach", () => {
  // ADR-0020: an agent has the user's reach, so it detaches any Thread.
  it.effect("reaches its descendants, its parent, a stranger, and itself", () =>
    Effect.gen(function* () {
      const {
        fake,
        idleThread,
        parent,
        child,
        world: { verbs, processOf },
      } = yield* setupFamily();
      const asParent = verbs.of(yield* processOf(fake, parent.id));
      const asChild = verbs.of(yield* processOf(fake, child.id));
      expect((yield* asParent.detach({ thread: { ref: child.id } })).detached).toMatchObject({
        outcome: "headless",
      });
      // --force is a no-op on a headless Thread.
      expect(
        (yield* asParent.detach({ thread: { ref: child.id }, force: true })).detached,
      ).toMatchObject({ outcome: "headless" });

      const { thread: stranger } = yield* idleThread;
      for (const [from, target] of [
        [asChild, parent],
        [asParent, stranger],
        [asParent, parent],
      ] as const) {
        expect((yield* from.detach({ thread: { ref: target.id } })).detached).toMatchObject({
          outcome: "headless",
        });
      }
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a TUI the user opened, and closes it with --force (#566)", () =>
    Effect.gen(function* () {
      const {
        fake,
        attachRunning,
        parent,
        child,
        world: { verbs, processOf, regent },
      } = yield* setupFamily();
      const asParent = verbs.of(yield* processOf(fake, parent.id));
      const { wrapper } = yield* attachRunning(child.id);
      expect((yield* asParent.detach({ thread: { ref: child.id } })).detached).toMatchObject({
        outcome: "kept",
        reason: `you opened alpha:${child.name}'s TUI, so an agent cannot close it without --force.`,
      });
      expect((yield* regent.show(child.id)).attach?.status).toBe("running");
      expect(
        (yield* asParent.detach({ thread: { ref: child.id }, force: true })).detached,
      ).toMatchObject({ outcome: "closing" });
      yield* wrapper.closed;
    }).pipe(Effect.scoped),
  );
});

describe("attach --no-focus", () => {
  it.effect("of an attached Thread neither focuses it nor opens it again", () =>
    Effect.gen(function* () {
      const {
        thread,
        attachRunning,
        asHook,
        world: { layout, verbs, drain },
      } = yield* withHook();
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
      // Only the hook's run is still in flight: no focus or open effect ran.
      yield* drain({ held: 1 });
      expect(layout.focuses).toEqual([]);
      expect(layout.opens).toHaveLength(1);
    }).pipe(Effect.scoped),
  );
});

/** The payloads of a Thread's events of one type, read from the daemon's database. */
const eventsOf = (stateDir: string, threadId: string, type: string): Array<unknown> => {
  const db = new NodeSqlite.DatabaseSync(statePaths(stateDir).database, {
    readOnly: true,
  });
  try {
    return db
      .prepare(
        "SELECT payload_json FROM events WHERE thread_id = ? AND event_type = ? ORDER BY sequence",
      )
      .all(threadId, type)
      .map((row) => JSON.parse(String(row["payload_json"])));
  } finally {
    db.close();
  }
};

/**
 * A tab closed in the Rex app (#493): Rex holds its blocks, programs running, out of every window
 * for about a minute so the close can be undone, and hangs up nothing until it frees them. Only
 * Rex knows the block is closed, so the Daemon's block watch asks it when Rex's events say the
 * block's session changed (`src/attach/blockWatch.ts`).
 */
/**
 * Waits for the attach's first watch, which hands its block to the Daemon's block watch, and for
 * that watch's Rex event stream. The watch starts the stream on a fiber of its own, which a drain
 * does not see (#940), so the stream's start is awaited, with a real-time deadline.
 */
const watched = (layout: FakeLayout, drain: Drain) =>
  Effect.gen(function* () {
    yield* drain();
    yield* TestClock.adjust("2 seconds");
    yield* drain();
    yield* Effect.raceFirst(
      layout.streamed(1),
      realDeadline(5_000).pipe(
        Effect.andThen(Effect.die(new Error("the block watch never started its Rex event stream"))),
      ),
    );
    expect(layout.streams.running).toBe(1);
  });

describe("a TUI whose Rex block was closed", () => {
  it.effect("checks a quiet attach through drain without committing its unchanged answer", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        attachRunning,
        world: { layout, drain, stateDir, regent },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      const { wrapper } = yield* attachRunning(thread.id);
      yield* watched(layout, drain);
      const db = new NodeSqlite.DatabaseSync(statePaths(stateDir).database, { readOnly: true });
      try {
        const version = () => db.prepare("PRAGMA data_version").get()?.["data_version"];
        const before = version();
        for (let tick = 0; tick < 16; tick++) {
          yield* TestClock.adjust("2 seconds");
          expect(yield* drain()).toBeGreaterThanOrEqual(1);
        }
        expect(version()).toBe(before);
        yield* wrapper.exited(0);
        yield* drain({ advance: true });
        expect((yield* regent.show(thread.id)).attach).toBeNull();
        yield* TestClock.adjust("4 seconds");
        expect(yield* drain()).toBe(0);
      } finally {
        db.close();
      }
    }).pipe(Effect.scoped),
  );

  it.effect("is closed at Rex's event of it, and its exit detaches the Thread", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        attachRunning,
        world: { layout, regent, drain },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      const { wrapper } = yield* attachRunning(thread.id);
      yield* watched(layout, drain);
      // No clock moves: the event, not a poll, finds the close.
      yield* layout.closeBlock("block:test");
      yield* drain();
      // The watch saw the block close, not who closed it (#755).
      expect((yield* regent.show(thread.id)).attach?.closingBy).toBe("daemon");
      yield* wrapper.closed;

      // The wrapper hung up the TUI, as Rex would have a minute later.
      yield* wrapper.exited(129);
      yield* drain();
      expect(yield* regent.show(thread.id)).toMatchObject({ mode: "headless", attach: null });
    }).pipe(Effect.scoped),
  );

  it.effect("is watched on after the close, so a TUI that dies unreported still detaches", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        here,
        world: { layout, regent, drain },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      const wrapper = here(thread.id);
      yield* wrapper.ready();
      // A TUI of the test's own, which it ends without a report, as a wrapper killed with it.
      const tui = yield* Effect.acquireRelease(
        Effect.sync(() => NodeChildProcess.spawn("sleep", ["60"], { stdio: "ignore" })),
        (child) => Effect.sync(() => child.kill()),
      );
      yield* wrapper.startedAs(tui.pid!, processStart(tui.pid!)!);
      yield* watched(layout, drain);
      yield* layout.closeBlock("block:test");
      yield* drain();
      // The watch saw the block close, not who closed it (#755).
      expect((yield* regent.show(thread.id)).attach?.closingBy).toBe("daemon");

      yield* Effect.callback<void>((resume) => {
        tui.once("exit", () => resume(Effect.void));
        tui.kill();
      });
      yield* drain({ advance: true });
      expect(yield* regent.show(thread.id)).toMatchObject({ mode: "headless", attach: null });
    }).pipe(Effect.scoped),
  );

  it.effect("stays attached while its block is open, or while Rex cannot say", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        attachRunning,
        world: { layout, regent, drain, stateDir },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      yield* attachRunning(thread.id);
      yield* watched(layout, drain);
      yield* TestClock.adjust("10 seconds");
      yield* drain();
      layout.blockOpenFails = true;
      yield* layout.change();
      yield* TestClock.adjust("10 seconds");
      yield* drain();
      const detail = yield* regent.show(thread.id);
      expect(detail.mode).toBe("attached");
      expect(detail.attach?.closingBy).toBeUndefined();
      // Rex's failure is recorded once, not read as a close (#755), and the watch goes on.
      const failed = () => eventsOf(stateDir, thread.id, "attach.watch-failed");
      expect(failed()).toEqual([{ detail: "no Rex server is running" }]);
      yield* layout.change();
      yield* TestClock.adjust("10 seconds");
      yield* drain();
      expect(failed()).toHaveLength(1);
      layout.blockOpenFails = false;
      yield* layout.closeBlock("block:test");
      yield* drain();
      expect((yield* regent.show(thread.id)).attach?.closingBy).toBe("daemon");
    }).pipe(Effect.scoped),
  );

  it.effect("makes `regent attach` say why it cannot focus it, and exit non-zero", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const {
        idleThread,
        attachRunning,
        world: { layout },
      } = fixture;
      const { thread } = yield* idleThread;
      yield* attachRunning(thread.id);
      const { run } = makeCli(fixture.world);
      const asRex = { rex: layout.layout };
      const open = yield* run(["attach", thread.id], asRex);
      expect(open).toMatchObject({ code: 0, stderr: "" });
      expect(open.stdout).toMatch(/already attached, in Rex block:test; focused its TUI/);

      layout.closedBlocks.add("block:test");
      for (const args of [
        ["attach", thread.id],
        ["attach", thread.id, "--here"],
      ]) {
        const closed = yield* run(args, asRex);
        expect(closed.code).toBe(1);
        expect(closed.stdout).toBe("");
        expect(closed.stderr).toMatch(
          /still attached to a TUI in Rex block:test, which was closed.*run regent attach again then/,
        );
      }
    }).pipe(Effect.scoped),
  );

  it.effect("gets no attention item when an attach tries to focus it", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        attachRunning,
        world: { layout, regent, verbs, drain },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      yield* attachRunning(thread.id);
      layout.closedBlocks.add("block:test");
      expect((yield* verbs.human.attach({ thread: { ref: thread.id } })).attached).toMatchObject({
        outcome: "focused",
        block: "block:test",
      });
      // Past the focus's retries, which a failed focus runs before it raises an attention item.
      yield* drain({ advance: true });
      expect(layout.focuses).toEqual(["block:test"]);
      expect(yield* regent.attention()).toEqual([]);
    }).pipe(Effect.scoped),
  );
});
