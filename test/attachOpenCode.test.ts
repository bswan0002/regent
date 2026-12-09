/**
 * Attach and detach for OpenCode (ADR-0022), driven over the daemon socket as the CLI and the
 * attached-run wrapper drive it, with a fake driver playing OpenCode's server and a fake layout.
 * As Codex's (`attachCodex.test.ts`), the TUI is a second client of the running headless
 * process: Attach never stops it, and detach leaves it running. What the two share beyond the
 * TUI's command line is tested once, for Codex.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { setupAttach, tuiCommand } from "./attachFixture.ts";

/** An OpenCode Thread whose TUI runs on its idle headless process. */
const attachedThread = Effect.gen(function* () {
  const setup = yield* setupAttach({ harness: "opencode" });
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

describe("Attach for OpenCode", () => {
  it.effect("opens OpenCode's TUI on the running server's session, which keeps the lease", () =>
    Effect.gen(function* () {
      const {
        fake,
        thread,
        process,
        tui,
        world: { regent },
      } = yield* attachedThread;
      expect(tui).toMatchObject({
        command: tuiCommand("opencode"),
        args: [
          "--server",
          `unix:///fake/app-server-${process.pid}.sock`,
          "--session",
          process.sessionRef,
          process.spec.cwd,
        ],
      });
      expect(process.stopRequested).toBe(false);
      expect(process.tui).toEqual([true]);
      expect(fake.processes).toHaveLength(1);
      const detail = yield* regent.show(thread.id);
      expect(detail.mode).toBe("attached");
      expect(detail.lease).toMatchObject({ holder: "headless", pid: process.pid });
      expect(detail.attach).toMatchObject({ status: "running", shared: true });
    }).pipe(Effect.scoped),
  );

  it.effect("starts the server for a Thread with no process yet", () =>
    Effect.gen(function* () {
      const {
        fake,
        wrapperFor,
        world: { layout, verbs, drain },
      } = yield* setupAttach({ harness: "opencode" });
      const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
      yield* verbs.human.attach({ thread: { ref: thread.id } });
      yield* drain();
      expect(fake.processes).toHaveLength(1);
      const tui = yield* wrapperFor(layout.opens[0]!.request).ready();
      expect(tui.args.slice(0, 4)).toEqual([
        "--server",
        `unix:///fake/app-server-${fake.latest.pid}.sock`,
        "--session",
        fake.latest.sessionRef,
      ]);
    }).pipe(Effect.scoped),
  );
});

describe("Detach for OpenCode", () => {
  it.effect("leaves the server running, and the next Message runs headless on it", () =>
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
      expect(detail).toMatchObject({ mode: "headless", attach: null });
      expect(process.tui).toEqual([true, false]);
      expect(process.stopRequested).toBe(false);

      yield* verbs.human.send({ to: { ref: thread.id }, body: "After the TUI." });
      yield* drain();
      expect(process.prompts).toHaveLength(2);
      expect(fake.processes).toHaveLength(1);
    }).pipe(Effect.scoped),
  );
});
