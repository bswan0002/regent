/**
 * Attach and Detach for Codex (#60, ADR-0012), driven over the Daemon socket as the CLI and the
 * attached-run wrapper drive it, with a fake Driver playing Codex's app-server and a fake
 * Layout. The TUI is a second client of the running Headless process: Attach never stops it,
 * and Detach leaves it running.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { setupAttach, tuiCommand } from "./attachFixture.ts";
import { advanceOutsideOutbox } from "./realWait.ts";

/**
 * A Codex Thread whose TUI runs on its idle Headless process. A shared Attach's open effect does
 * not wait for the TUI, so a drain covers the open.
 */
const attachedThread = Effect.gen(function* () {
  const setup = yield* setupAttach({ harness: "codex" });
  const { layout, regent, verbs, idleThread, wrapperFor, drain } = setup;
  const { thread, process } = yield* idleThread;
  yield* verbs.ben.attach({ thread: { ref: thread.id } });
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
  it.effect("opens the TUI on the running app-server, which keeps the Lease", () =>
    Effect.gen(function* () {
      const { fake, regent, thread, process, tui } = yield* attachedThread;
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
      const { fake, layout, regent, verbs, wrapperFor, drain } = yield* setupAttach({
        harness: "codex",
      });
      const thread = (yield* verbs.ben.create({ where: { project: "alpha" } })).thread;
      expect((yield* verbs.ben.attach({ thread: { ref: thread.id } })).attached).toMatchObject({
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

      // `regent new --attach` then sends the first Message, which runs on the same process.
      yield* verbs.ben.send({ to: { ref: thread.id }, body: "First task." });
      yield* drain();
      expect(process.prompts).toHaveLength(1);
      expect(fake.processes).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("delivers Messages through the shared process, and its turns show in the TUI", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs, thread, process, drain } = yield* attachedThread;
      yield* verbs.ben.send({ to: { ref: thread.id }, body: "Second task." });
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

  it.effect("records Ben's Esc as an interrupted turn that holds the Inbox", () =>
    Effect.gen(function* () {
      const { regent, verbs, thread, process, drain } = yield* attachedThread;
      yield* process.startTurnByBen;
      yield* process.handled;
      yield* verbs.ben.send({ to: { ref: thread.id }, body: "Wait for Ben." });
      yield* process.endTurnByBen;
      yield* process.handled;
      yield* drain();
      const detail = yield* regent.show(thread.id);
      expect(detail.recentTurns[0]).toMatchObject({ origin: "ben", status: "interrupted" });
      // The Daemon is idle and the Message is still pending: nothing delivered it.
      expect(yield* regent.messages(thread.id)).toContainEqual([
        "Wait for Ben.",
        "queued",
        "pending",
      ]);
      expect(process.prompts).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("never stops the shared process for idleness while the TUI is on it", () =>
    Effect.gen(function* () {
      const { regent, thread, process, wrapper, drain } = yield* attachedThread;
      // The idle timer fires inside this move and takes the Thread's lock before it reads
      // anything. The Detach below waits on that lock, so a stop it made would show after it.
      yield* TestClock.adjust("10 minutes");
      yield* drain({ advance: true });
      expect(process.stopRequested).toBe(false);

      // Detached, it times out as any idle Headless process. The Detach arms the idle timer
      // before its effect ends, so the drain leaves it set for the next move.
      yield* wrapper.exited(0);
      yield* drain();
      expect(process.tui).toEqual([true, false]);
      expect(process.stopRequested).toBe(false);
      // Past the idle timeout. The stop comes after the timer's database read, so the process is
      // released after the move, not within it.
      yield* TestClock.adjust("10 minutes");
      yield* process.released;
      yield* drain();
      expect((yield* regent.show(thread.id)).lease).toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("focuses the TUI of an already Attached Thread", () =>
    Effect.gen(function* () {
      const { layout, verbs, thread, drain } = yield* attachedThread;
      expect((yield* verbs.ben.attach({ thread: { ref: thread.id } })).attached).toMatchObject({
        outcome: "focused",
      });
      yield* drain();
      expect(layout.focuses).toEqual(["block:test"]);
      expect(layout.opens).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("gives up an Attach whose TUI never starts, and leaves the process running", () =>
    Effect.gen(function* () {
      const { layout, regent, verbs, idleThread, drain } = yield* setupAttach({
        harness: "codex",
      });
      const { thread, process } = yield* idleThread;
      yield* verbs.ben.attach({ thread: { ref: thread.id } });
      yield* drain();
      expect(layout.opens).toHaveLength(1);
      yield* TestClock.adjust("61 seconds");
      // The pid watch's next poll may be set after that move, behind a database read.
      yield* advanceOutsideOutbox(
        "the pid watch finds the Attach still opening past its timeout and gives it up",
        () => process.tui.length === 2,
        "2 seconds",
      );
      yield* drain();
      expect((yield* regent.show(thread.id)).attach).toBeNull();
      expect(process.tui).toEqual([true, false]);
      expect(process.stopRequested).toBe(false);
    }).pipe(Effect.scoped),
  );
});

describe("Detach for Codex", () => {
  it.effect("ends the Attach when the app-server the TUI shared exits", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs, thread, process, drain } = yield* attachedThread;
      yield* process.exit(1);
      yield* process.released;
      yield* drain();
      const detail = yield* regent.show(thread.id);
      expect(detail).toMatchObject({ mode: "headless", lease: null, attach: null });
      // The next Message starts a new app-server, which serves no TUI.
      yield* verbs.ben.send({ to: { ref: thread.id }, body: "After the crash." });
      yield* drain();
      expect(fake.processes).toHaveLength(2);
      expect(fake.latest.prompts).toHaveLength(1);
      expect(fake.latest.tui).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves the app-server running, and the next Message runs Headless on it", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs, thread, process, wrapper, drain } = yield* attachedThread;
      expect(yield* wrapper.exited(0)).toMatchObject({ result: { outcome: "shared" } });
      yield* drain();
      const detail = yield* regent.show(thread.id);
      expect(detail.attach).toBeNull();
      expect(detail.mode).toBe("headless");
      expect(detail.lease).toMatchObject({ holder: "headless", pid: process.pid });
      expect(process.tui).toEqual([true, false]);
      expect(process.stopRequested).toBe(false);

      yield* verbs.ben.send({ to: { ref: thread.id }, body: "After the TUI." });
      yield* drain();
      expect(process.prompts).toHaveLength(2);
      expect(fake.processes).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves a turn running in the app-server when the TUI closes mid-turn", () =>
    Effect.gen(function* () {
      const { regent, thread, process, wrapper, drain } = yield* attachedThread;
      yield* process.startTurnByBen;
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
