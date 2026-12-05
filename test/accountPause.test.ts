/**
 * A paused account (#421): a headless turn that fails at its account's usage limit, with a reset
 * time, holds the inbox of every Thread on the account until the reset, and the reset continues
 * the Thread the limit cut off. pi Threads on the fake driver play the harness; their account is
 * pi's agent directory and the provider of their model.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import * as Exit from "effect/Exit";
import { type AttachSetupOptions, setupAttach } from "./attachFixture.ts";
import type { FakeProcess } from "./fakeDriver.ts";
import { tempStateDir } from "./harness.ts";

type Running = Effect.Success<ReturnType<typeof setupAttach>>;

const TWO_HOURS = 2 * 60 * 60_000;

/** Roles that put a Thread on another account: another model provider, another agent directory. */
const ROLES = [
  `[roles.anthropic]`,
  `model = "anthropic/claude-opus-5-5"`,
  `[roles.elsewhere.launch]`,
  `env = { PI_CODING_AGENT_DIR = "~/.pi/other-agent" }`,
  ``,
].join("\n");

const setup = (options: AttachSetupOptions = {}) => setupAttach({ projectToml: ROLES, ...options });

const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));

/** Every prompt the Thread's processes got, oldest first. */
const promptsOf = (daemon: Running, threadId: string) =>
  daemon.fake.processes
    .filter((process) => process.spec.threadId === threadId)
    .flatMap((process) => process.prompts);

const latestOf = (daemon: Running, threadId: string) =>
  daemon.fake.processes.findLast((process) => process.spec.threadId === threadId)!;

/**
 * The user gives the idle Thread a job, and its turn fails at the usage limit, which resets two hours
 * from now. Returns the reset time.
 */
const hitsLimit = (daemon: Running, threadId: string, process: FakeProcess) =>
  Effect.gen(function* () {
    yield* daemon.world.verbs.human.send({ to: { ref: threadId }, body: "Big job." });
    yield* daemon.world.drain();
    const resetsAt = (yield* Clock.currentTimeMillis) + TWO_HOURS;
    yield* process.startTurn;
    yield* process.endTurn("failed", "You've hit your limit.", {
      class: "usage-limit",
      resetsAt,
      label: "rate_limit",
    });
    yield* process.handled;
    yield* daemon.world.drain();
    return resetsAt;
  });

describe("a paused account", () => {
  it.effect(
    "holds its Threads' inboxes until the reset, then continues the cut-off Thread and delivers what waited",
    () =>
      Effect.gen(function* () {
        const daemon = yield* setup();
        const a = yield* daemon.idleThread;
        const b = yield* daemon.idleThread;
        const resetsAt = yield* hitsLimit(daemon, a.thread.id, a.process);
        expect(promptsOf(daemon, a.thread.id)).toHaveLength(2);

        const sent = yield* daemon.world.verbs
          .of(a.process)
          .send({ to: { ref: b.thread.id }, body: "From a." });
        expect(sent.sent).toMatchObject({
          outcome: "queued",
          fallback: expect.stringContaining("usage limit"),
        });
        yield* daemon.world.drain();
        expect(promptsOf(daemon, b.thread.id)).toHaveLength(1);
        expect((yield* daemon.world.regent.show(b.thread.id)).paused).toEqual({
          account: expect.stringMatching(/^pi:.+:openai-codex$/),
          until: iso(resetsAt),
        });
        const items = yield* daemon.world.regent.attention();
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({
          kind: "usage-limit",
          threadId: a.thread.id,
          summary: expect.stringContaining(iso(resetsAt)),
        });
        expect(items[0]!.summary).toContain(`alpha/${a.thread.name}`);
        expect(items[0]!.summary).toContain(`alpha/${b.thread.name}`);
        expect(daemon.world.notifier.items.map((item) => item.kind)).toContain("usage-limit");

        yield* daemon.world.drain({ advance: true });

        expect(yield* Clock.currentTimeMillis).toBeGreaterThanOrEqual(resetsAt);
        const continued = promptsOf(daemon, a.thread.id);
        expect(continued).toHaveLength(3);
        expect(continued[2]).toContain("usage limit");
        expect(continued[2]).toContain("Continue where you left off.");
        expect(promptsOf(daemon, b.thread.id).at(-1)).toContain("From a.");
        expect((yield* daemon.world.regent.show(b.thread.id)).paused).toBeUndefined();
        expect(yield* daemon.world.regent.attention()).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it.effect("leaves what waited for the end of a turn that runs when the pause lifts", () =>
    Effect.gen(function* () {
      const daemon = yield* setup();
      const a = yield* daemon.idleThread;
      const b = yield* daemon.idleThread;
      yield* hitsLimit(daemon, a.thread.id, a.process);
      yield* daemon.world.verbs.of(a.process).send({ to: { ref: b.thread.id }, body: "From a." });
      // b's harness starts a turn of its own, which runs through the reset.
      yield* b.process.startTurn;
      yield* b.process.handled;

      yield* daemon.world.drain({ advance: true });
      expect((yield* daemon.world.regent.show(b.thread.id)).paused).toBeUndefined();
      expect(promptsOf(daemon, b.thread.id)).toHaveLength(1);

      yield* b.process.endTurn("completed");
      yield* b.process.handled;
      yield* daemon.world.drain();
      expect(promptsOf(daemon, b.thread.id).at(-1)).toContain("From a.");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "leaves what waited behind the user's prompt still on its way when the pause lifts",
    () =>
      Effect.gen(function* () {
        const daemon = yield* setup();
        const a = yield* daemon.idleThread;
        const b = yield* daemon.idleThread;
        yield* hitsLimit(daemon, a.thread.id, a.process);
        yield* daemon.world.verbs.of(a.process).send({ to: { ref: b.thread.id }, body: "From a." });
        // The user's Message gets past the pause; b has it, and starts no turn before the reset.
        yield* daemon.world.verbs.human.send({ to: { ref: b.thread.id }, body: "From the user." });
        yield* daemon.world.drain();
        expect(promptsOf(daemon, b.thread.id)).toEqual(["First task.", "From the user."]);

        yield* daemon.world.drain({ advance: true });
        expect((yield* daemon.world.regent.show(b.thread.id)).paused).toBeUndefined();
        expect(promptsOf(daemon, b.thread.id)).toHaveLength(2);

        yield* b.process.startTurn;
        yield* b.process.endTurn("completed");
        yield* b.process.handled;
        yield* daemon.world.drain();
        expect(promptsOf(daemon, b.thread.id).at(-1)).toContain("From a.");
      }).pipe(Effect.scoped),
  );

  it.effect("leaves Threads on another provider or agent directory alone", () =>
    Effect.gen(function* () {
      const daemon = yield* setup();
      const a = yield* daemon.idleThread;
      const { human } = daemon.world.verbs;
      const other = (yield* human.create({ where: { project: "alpha" }, role: "anthropic" }))
        .thread;
      const elsewhere = (yield* human.create({ where: { project: "alpha" }, role: "elsewhere" }))
        .thread;
      yield* hitsLimit(daemon, a.thread.id, a.process);

      for (const thread of [other, elsewhere]) {
        const sent = yield* human.send({ to: { ref: thread.id }, body: "Still on." });
        expect(sent.sent.outcome).toBe("woke");
        yield* daemon.world.drain();
        expect(promptsOf(daemon, thread.id)).toHaveLength(1);
        expect((yield* daemon.world.regent.show(thread.id)).paused).toBeUndefined();
      }
    }).pipe(Effect.scoped),
  );

  it.effect("resumes with neither the Wake budget nor the crash-loop cap", () =>
    Effect.gen(function* () {
      const daemon = yield* setup();
      const a = yield* daemon.idleThread;
      yield* hitsLimit(daemon, a.thread.id, a.process);
      const before = (yield* daemon.world.regent.show(a.thread.id)).wakeBudgetLeft;

      yield* daemon.world.drain({ advance: true });
      const resumed = latestOf(daemon, a.thread.id);
      yield* resumed.startTurn;
      yield* resumed.handled;
      const after = yield* daemon.world.regent.show(a.thread.id);
      expect(after.recentTurns[0]).toMatchObject({ origin: "continuation", status: "open" });
      expect(after.wakeBudgetLeft).toBe(before);

      // The cap allows 3 continuations after lost processes within 5 minutes: the resume took
      // none of them.
      for (let i = 0; i < 3; i++) {
        const dying = latestOf(daemon, a.thread.id);
        yield* dying.exit(1);
        yield* dying.released;
        yield* daemon.world.drain();
        const next = latestOf(daemon, a.thread.id);
        expect(next).not.toBe(dying);
        expect(next.prompts).toHaveLength(1);
        yield* next.startTurn;
        yield* next.handled;
      }
      expect(yield* daemon.world.regent.attention()).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("holds an attached Thread's inbox, and sends it no continuation", () =>
    Effect.gen(function* () {
      const daemon = yield* setup();
      const a = yield* daemon.idleThread;
      const b = yield* daemon.idleThread;
      // b's own turn hits the limit; then the user takes it into their TUI.
      yield* hitsLimit(daemon, b.thread.id, b.process);
      const { pi } = yield* daemon.attachRunning(b.thread.id);
      yield* daemon.world.drain();
      const sentBefore = pi.sent.length;

      const sent = yield* daemon.world.verbs
        .of(a.process)
        .send({ to: { ref: b.thread.id }, body: "From a." });
      expect(sent.sent.outcome).toBe("queued");
      yield* daemon.world.drain();
      expect(pi.sent).toHaveLength(sentBefore);

      yield* daemon.world.drain({ advance: true });

      expect(pi.sent.slice(sentBefore).map((delivery) => delivery.content)).toEqual([
        expect.stringContaining("From a."),
      ]);
      expect(pi.sent.some((delivery) => delivery.content.includes("usage limit"))).toBe(false);
      // a failed nothing, so it gets nothing.
      expect(promptsOf(daemon, a.thread.id)).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("still pauses, but continues nothing, with resume_after_usage_limit off", () =>
    Effect.gen(function* () {
      const daemon = yield* setup({ config: "resume_after_usage_limit = false\n" });
      const a = yield* daemon.idleThread;
      const b = yield* daemon.idleThread;
      yield* hitsLimit(daemon, a.thread.id, a.process);
      yield* daemon.world.verbs.of(a.process).send({ to: { ref: b.thread.id }, body: "From a." });
      yield* daemon.world.drain();
      expect(promptsOf(daemon, b.thread.id)).toHaveLength(1);
      expect((yield* daemon.world.regent.attention())[0]?.summary).toContain(
        "`resume_after_usage_limit` is off",
      );

      yield* daemon.world.drain({ advance: true });

      expect(promptsOf(daemon, a.thread.id)).toHaveLength(2);
      expect(promptsOf(daemon, b.thread.id).at(-1)).toContain("From a.");
      expect(yield* daemon.world.regent.attention()).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps one item for the account, naming the latest reset, however many hit it", () =>
    Effect.gen(function* () {
      const daemon = yield* setup();
      const a = yield* daemon.idleThread;
      const b = yield* daemon.idleThread;
      yield* daemon.world.verbs.human.send({ to: { ref: b.thread.id }, body: "Also big." });
      yield* daemon.world.drain();
      yield* b.process.startTurn;
      yield* b.process.handled;
      // b's turn was running when a's failed, so it carries on, and then fails too, with a
      // reset an hour later, which extends the pause.
      const first = yield* hitsLimit(daemon, a.thread.id, a.process);
      const later = first + 60 * 60_000;
      yield* b.process.endTurn("failed", "You've hit your limit.", {
        class: "usage-limit",
        resetsAt: later,
      });
      yield* b.process.handled;
      yield* daemon.world.drain();
      const items = yield* daemon.world.regent.attention();
      expect(items.map((item) => item.kind)).toEqual(["usage-limit"]);
      expect(items[0]!.summary).toContain(iso(later));
      expect((yield* daemon.world.regent.show(a.thread.id)).paused?.until).toBe(iso(later));

      yield* daemon.world.drain({ advance: true });

      expect(yield* Clock.currentTimeMillis).toBeGreaterThanOrEqual(later);
      expect(yield* daemon.world.regent.attention()).toEqual([]);
      for (const thread of [a.thread, b.thread]) {
        expect(promptsOf(daemon, thread.id).at(-1)).toContain("Continue where you left off.");
      }
    }).pipe(Effect.scoped),
  );

  it.effect("continues, once the pause lifts, a running turn whose process it lost meanwhile", () =>
    Effect.gen(function* () {
      const daemon = yield* setup();
      const a = yield* daemon.idleThread;
      const b = yield* daemon.idleThread;
      yield* daemon.world.verbs.human.send({ to: { ref: b.thread.id }, body: "Long job." });
      yield* daemon.world.drain();
      yield* b.process.startTurn;
      yield* b.process.handled;
      yield* hitsLimit(daemon, a.thread.id, a.process);

      yield* b.process.exit(1);
      yield* b.process.released;
      yield* daemon.world.drain();
      expect(promptsOf(daemon, b.thread.id)).toHaveLength(2);

      yield* daemon.world.drain({ advance: true });

      const prompts = promptsOf(daemon, b.thread.id);
      expect(prompts).toHaveLength(3);
      expect(prompts[2]).toContain("Continue where you left off.");
      expect(prompts[2]).not.toContain("usage limit");
    }).pipe(Effect.scoped),
  );

  it.effect("stays paused across a daemon restart, and resumes on time", () =>
    Effect.gen(function* () {
      const dirs = { root: yield* tempStateDir, stateDir: yield* tempStateDir };
      const scope = yield* Scope.fork(yield* Effect.scope, "sequential");
      const first = yield* setup({
        ...dirs,
      }).pipe(Scope.provide(scope));
      const a = yield* first.idleThread;
      const b = yield* first.idleThread;
      const resetsAt = yield* hitsLimit(first, a.thread.id, a.process);
      yield* Scope.close(scope, Exit.void);

      const next = yield* setup({
        ...dirs,
      });
      yield* next.world.drain();
      expect((yield* next.world.regent.show(b.thread.id)).paused?.until).toBe(iso(resetsAt));
      // A Thread on another account sends: a turn completing on this one would lift the pause.
      const { thread: c } = yield* next.world.verbs.human.create({
        where: { project: "alpha" },
        role: "anthropic",
      });
      yield* next.world.verbs.human.send({ to: { ref: c.id }, body: "First task." });
      const cProcess = yield* next.fake.started(c.id);
      yield* cProcess.startTurn;
      yield* cProcess.endTurn("completed", "Did it.");
      yield* cProcess.handled;
      const sent = yield* next.world.verbs
        .of(cProcess)
        .send({ to: { ref: b.thread.id }, body: "After." });
      expect(sent.sent.outcome).toBe("queued");
      yield* next.world.drain();
      expect(promptsOf(next, b.thread.id)).toEqual([]);

      yield* next.world.drain({ advance: true });

      expect(promptsOf(next, a.thread.id).at(-1)).toContain("Continue where you left off.");
      expect(promptsOf(next, b.thread.id).at(-1)).toContain("After.");
      expect(yield* next.world.regent.attention()).toEqual([]);
    }).pipe(Effect.scoped),
  );
});
