/**
 * The loop bound on a paused account's resume (#426): a Thread whose turn fails at the usage
 * limit right after a known reset, three times in a row with no completed turn between, stops as
 * the crash-loop cap stops one. pi Threads on the fake driver play the harness.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { single } from "./delegateFixture.ts";
import { setupAttach } from "./attachFixture.ts";

type Running = Effect.Success<ReturnType<typeof setupAttach>>;

const TWO_HOURS = 2 * 60 * 60_000;

const promptsOf = (daemon: Running, threadId: string) =>
  daemon.fake.processes
    .filter((process) => process.spec.threadId === threadId)
    .flatMap((process) => process.prompts);

const latestOf = (daemon: Running, threadId: string) =>
  daemon.fake.processes.findLast((process) => process.spec.threadId === threadId)!;

/** The Thread's latest process runs a turn that fails at the limit; `known`: with a reset. */
const failsAtLimit = (daemon: Running, threadId: string, known = true) =>
  Effect.gen(function* () {
    const process = latestOf(daemon, threadId);
    yield* process.startTurn;
    yield* process.endTurn("failed", "You've hit your limit.", {
      class: "usage-limit",
      ...(known ? { resetsAt: (yield* Clock.currentTimeMillis) + TWO_HOURS } : {}),
    });
    yield* process.handled;
    yield* daemon.world.drain();
  });

/** The pause lifts at its reset, and the Thread the limit cut off is continued. */
const resumes = (daemon: Running, threadId: string) =>
  Effect.gen(function* () {
    const before = promptsOf(daemon, threadId).length;
    yield* daemon.world.drain({ advance: true });
    const prompts = promptsOf(daemon, threadId);
    expect(prompts).toHaveLength(before + 1);
    expect(prompts.at(-1)).toContain("usage limit");
  });

const loopItems = (daemon: Running) =>
  daemon.world.regent
    .attention()
    .pipe(Effect.map((items) => items.filter((item) => item.kind === "usage-limit-loop")));

/** A child of an idle parent, at work on the parent's Request. */
const delegated = (daemon: Running) =>
  Effect.gen(function* () {
    const parent = yield* daemon.idleThread;
    const child = single(
      (yield* daemon.world.verbs.of(parent.process).delegate({
        where: { project: "alpha" },
        task: "Review it.",
        role: "general",
      })).delegated,
    ).thread;
    yield* daemon.world.drain();
    yield* daemon.fake.started(child.id);
    return { parent, child };
  });

describe("a Thread that keeps hitting the usage limit", () => {
  it.effect(
    "stops after three failures in a row right after known resets, fails its Request, and the user's Message restarts it",
    () =>
      Effect.gen(function* () {
        const daemon = yield* setupAttach();
        const { parent, child } = yield* delegated(daemon);
        yield* failsAtLimit(daemon, child.id);
        for (let i = 0; i < 2; i++) {
          yield* resumes(daemon, child.id);
          yield* failsAtLimit(daemon, child.id);
        }
        expect(yield* loopItems(daemon)).toEqual([]);
        const parentPrompts = promptsOf(daemon, parent.thread.id).length;

        yield* resumes(daemon, child.id);
        yield* failsAtLimit(daemon, child.id);

        const items = yield* loopItems(daemon);
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({
          threadId: child.id,
          summary: expect.stringContaining("usage limit"),
        });
        expect(daemon.world.notifier.items.map((item) => item.kind)).toContain("usage-limit-loop");

        // The reset continues nothing. The parent, on the same account, hears then that its
        // Request failed, and why; and another Thread's Message waits for the user.
        const prompts = promptsOf(daemon, child.id).length;
        yield* daemon.world.drain({ advance: true });
        expect(promptsOf(daemon, child.id)).toHaveLength(prompts);
        expect(promptsOf(daemon, parent.thread.id)).toHaveLength(parentPrompts + 1);
        expect(promptsOf(daemon, parent.thread.id).at(-1)).toContain(
          "usage limit right after each of 3 resets in a row, so Regent stopped continuing it before it replied",
        );
        const sent = yield* daemon.world.verbs
          .of(latestOf(daemon, parent.thread.id))
          .send({ to: { ref: child.id }, body: "Still there?" });
        expect(sent.sent.outcome).toBe("queued");
        yield* daemon.world.drain();
        expect(promptsOf(daemon, child.id)).toHaveLength(prompts);

        yield* daemon.world.verbs.human.send({ to: { ref: child.id }, body: "Try again." });
        yield* daemon.world.drain();
        expect(promptsOf(daemon, child.id).slice(prompts).join("\n")).toContain("Try again.");
        expect(yield* loopItems(daemon)).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it.effect("starts counting again after a completed turn", () =>
    Effect.gen(function* () {
      const daemon = yield* setupAttach();
      const { parent, child } = yield* delegated(daemon);
      yield* failsAtLimit(daemon, child.id);
      for (let i = 0; i < 2; i++) {
        yield* resumes(daemon, child.id);
        yield* failsAtLimit(daemon, child.id);
      }
      yield* resumes(daemon, child.id);
      const working = latestOf(daemon, child.id);
      yield* working.startTurn;
      yield* working.endTurn("completed", "Done a bit.");
      yield* working.handled;
      yield* daemon.world.drain();

      yield* daemon.world.verbs
        .of(latestOf(daemon, parent.thread.id))
        .send({ to: { ref: child.id }, body: "More." });
      yield* daemon.world.drain();
      yield* failsAtLimit(daemon, child.id);
      for (let i = 0; i < 2; i++) {
        yield* resumes(daemon, child.id);
        yield* failsAtLimit(daemon, child.id);
      }

      expect(yield* loopItems(daemon)).toEqual([]);
      yield* resumes(daemon, child.id);
    }).pipe(Effect.scoped),
  );

  it.effect("counts only failed resumes, so not with resume_after_usage_limit off", () =>
    Effect.gen(function* () {
      const daemon = yield* setupAttach({ config: "resume_after_usage_limit = false\n" });
      const { parent, child } = yield* delegated(daemon);
      yield* failsAtLimit(daemon, child.id);
      for (let i = 0; i < 4; i++) {
        const prompts = promptsOf(daemon, child.id).length;
        yield* daemon.world.drain({ advance: true });
        expect(promptsOf(daemon, child.id)).toHaveLength(prompts);
        // The reset continued nothing, so the parent, woken by the user, asks again.
        yield* daemon.world.verbs.human.send({ to: { ref: parent.thread.id }, body: "Nudge it." });
        yield* daemon.world.drain();
        yield* daemon.world.verbs
          .of(latestOf(daemon, parent.thread.id))
          .send({ to: { ref: child.id }, body: `Go on, ${i}.` });
        yield* daemon.world.drain();
        expect(promptsOf(daemon, child.id).at(-1)).toContain(`Go on, ${i}.`);
        yield* failsAtLimit(daemon, child.id);
      }

      expect(yield* loopItems(daemon)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("does not count a failure that follows a fallback pause (#425)", () =>
    Effect.gen(function* () {
      const daemon = yield* setupAttach();
      const { child } = yield* delegated(daemon);
      yield* failsAtLimit(daemon, child.id, false);
      for (let i = 0; i < 4; i++) {
        // The fallback pause lifts, and its resume fails again with no reset time.
        yield* resumes(daemon, child.id);
        yield* failsAtLimit(daemon, child.id, false);
      }

      expect(yield* loopItems(daemon)).toEqual([]);
      expect((yield* daemon.world.regent.show(child.id)).paused).toMatchObject({
        basis: "fallback",
      });
    }).pipe(Effect.scoped),
  );
});
