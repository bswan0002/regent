/**
 * Attach and detach for Codex (#60, ADR-0012), driven over the daemon socket as the CLI and the
 * attached-run wrapper drive it, with a fake driver playing Codex's app-server and a fake
 * layout. The TUI is a second client of the running headless process: Attach never stops it,
 * and detach leaves it running.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { setupAttach, tuiCommand } from "./attachFixture.ts";

/**
 * A Codex Thread whose TUI runs on its idle headless process. A shared attach's open effect does
 * not wait for the TUI, so a drain covers the open.
 */
const attachedThread = Effect.gen(function* () {
  const setup = yield* setupAttach({ harness: "codex" });
  const {
    idleThread,
    wrapperFor,
    world: { layout, regent, verbs, drain },
  } = setup;
  const { thread, process } = yield* idleThread;
  yield* verbs.human.attach({ thread: { ref: thread.id } });
  yield* drain();
  expect(layout.opens).toHaveLength(1);
  const wrapper = wrapperFor(layout.opens[0]!.request);
  const tui = yield* wrapper.ready();
  yield* wrapper.started;
  yield* drain();
  expect((yield* regent.show(thread.id)).attach?.status).toBe("running");
  return { ...setup, thread, process, wrapper, tui };
});

describe("Attach for Codex", () => {
  it.effect("opens the TUI on the running app-server, which keeps the lease", () =>
    Effect.gen(function* () {
      const {
        fake,
        thread,
        process,
        tui,
        world: { regent },
      } = yield* attachedThread;
      expect(tui).toMatchObject({
        command: tuiCommand("codex"),
        args: [
          "resume",
          process.sessionRef,
          "--remote",
          `unix:///fake/app-server-${process.pid}.sock`,
          "-C",
          process.spec.cwd,
          "-m",
          "gpt-6-luna",
          "-c",
          "model_reasoning_effort=low",
          "-c",
          "check_for_update_on_startup=false",
        ],
      });
      expect(process.stopRequested).toBe(false);
      expect(process.tui).toEqual([true]);
      expect(fake.processes).toHaveLength(1);
      const detail = yield* regent.show(thread.id);
      expect(detail.mode).toBe("attached");
      expect(detail.lease).toMatchObject({ holder: "headless", pid: process.pid });
      expect(detail.attach).toMatchObject({
        status: "running",
        block: "block:test",
        shared: true,
      });
    }).pipe(Effect.scoped),
  );

  it.effect("starts the app-server for a Thread with no process, and with no session yet", () =>
    Effect.gen(function* () {
      const {
        fake,
        wrapperFor,
        world: { layout, regent, verbs, drain },
      } = yield* setupAttach({
        harness: "codex",
      });
      const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
      expect((yield* verbs.human.attach({ thread: { ref: thread.id } })).attached).toMatchObject({
        outcome: "attaching",
        midTurn: false,
      });
      yield* drain();
      expect(layout.opens).toHaveLength(1);
      expect(fake.processes).toHaveLength(1);
      const process = fake.latest;
      const tui = yield* wrapperFor(layout.opens[0]!.request).ready();
      expect(tui.args.slice(0, 4)).toEqual([
        "resume",
        process.sessionRef,
        "--remote",
        `unix:///fake/app-server-${process.pid}.sock`,
      ]);
      expect((yield* regent.show(thread.id)).session.current).toBe(process.sessionRef);

      // `regent create --attach` then sends the first Message, which runs on the same process.
      yield* verbs.human.send({ to: { ref: thread.id }, body: "First task." });
      yield* drain();
      expect(process.prompts).toHaveLength(1);
      expect(fake.processes).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("delivers Messages through the shared process, and its turns show in the TUI", () =>
    Effect.gen(function* () {
      const {
        fake,
        thread,
        process,
        world: { regent, verbs, drain },
      } = yield* attachedThread;
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Second task." });
      yield* drain();
      expect(process.prompts).toHaveLength(2);
      yield* process.startTurn;
      yield* process.endTurn("completed", "Done again.");
      yield* process.handled;
      yield* drain();
      const detail = yield* regent.show(thread.id);
      expect(detail.recentTurns).toHaveLength(2);
      expect(detail.recentTurns[0]).toMatchObject({ status: "completed", origin: "regent" });
      expect(fake.processes).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  // #526: Codex tells a turn the user typed in its TUI from one a delivery started.
  it.effect("puts a settled Thread back in play when the user types a prompt", () =>
    Effect.gen(function* () {
      const {
        thread,
        process,
        world: { regent, verbs, drain },
      } = yield* attachedThread;
      yield* verbs.human.settle({ thread: { ref: thread.id }, ifIdle: false });
      yield* process.startTurnByHuman;
      yield* process.handled;
      yield* drain();
      expect(yield* regent.show(thread.id)).toMatchObject({
        settledAt: null,
        turnState: "working",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("records the user's Esc as an interrupted turn that holds the inbox", () =>
    Effect.gen(function* () {
      const {
        thread,
        process,
        world: { regent, verbs, drain },
      } = yield* attachedThread;
      yield* process.startTurnByHuman;
      yield* process.handled;
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Wait for the user." });
      yield* process.endTurnByHuman;
      yield* process.handled;
      yield* drain();
      const detail = yield* regent.show(thread.id);
      expect(detail.recentTurns[0]).toMatchObject({ origin: "human", status: "interrupted" });
      // The daemon is idle and the Message is still pending: nothing delivered it.
      expect(yield* regent.messages(thread.id)).toContainEqual([
        "Wait for the user.",
        "queued",
        "pending",
      ]);
      expect(process.prompts).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("never stops the shared process for idleness while the TUI is on it", () =>
    Effect.gen(function* () {
      const {
        thread,
        process,
        wrapper,
        world: { regent, drain },
      } = yield* attachedThread;
      // A turn's end arms the idle timer even with the TUI on the process: it runs, and finds the
      // TUI there.
      yield* process.startTurn;
      yield* process.endTurn();
      yield* process.handled;
      const ended = yield* Clock.currentTimeMillis;
      yield* drain({ advance: true });
      expect(yield* Clock.currentTimeMillis).toBeGreaterThanOrEqual(ended + 120_000);
      expect(process.stopRequested).toBe(false);

      // Detached, it times out as any idle headless process, counted from the detach.
      yield* wrapper.exited(0);
      yield* drain();
      expect(process.tui).toEqual([true, false]);
      expect(process.stopRequested).toBe(false);
      const detached = yield* Clock.currentTimeMillis;
      yield* drain({ advance: true });
      expect(yield* process.stopRequest).toBe(detached + 120_000);
      expect((yield* regent.show(thread.id)).lease).toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("focuses the TUI of an already attached Thread", () =>
    Effect.gen(function* () {
      const {
        thread,
        world: { layout, verbs, drain },
      } = yield* attachedThread;
      expect((yield* verbs.human.attach({ thread: { ref: thread.id } })).attached).toMatchObject({
        outcome: "focused",
      });
      yield* drain();
      expect(layout.focuses).toEqual(["block:test"]);
      expect(layout.opens).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  // A shared attach's wrapper need not wait for the layout to exit (#783).
  it.effect("shows a TUI in the Rex apps once it starts, while its layout command runs on", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        wrapperFor,
        world: { layout, verbs, drain },
      } = yield* setupAttach({ harness: "codex", config: `[layouts]\nside = ["rex-side"]\n` });
      const { thread } = yield* idleThread;
      const exit = yield* Deferred.make<void>();
      layout.whileOpen = () => Deferred.await(exit);
      yield* verbs.human.attach({ thread: { ref: thread.id }, layout: "side" });
      yield* layout.opened(1);
      const wrapper = wrapperFor(layout.opens[0]!.request);
      yield* wrapper.ready("block:side");
      yield* wrapper.started;
      yield* drain({ held: 1 });
      expect(layout.shows).toEqual(["block:side"]);
      yield* Deferred.succeed(exit, undefined);
      yield* drain();
      expect(layout.shows).toEqual(["block:side"]);
    }).pipe(Effect.scoped),
  );

  it.effect("gives up an attach whose TUI never starts, and leaves the process running", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        world: { layout, regent, verbs, drain },
      } = yield* setupAttach({
        harness: "codex",
      });
      const { thread, process } = yield* idleThread;
      yield* verbs.human.attach({ thread: { ref: thread.id } });
      yield* drain();
      expect(layout.opens).toHaveLength(1);
      // Not with advance: the detach arms the idle timer, which would then stop the process.
      yield* TestClock.adjust("60 seconds");
      yield* drain();
      expect((yield* regent.show(thread.id)).attach).toBeNull();
      expect(process.tui).toEqual([true, false]);
      expect(process.stopRequested).toBe(false);
    }).pipe(Effect.scoped),
  );
});

describe("Detach for Codex", () => {
  it.effect("ends the attach when the app-server the TUI shared exits", () =>
    Effect.gen(function* () {
      const {
        fake,
        thread,
        process,
        world: { regent, verbs, drain },
      } = yield* attachedThread;
      yield* process.exit(1);
      yield* process.released;
      yield* drain();
      const detail = yield* regent.show(thread.id);
      expect(detail).toMatchObject({ mode: "headless", lease: null, attach: null });
      // The next Message starts a new app-server, which serves no TUI.
      yield* verbs.human.send({ to: { ref: thread.id }, body: "After the crash." });
      yield* drain();
      expect(fake.processes).toHaveLength(2);
      expect(fake.latest.prompts).toHaveLength(1);
      expect(fake.latest.tui).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves the app-server running, and the next Message runs headless on it", () =>
    Effect.gen(function* () {
      const {
        fake,
        thread,
        process,
        wrapper,
        world: { regent, verbs, drain },
      } = yield* attachedThread;
      expect(yield* wrapper.exited(0)).toMatchObject({ result: { outcome: "shared" } });
      yield* drain();
      const detail = yield* regent.show(thread.id);
      expect(detail.attach).toBeNull();
      expect(detail.mode).toBe("headless");
      expect(detail.lease).toMatchObject({ holder: "headless", pid: process.pid });
      expect(process.tui).toEqual([true, false]);
      expect(process.stopRequested).toBe(false);

      yield* verbs.human.send({ to: { ref: thread.id }, body: "After the TUI." });
      yield* drain();
      expect(process.prompts).toHaveLength(2);
      expect(fake.processes).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "settles nothing when the TUI leaves: the app-server keeps what it was sent (#414)",
    () =>
      Effect.gen(function* () {
        const {
          fake,
          thread,
          process,
          wrapper,
          world: { regent, verbs, settleWith, drain },
        } = yield* attachedThread;
        const asked: Array<string> = [];
        settleWith((delivery) => {
          asked.push(delivery.deliveryId);
          return "unread";
        });
        yield* verbs.human.send({ to: { ref: thread.id }, body: "Still on the app-server." });
        yield* drain();
        expect(process.prompts).toHaveLength(2);

        expect(yield* wrapper.exited(0)).toMatchObject({ result: { outcome: "shared" } });
        yield* drain();
        expect(asked).toEqual([]);
        yield* process.startTurn;
        yield* process.endTurn("completed", "Done.");
        yield* process.handled;
        yield* drain();
        expect(yield* regent.messages(thread.id)).toContainEqual([
          "Still on the app-server.",
          expect.any(String),
          "delivered",
        ]);
        expect(fake.processes).toHaveLength(1);
        expect(process.prompts).toHaveLength(2);
      }).pipe(Effect.scoped),
  );

  it.effect("leaves a turn running in the app-server when the TUI closes mid-turn", () =>
    Effect.gen(function* () {
      const {
        thread,
        process,
        wrapper,
        world: { regent, drain },
      } = yield* attachedThread;
      yield* process.startTurnByHuman;
      yield* process.handled;
      yield* wrapper.exited(0);
      yield* drain();
      const detail = yield* regent.show(thread.id);
      expect(detail.attach).toBeNull();
      expect(detail.turnState).toBe("working");
      expect(process.prompts).toHaveLength(1);
      yield* process.endTurn("completed", "Finished on its own.");
      yield* process.handled;
      yield* drain();
      expect((yield* regent.show(thread.id)).turnState).toBe("idle");
    }).pipe(Effect.scoped),
  );
});
