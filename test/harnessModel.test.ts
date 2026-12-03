/**
 * A Thread that nothing names a model for (#245): its first launch omits the model, so the
 * Harness runs its own default; regent records the model the Harness reports, and every later
 * launch, Child, and Attach uses it. Driven over the Daemon socket with fake Drivers.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type { PayloadOf } from "../src/engine/Operation.ts";
import type { ThreadCreate } from "../src/threads/operations.ts";
import { setupAttach } from "./attachFixture.ts";
import { claudeSession } from "./claudeSession.ts";
import { tempStateDir } from "./harness.ts";
import { makeWorld } from "./world.ts";

const setup = Effect.gen(function* () {
  const world = yield* makeWorld({
    projects: { alpha: `[defaults]\nharness = "pi"\n` },
    drivers: ({ pi }) => ({ pi: pi.driver }),
  });
  const fake = world.pi;
  const create = (payload: PayloadOf<typeof ThreadCreate> = {}) =>
    world.dispatch("thread.create", { project: "alpha", ...payload });
  /** Wakes the Thread and waits for its newest process to take the prompt. */
  const wake = (threadId: string) =>
    Effect.gen(function* () {
      const before = fake.processes.length;
      yield* world.verbs.ben.send({ to: { ref: threadId }, body: "Go." });
      yield* world.drain();
      expect(fake.processes.length).toBeGreaterThan(before);
      const process = fake.processes.findLast((p) => p.spec.threadId === threadId)!;
      expect(process.prompts.length).toBeGreaterThan(0);
      return process;
    });
  return { world, fake, create, wake, show: world.regent.show };
});

describe("a Thread with no model named", () => {
  it.effect("is created, runs on the Harness default, and records the model it ran", () =>
    Effect.gen(function* () {
      const { create, wake, show } = yield* setup;
      const thread = yield* create();
      expect(thread.model).toBeNull();
      expect((yield* show(thread.id)).model).toBeNull();

      const first = yield* wake(thread.id);
      expect(first.spec.model).toBeUndefined();
      yield* first.reportModel("anthropic/default-model");
      yield* first.handled;
      expect((yield* show(thread.id)).model).toBe("anthropic/default-model");

      // A later report, such as a resumed session's, never replaces the recorded model.
      yield* first.reportModel("anthropic/changed-default");
      yield* first.handled;
      expect((yield* show(thread.id)).model).toBe("anthropic/default-model");

      // Ben's default changes; the next launch still passes the recorded model.
      yield* first.startTurn;
      yield* first.endTurn("completed", "Done.");
      yield* first.handled;
      yield* first.exit(0);
      const second = yield* wake(thread.id);
      expect(second.spec.model).toBe("anthropic/default-model");
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a named model over the one the Harness reports", () =>
    Effect.gen(function* () {
      const { create, wake, show } = yield* setup;
      const thread = yield* create({ model: "named-model" });
      const process = yield* wake(thread.id);
      expect(process.spec.model).toBe("named-model");
      yield* process.reportModel("anthropic/default-model");
      yield* process.handled;
      expect((yield* show(thread.id)).model).toBe("named-model");
    }).pipe(Effect.scoped),
  );

  it.effect("gives a same-Harness Child its Creator's recorded model, else none", () =>
    Effect.gen(function* () {
      const { create, wake } = yield* setup;
      const parent = yield* create({ name: "parent" });
      const process = yield* wake(parent.id);
      const from = {
        threadId: parent.id,
        token: process.spec.env["REGENT_TOKEN"]!,
        session: process.sessionRef,
      };

      const early = yield* create({ from });
      expect(early.model).toBeNull();

      yield* process.reportModel("anthropic/default-model");
      yield* process.handled;
      const later = yield* create({ from });
      expect(later.model).toBe("anthropic/default-model");
    }).pipe(Effect.scoped),
  );
});

describe("Attach of a Thread with no model named", () => {
  it.effect("omits the model before the first report, and passes the recorded one after", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs, attachRunning, idleThread, layout, wrapperFor, drain } =
        yield* setupAttach({
          noModel: true,
        });
      const born = (yield* verbs.ben.create({ where: { project: "alpha" }, name: "born" })).thread;
      const { tui } = yield* attachRunning(born.id);
      expect(tui.args).not.toContain("--model");
      // Born in the TUI, it records the model pi's Adapter names at its handshake.
      yield* drain();
      expect((yield* regent.show(born.id)).model).toBe("fake/tui-default");

      const { thread, process } = yield* idleThread;
      yield* process.reportModel("anthropic/default-model");
      yield* process.handled;
      yield* verbs.ben.attach({ thread: { ref: thread.id } });
      // The Attach's open effect runs until its wrapper reports the TUI running: no drain here.
      yield* process.released;
      expect(process.stopRequested).toBe(true);
      yield* process.exit(0);
      yield* layout.opened(2);
      expect(layout.opens).toHaveLength(2);
      const ready = yield* wrapperFor(layout.opens[1]!.request).ready();
      expect(ready.args).toEqual(expect.arrayContaining(["--model", "anthropic/default-model"]));
      // The wrapper's ready commits the Attach; its open effect runs until the TUI starts.
      expect((yield* regent.show(thread.id)).mode).toBe("attached");
      expect(fake.processes.filter((p) => p.spec.threadId === thread.id)).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("records the model a Claude TUI it was born in names at SessionStart", () =>
    Effect.gen(function* () {
      const { regent, verbs, layout, wrapperFor } = yield* setupAttach({
        harness: "claude",
        noModel: true,
      });
      const thread = (yield* verbs.ben.create({ where: { project: "alpha" } })).thread;
      yield* verbs.ben.attach({ thread: { ref: thread.id } });
      yield* layout.opened(1);
      expect(layout.opens).toHaveLength(1);
      const wrapper = wrapperFor(layout.opens[0]!.request);
      const tui = yield* wrapper.ready();
      expect(tui.args).not.toContain("--model");
      yield* wrapper.started;
      const sessionId = (yield* regent.show(thread.id)).session.current as string;
      const session = claudeSession({
        env: { ...wrapper.env, CLAUDE_CODE_SESSION_ID: sessionId },
        sessionId,
        dir: yield* tempStateDir,
      });
      yield* session.fire("SessionStart", { source: "startup", model: "claude-opus-5-5" });
      expect((yield* regent.show(thread.id)).model).toBe("claude-opus-5-5");
    }).pipe(Effect.scoped),
  );
});
