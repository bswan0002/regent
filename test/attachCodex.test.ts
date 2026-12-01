/**
 * Attach and Detach for Codex (#60, ADR-0012), driven over the Daemon socket as the CLI and the
 * attached-run wrapper drive it, with a fake Driver playing Codex's app-server and a fake
 * Layout. The TUI is a second client of the running Headless process: Attach never stops it,
 * and Detach leaves it running.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { setupAttach } from "./attachFixture.ts";
import { eventually, settle, waitFor } from "./probe.ts";

/** A Codex Thread whose TUI runs on its idle Headless process. */
const attachedThread = Effect.gen(function* () {
  const setup = yield* setupAttach({ harness: "codex" });
  const { layout, regent, idleThread, wrapperFor } = setup;
  const { thread, process } = yield* idleThread;
  yield* regent.attach(thread.id);
  yield* waitFor(() => layout.opens.length === 1);
  const wrapper = wrapperFor(layout.opens[0]!.request);
  const tui = yield* wrapper.ready();
  yield* wrapper.started;
  yield* eventually(regent.show(thread.id), (detail) => detail.attach?.status === "running");
  return { ...setup, thread, process, wrapper, tui };
});

describe("Attach for Codex", () => {
  it.effect("opens the TUI on the running app-server, which keeps the Lease", () =>
    Effect.gen(function* () {
      const { fake, regent, thread, process, tui } = yield* attachedThread;
      expect(tui).toMatchObject({
        command: "codex",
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
      const { fake, layout, regent, wrapperFor } = yield* setupAttach({ harness: "codex" });
      const thread = yield* regent.create();
      expect(yield* regent.attach(thread.id)).toMatchObject({
        outcome: "attaching",
        midTurn: false,
      });
      yield* waitFor(() => layout.opens.length === 1);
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
      yield* regent.send(thread.id, "First task.");
      yield* waitFor(() => process.prompts.length === 1);
      expect(fake.processes).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("delivers Messages through the shared process, and its turns show in the TUI", () =>
    Effect.gen(function* () {
      const { fake, regent, thread, process } = yield* attachedThread;
      yield* regent.send(thread.id, "Second task.");
      yield* waitFor(() => process.prompts.length === 2);
      yield* process.startTurn;
      yield* process.endTurn("completed", "Done again.");
      yield* process.handled;
      const detail = yield* eventually(
        regent.show(thread.id),
        (detail) => detail.recentTurns.length === 2 && detail.recentTurns[0]!.status !== "open",
      );
      expect(detail.recentTurns[0]).toMatchObject({ status: "completed", origin: "regent" });
      expect(fake.processes).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("records Ben's typed turn as his, with a full Wake budget", () =>
    Effect.gen(function* () {
      const { regent, thread, process } = yield* attachedThread;
      yield* process.startTurnByBen;
      yield* process.endTurn("completed", "As you asked.");
      yield* process.handled;
      const detail = yield* eventually(
        regent.show(thread.id),
        (detail) => detail.recentTurns.length === 2 && detail.recentTurns[0]!.status !== "open",
      );
      expect(detail.recentTurns[0]).toMatchObject({ origin: "ben", status: "completed" });
      expect(detail.wakeBudgetLeft).toBe(detail.wakeBudget);
    }).pipe(Effect.scoped),
  );

  it.effect("records Ben's Esc as an interrupted turn that holds the Inbox", () =>
    Effect.gen(function* () {
      const { regent, thread, process } = yield* attachedThread;
      yield* process.startTurnByBen;
      yield* process.handled;
      yield* regent.send(thread.id, "Wait for Ben.");
      yield* process.endTurnByBen;
      yield* process.handled;
      const detail = yield* eventually(
        regent.show(thread.id),
        (detail) => detail.recentTurns[0]?.status !== "open",
      );
      expect(detail.recentTurns[0]).toMatchObject({ origin: "ben", status: "interrupted" });
      yield* settle;
      expect(process.prompts).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("never stops the shared process for idleness while the TUI is on it", () =>
    Effect.gen(function* () {
      const { regent, thread, process, wrapper } = yield* attachedThread;
      yield* TestClock.adjust("10 minutes");
      yield* settle;
      expect(process.stopRequested).toBe(false);

      // Detached, it times out as any idle Headless process.
      yield* wrapper.exited(0);
      yield* waitFor(() => process.tui.length === 2);
      // The timer may be scheduled after the clock first moves: step on each poll, without overshooting.
      yield* TestClock.adjust("10 minutes");
      yield* waitFor(() => process.exited, { advance: "10 seconds" });
      yield* eventually(regent.show(thread.id), (detail) => detail.lease === null);
    }).pipe(Effect.scoped),
  );

  it.effect("focuses the TUI of an already Attached Thread", () =>
    Effect.gen(function* () {
      const { layout, regent, thread } = yield* attachedThread;
      expect(yield* regent.attach(thread.id)).toMatchObject({ outcome: "focused" });
      yield* waitFor(() => layout.focuses.length === 1);
      expect(layout.focuses).toEqual(["block:test"]);
      expect(layout.opens).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("gives up an Attach whose TUI never starts, and leaves the process running", () =>
    Effect.gen(function* () {
      const { layout, regent, idleThread } = yield* setupAttach({ harness: "codex" });
      const { thread, process } = yield* idleThread;
      yield* regent.attach(thread.id);
      yield* waitFor(() => layout.opens.length === 1);
      yield* TestClock.adjust("61 seconds");
      // The watch loop's next poll may be set after that adjust: move the clock until it runs.
      yield* waitFor(() => process.tui.length === 2, { advance: "2 seconds" });
      expect((yield* regent.show(thread.id)).attach).toBeNull();
      expect(process.tui).toEqual([true, false]);
      expect(process.stopRequested).toBe(false);
    }).pipe(Effect.scoped),
  );
});

describe("Detach for Codex", () => {
  it.effect("ends the Attach when the app-server the TUI shared exits", () =>
    Effect.gen(function* () {
      const { fake, regent, thread, process } = yield* attachedThread;
      yield* process.exit(1);
      const detail = yield* eventually(regent.show(thread.id), (detail) => detail.attach === null);
      expect(detail).toMatchObject({ mode: "headless", lease: null });
      // The next Message starts a new app-server, which serves no TUI.
      yield* regent.send(thread.id, "After the crash.");
      yield* waitFor(() => fake.processes.length === 2 && fake.latest.prompts.length === 1);
      expect(fake.latest.tui).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves the app-server running, and the next Message runs Headless on it", () =>
    Effect.gen(function* () {
      const { fake, regent, thread, process, wrapper } = yield* attachedThread;
      expect(yield* wrapper.exited(0)).toMatchObject({ result: { outcome: "shared" } });
      const detail = yield* eventually(regent.show(thread.id), (detail) => detail.attach === null);
      expect(detail.mode).toBe("headless");
      expect(detail.lease).toMatchObject({ holder: "headless", pid: process.pid });
      yield* waitFor(() => process.tui.length === 2);
      expect(process.tui).toEqual([true, false]);
      expect(process.stopRequested).toBe(false);

      yield* regent.send(thread.id, "After the TUI.");
      yield* waitFor(() => process.prompts.length === 2);
      expect(fake.processes).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves a turn running in the app-server when the TUI closes mid-turn", () =>
    Effect.gen(function* () {
      const { regent, thread, process, wrapper } = yield* attachedThread;
      yield* process.startTurnByBen;
      yield* process.handled;
      yield* wrapper.exited(0);
      yield* eventually(regent.show(thread.id), (detail) => detail.attach === null);
      yield* settle;
      const detail = yield* regent.show(thread.id);
      expect(detail.turnState).toBe("working");
      expect(process.prompts).toHaveLength(1);
      yield* process.endTurn("completed", "Finished on its own.");
      yield* eventually(regent.show(thread.id), (detail) => detail.turnState === "idle");
    }).pipe(Effect.scoped),
  );
});
