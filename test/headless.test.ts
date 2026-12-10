/**
 * Headless pi Threads and Messages that wake (ticket #4), driven over the daemon socket as the
 * CLI drives it, with a fake pi driver standing in for `pi --mode rpc`.
 */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Tests read real paths and write log files.
import * as NodeFS from "node:fs";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import {
  CommandRejected,
  DaemonEngine,
  type EngineHandle,
  type ModuleFactory,
  projector,
} from "../src/engine/Module.ts";
import { SETTLE_LIMIT, SHUTDOWN_INTERRUPT_GRACE, STOP_GRACE } from "../src/daemon/stopGrace.ts";
import { MessageFailed } from "../src/headless/decisions.ts";
import type { FakeDriverOptions } from "./fakeDriver.ts";
import { afterCommit, rejected, tempStateDir } from "./harness.ts";
import { waitOutsideDaemon } from "./realWait.ts";
import { makeWorld } from "./world.ts";
import type { PeekEvent } from "../src/headless/operations.ts";

const MODEL = "openai-codex/gpt-6.2-sol";

const PROJECT = `[defaults]\nharness = "pi"\nmodel = "${MODEL}"\n`;

const boot = (
  options: {
    /** Reuse a root and state directory, to boot again after a restart. */
    readonly root?: string;
    readonly stateDir?: string;
    readonly driver?: FakeDriverOptions;
    readonly probes?: ReadonlyArray<ModuleFactory>;
    /** Wraps the engine the headless module reports to, to act at a report's commit. */
    readonly wrapEngine?: (engine: EngineHandle) => EngineHandle;
  } = {},
) =>
  Effect.gen(function* () {
    const { wrapEngine } = options;
    const world = yield* makeWorld({
      ...(options.root === undefined ? {} : { root: options.root }),
      ...(options.stateDir === undefined ? {} : { stateDir: options.stateDir }),
      projects: { alpha: PROJECT },
      pi: options.driver ?? {},
      drivers: ({ pi }) => ({ pi: pi.driver }),
      ...(wrapEngine === undefined
        ? {}
        : {
            instrument: (modules) => ({
              ...modules,
              headless: modules.headless.pipe(Effect.updateService(DaemonEngine, wrapEngine)),
            }),
          }),
      probes: options.probes ?? [],
    });
    const alpha = world.dir("alpha");
    /** Queries, and the daemon commands no verb runs. Verbs run through `verbs` (#249). */
    const regent = {
      archive: world.regent.archive,
      show: world.regent.show,
      peek: world.regent.peek,
    };
    return {
      fixture: { root: world.root, configDir: world.configDir, alpha },
      fake: world.pi,
      regent,
      verbs: world.verbs,
      drain: world.drain,
      client: world.client,
      untilStop: world.untilStop,
    };
  });

const setup = (
  driver: FakeDriverOptions = {},
  probes: ReadonlyArray<ModuleFactory> = [],
  wrapEngine?: (engine: EngineHandle) => EngineHandle,
) => boot({ driver, probes, ...(wrapEngine === undefined ? {} : { wrapEngine }) });

/** A Thread whose process is in the turn the user's first Message, "Start.", started. */
const inTurn = Effect.gen(function* () {
  const fixture = yield* setup();
  const thread = (yield* fixture.verbs.human.create({ where: { project: "alpha" } })).thread;
  yield* fixture.verbs.human.send({ to: { ref: thread.id }, body: "Start." });
  yield* fixture.drain();
  const process = fixture.fake.latest;
  yield* process.startTurn;
  yield* process.handled;
  return { ...fixture, thread, process };
});

/** A Thread whose process is idle after that turn. */
const afterTurn = Effect.gen(function* () {
  const fixture = yield* inTurn;
  yield* fixture.process.endTurn("completed");
  yield* fixture.process.handled;
  yield* fixture.drain();
  return fixture;
});

describe("a headless pi Thread", () => {
  it.effect("is created with a first Message and runs its first turn headless", () =>
    Effect.gen(function* () {
      const { fixture, fake, regent, verbs, drain } = yield* setup();
      const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;

      const sent = (yield* verbs.human.send({ to: { ref: thread.id }, body: "Say hello." })).sent;
      expect(sent).toMatchObject({ outcome: "woke" });

      yield* drain();
      expect(fake.processes).toHaveLength(1);
      const process = fake.latest;
      expect(process.prompts).toEqual(["Say hello."]);
      expect(process.spec).toMatchObject({
        threadId: thread.id,
        cwd: NodeFS.realpathSync(fixture.alpha),
        model: MODEL,
        sessionRef: undefined,
      });
      expect(process.spec.env).toMatchObject({ REGENT_THREAD: thread.id, REGENT_HEADLESS: "1" });

      yield* process.startTurn;
      yield* process.handled;
      expect((yield* regent.show(thread.id)).turnState).toBe("working");
      yield* process.endTurn("completed", "Hello, the user.");
      yield* process.handled;
      yield* drain();
      const detail = yield* regent.show(thread.id);

      expect(detail).toMatchObject({
        turnState: "idle",
        inboxCount: 0,
        session: { current: process.sessionRef, superseded: [] },
        lease: { holder: "headless", pid: process.pid },
      });
      expect(detail.recentTurns).toMatchObject([
        { origin: "regent", status: "completed", finalText: "Hello, the user." },
      ]);
      expect(detail.recentMessages).toMatchObject([
        { sender: "human", body: "Say hello.", outcome: "woke", status: "delivered" },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("queues Messages to a busy Thread and delivers them together, in order", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs, drain } = yield* setup();
      const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
      yield* verbs.human.send({ to: { ref: thread.id }, body: "First task." });
      yield* drain();
      expect(fake.prompts).toHaveLength(1);
      yield* fake.latest.startTurn;
      yield* fake.latest.handled;

      const second = (yield* verbs.human.send({ to: { ref: thread.id }, body: "Second." })).sent;
      const third = (yield* verbs.human.send({ to: { ref: thread.id }, body: "Third." })).sent;

      expect(second).toMatchObject({ outcome: "queued" });
      expect(third).toMatchObject({ outcome: "queued" });
      yield* drain();
      expect(fake.prompts).toHaveLength(1);
      expect(yield* regent.show(thread.id)).toMatchObject({ inboxCount: 2, turnState: "working" });

      yield* fake.latest.endTurn();
      yield* fake.latest.handled;
      yield* drain();
      expect(fake.prompts).toHaveLength(2);
      expect(fake.processes).toHaveLength(1);
      expect(fake.prompts[1]).toMatch(
        /\[1\] From the human:\nSecond\.\n\n\[2\] From the human:\nThird\./,
      );

      yield* fake.latest.startTurn;
      yield* fake.latest.endTurn();
      yield* fake.latest.handled;
      yield* drain();
      const detail = yield* regent.show(thread.id);
      expect(detail).toMatchObject({ turnState: "idle", inboxCount: 0 });
      expect(detail.recentTurns).toHaveLength(2);
      expect(
        detail.recentMessages.map((message) => [message.body, message.outcome, message.status]),
      ).toEqual([
        ["Third.", "queued", "delivered"],
        ["Second.", "queued", "delivered"],
        ["First task.", "woke", "delivered"],
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("reuses the warm process for a Message sent before the idle timeout", () =>
    Effect.gen(function* () {
      const { fake, verbs, drain } = yield* setup();
      const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
      yield* verbs.human.send({ to: { ref: thread.id }, body: "One." });
      yield* drain();
      expect(fake.prompts).toHaveLength(1);
      yield* fake.latest.startTurn;
      yield* fake.latest.endTurn();
      yield* fake.latest.handled;

      yield* TestClock.adjust("100 seconds");
      expect(
        (yield* verbs.human.send({ to: { ref: thread.id }, body: "Two." })).sent,
      ).toMatchObject({
        outcome: "woke",
      });
      yield* drain();

      expect(fake.prompts).toHaveLength(2);
      expect(fake.processes).toHaveLength(1);
      expect(fake.latest.stopRequested).toBe(false);

      // The first turn's timer, due 20 s on, is stale: the stop counts from the second turn's end.
      yield* fake.latest.startTurn;
      yield* fake.latest.endTurn();
      yield* fake.latest.handled;
      const idleFrom = yield* Clock.currentTimeMillis;
      yield* drain({ advance: true });
      expect(yield* fake.latest.stopRequest).toBe(idleFrom + 120_000);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "exits after the idle timeout, releases the lease only on exit, and resumes the same session",
    () =>
      Effect.gen(function* () {
        const { fake, regent, verbs, drain } = yield* setup({ holdStops: true });
        const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
        yield* verbs.human.send({ to: { ref: thread.id }, body: "Work." });
        yield* drain();
        expect(fake.prompts).toHaveLength(1);
        const first = fake.latest;
        yield* first.startTurn;
        yield* first.endTurn();
        yield* first.handled;
        yield* drain();
        expect((yield* regent.show(thread.id)).turnState).toBe("idle");
        // The idle timer is armed as the turn end is handled, so it counts from here.
        const idleFrom = yield* Clock.currentTimeMillis;

        // The drain moves the clock to the timer, which waits for the held stop.
        yield* drain({ advance: true, held: 1 });
        // The timer counts from the turn's end, and asks at the timeout to the millisecond.
        expect(yield* first.stopRequest).toBe(idleFrom + 120_000);
        // Asked to stop, but not exited: the lease stays held.
        expect((yield* regent.show(thread.id)).lease).toMatchObject({ pid: first.pid });

        yield* first.exit(0);
        yield* first.released;
        expect((yield* regent.show(thread.id)).lease).toBeNull();

        expect(
          (yield* verbs.human.send({ to: { ref: thread.id }, body: "More work." })).sent,
        ).toMatchObject({ outcome: "woke" });
        yield* drain();
        expect(fake.processes).toHaveLength(2);
        expect(fake.latest.prompts).toHaveLength(1);
        expect(fake.latest.spec.sessionRef).toBe(first.sessionRef);
        const detail = yield* regent.show(thread.id);
        expect(detail.lease!.pid).toBe(fake.latest.pid);
        expect(detail.session).toEqual({ current: first.sessionRef, superseded: [] });
        // Stops are held in this test, so let the process go for the daemon's shutdown.
        yield* fake.latest.exit(0);
      }).pipe(Effect.scoped),
  );

  it.effect("arms the idle timer before it reports the turn end", () =>
    Effect.gen(function* () {
      // The whole idle timeout passes the moment the turn end commits: only a timer armed
      // before the report sees it.
      const { fake, verbs, drain } = yield* setup(
        {},
        [],
        afterCommit("turn.ended", TestClock.adjust("120 seconds")),
      );
      const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Work." });
      yield* drain();
      expect(fake.prompts).toHaveLength(1);
      yield* fake.latest.startTurn;
      yield* fake.latest.endTurn();
      yield* fake.latest.handled;
      // A timer armed after the report would not be due yet.
      yield* drain();
      expect(fake.latest.stopRequested).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "records a turn cut off when the process dies mid-turn, and continues it in a new process",
    () =>
      Effect.gen(function* () {
        const { fake, regent, verbs, drain } = yield* setup();
        const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
        yield* verbs.human.send({ to: { ref: thread.id }, body: "Long job." });
        yield* drain();
        expect(fake.prompts).toHaveLength(1);
        const first = fake.latest;
        yield* first.startTurn;
        yield* first.handled;
        expect((yield* regent.show(thread.id)).turnState).toBe("working");

        yield* first.exit(1);
        yield* first.released;
        yield* drain();

        expect(fake.processes).toHaveLength(2);
        expect(fake.latest.prompts).toHaveLength(1);
        expect(fake.latest.spec.sessionRef).toBe(first.sessionRef);
        expect(fake.latest.prompts[0]).toContain("exited unexpectedly");
        expect(fake.latest.prompts[0]).toContain("Continue where you left off.");
        const detail = yield* regent.show(thread.id);
        expect(detail.recentTurns[0]).toMatchObject({ status: "interrupted" });
      }).pipe(Effect.scoped),
  );

  it.effect(
    "puts a prompt back in the inbox when it settles as unread after the process dies",
    () =>
      Effect.gen(function* () {
        const { fake, regent, verbs, drain } = yield* setup();
        const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
        yield* verbs.human.send({ to: { ref: thread.id }, body: "Unread." });
        yield* drain();
        expect(fake.prompts).toHaveLength(1);
        expect((yield* regent.show(thread.id)).recentMessages[0]).toMatchObject({
          status: "delivering",
        });

        yield* fake.latest.exit(1);
        yield* fake.latest.released;
        yield* drain();

        const detail = yield* regent.show(thread.id);
        expect(detail).toMatchObject({ inboxCount: 1, lease: null });
        expect(detail.recentMessages[0]).toMatchObject({ body: "Unread.", status: "pending" });
        // Not redelivered by itself, now or later, so a pi that dies on every prompt cannot loop.
        yield* drain({ advance: true });
        expect(fake.processes).toHaveLength(1);

        yield* verbs.human.send({ to: { ref: thread.id }, body: "Hello again." });
        yield* drain();
        expect(fake.processes).toHaveLength(2);
        expect(fake.latest.prompts).toHaveLength(1);
        expect(fake.latest.prompts[0]).toMatch(/Unread\.[\s\S]*Hello again\./);
      }).pipe(Effect.scoped),
  );

  it.effect("delivers Messages queued behind a delivery that failed", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs, drain } = yield* setup();
      const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
      // Exactly the first delivery's five attempts fail.
      fake.failNextStarts(5);
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Doomed." });
      expect(
        (yield* verbs.human.send({ to: { ref: thread.id }, body: "Behind it." })).sent,
      ).toMatchObject({ outcome: "queued" });

      yield* drain({ advance: true });
      expect(fake.prompts).toEqual(["Behind it."]);
      const detail = yield* regent.show(thread.id);
      expect(detail.recentMessages[1]).toMatchObject({ body: "Doomed.", status: "failed" });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "leaves Messages queued behind a delivery that failed mid-turn for the turn's end",
    () =>
      Effect.gen(function* () {
        const { fake, verbs, drain, thread, process } = yield* inTurn;
        // Exactly the steer's five attempts fail.
        fake.failNextWrites(5, "before-send");
        yield* verbs.human.send({ to: { ref: thread.id }, body: "Doomed.", mode: "steer" });
        expect(
          (yield* verbs.human.send({ to: { ref: thread.id }, body: "Behind it." })).sent.outcome,
        ).toBe("queued");
        yield* drain({ advance: true });
        expect(process.steers).toEqual([]);
        expect(process.prompts).toEqual(["Start."]);

        yield* process.endTurn("completed");
        yield* process.handled;
        yield* drain();
        expect(process.prompts).toEqual(["Start.", "Behind it."]);
      }).pipe(Effect.scoped),
  );

  it.effect("leaves what waits for the end of a turn that opened before pi handled a prompt", () =>
    Effect.gen(function* () {
      const { fake, verbs, drain, thread, process } = yield* afterTurn;

      // An extension consumes the prompt, and pi answers only after a turn of its own opened.
      process.handlesPrompts = true;
      fake.holdNextWrites(1, "after-send");
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Handled." });
      yield* fake.writeHeld;
      yield* process.startTurn;
      yield* process.handled;
      expect(
        (yield* verbs.human.send({ to: { ref: thread.id }, body: "Behind it." })).sent.outcome,
      ).toBe("queued");
      yield* fake.releaseWrites;
      yield* drain();
      expect(process.prompts).toEqual(["Start.", "Handled."]);

      process.handlesPrompts = false;
      yield* process.endTurn("completed");
      yield* process.handled;
      yield* drain();
      expect(process.prompts).toEqual(["Start.", "Handled.", "Behind it."]);
    }).pipe(Effect.scoped),
  );

  it.effect("delivers a prompt pi dropped unread while idle again at once, with what waited", () =>
    Effect.gen(function* () {
      const { verbs, drain, thread, process } = yield* afterTurn;
      yield* verbs.human.send({ to: { ref: thread.id }, body: "First." });
      yield* drain();
      expect(process.prompts).toEqual(["Start.", "First."]);
      // A prompt is on its way, so the next Message waits for it.
      expect(
        (yield* verbs.human.send({ to: { ref: thread.id }, body: "Second." })).sent.outcome,
      ).toBe("queued");
      yield* drain();
      expect(process.prompts).toHaveLength(2);

      yield* process.dropInput(process.promptRefs.at(-1)!);
      yield* process.handled;
      yield* drain();
      expect(process.prompts).toHaveLength(3);
      expect(process.prompts[2]).toMatch(/First\.[\s\S]*Second\./);
    }).pipe(Effect.scoped),
  );

  /**
   * A Thread after turn "Start." with "Steer 1." sent and unread, and "Steer 2." scheduled behind
   * it while the turn ran, then a Message, "Queued.", waiting behind both (#636). The worker is
   * held in "Steer 1."'s write until `releaseWrites`, so "Steer 2." goes late, as a prompt.
   */
  const lateSteerBehindUnread = Effect.gen(function* () {
    const fixture = yield* inTurn;
    const { fake, verbs, drain, thread, process } = fixture;
    fake.holdNextWrites(1, "after-send");
    yield* verbs.human.send({ to: { ref: thread.id }, body: "Steer 1.", mode: "steer" });
    yield* fake.writeHeld;
    yield* verbs.human.send({ to: { ref: thread.id }, body: "Steer 2.", mode: "steer" });
    yield* process.endTurn("completed");
    yield* process.handled;
    yield* drain({ held: 1 });
    expect(
      (yield* verbs.human.send({ to: { ref: thread.id }, body: "Queued." })).sent.outcome,
    ).toBe("queued");
    yield* drain({ held: 1 });
    expect(process.steers.map((steer) => steer.text)).toEqual(["Steer 1."]);
    return fixture;
  });

  /** Pi reads "Steer 1." in a turn of its own; what waits goes at that turn's end. */
  const steerTurnDelivers = (fixture: Effect.Success<typeof lateSteerBehindUnread>) =>
    Effect.gen(function* () {
      const { drain, process } = fixture;
      yield* process.startTurn;
      yield* process.readSteer(process.steers[0]!.ref);
      yield* process.endTurn("completed");
      yield* process.handled;
      yield* drain();
      expect(process.prompts.at(-1)).toBe("Queued.");
    });

  it.effect("a late steer pi handled leaves what waits behind an unread steer (#636)", () =>
    Effect.gen(function* () {
      const fixture = yield* lateSteerBehindUnread;
      const { fake, regent, drain, thread, process } = fixture;
      process.handlesPrompts = true;
      yield* fake.releaseWrites;
      yield* drain();
      expect(process.prompts).toEqual(["Start.", "Steer 2."]);
      const detail = yield* regent.show(thread.id);
      expect(detail.recentMessages.find((m) => m.body === "Steer 2.")?.status).toBe("delivered");
      expect(detail.recentMessages.find((m) => m.body === "Queued.")?.status).toBe("pending");

      process.handlesPrompts = false;
      yield* steerTurnDelivers(fixture);
    }).pipe(Effect.scoped),
  );

  it.effect("a late steer that failed leaves what waits behind an unread steer (#636)", () =>
    Effect.gen(function* () {
      const fixture = yield* lateSteerBehindUnread;
      const { fake, regent, drain, thread, process } = fixture;
      // Exactly "Steer 2."'s five attempts fail.
      fake.failNextWrites(5, "before-send");
      yield* fake.releaseWrites;
      yield* drain({ advance: true });
      const detail = yield* regent.show(thread.id);
      expect(detail.recentMessages.find((m) => m.body === "Steer 2.")?.status).toBe("failed");
      expect(detail.recentMessages.find((m) => m.body === "Queued.")?.status).toBe("pending");
      expect(process.prompts).toEqual(["Start."]);

      yield* steerTurnDelivers(fixture);
    }).pipe(Effect.scoped),
  );

  it.effect("follows the harness to a new session and keeps the old one", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs, drain } = yield* setup();
      const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Hi." });
      yield* drain();
      expect(fake.prompts).toHaveLength(1);
      const old = fake.latest.sessionRef;

      yield* fake.latest.changeSession("/fake/sessions/switched.jsonl");
      yield* fake.latest.handled;

      expect((yield* regent.show(thread.id)).session).toEqual({
        current: "/fake/sessions/switched.jsonl",
        superseded: [old],
      });
    }).pipe(Effect.scoped),
  );

  it.effect("fails the Messages when the process cannot start, after retrying", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs, drain } = yield* setup();
      const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
      fake.failNextStarts(100);

      expect(
        (yield* verbs.human.send({ to: { ref: thread.id }, body: "Hello?" })).sent,
      ).toMatchObject({ outcome: "woke" });

      yield* drain({ advance: true });
      const detail = yield* regent.show(thread.id);
      expect(detail.recentMessages[0]).toMatchObject({ status: "failed" });
      expect(detail.recentMessages[0]!.failure).toMatch(/fake start failure/);
      expect(detail).toMatchObject({ turnState: "idle", inboxCount: 0, lease: null });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "refuses a Message to a harness it cannot run headless, and to an archived Thread",
    () =>
      Effect.gen(function* () {
        const { regent, verbs } = yield* setup();
        const claude = (yield* verbs.human.create({
          where: { project: "alpha" },
          overrides: { harness: "claude" },
        })).thread;
        const pi = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
        yield* regent.archive(pi.id);

        expect(
          yield* rejected(verbs.human.send({ to: { ref: claude.id }, body: "Hi." })),
        ).toMatchObject({
          error: {
            code: "rejected",
            message: expect.stringMatching(/cannot run claude Threads headless/),
          },
        });
        expect(
          yield* rejected(verbs.human.send({ to: { ref: pi.id }, body: "Hi." })),
        ).toMatchObject({
          error: { code: "rejected", message: expect.stringMatching(/is archived/) },
        });
      }).pipe(Effect.scoped),
  );
});

/**
 * A probe module whose projector refuses `message.failed` until `allow` is called, which rolls
 * back the whole command that emitted it.
 */
const refuseFailedMessages = () => {
  let refuse = true;
  const module: ModuleFactory = Effect.succeed({
    name: "refuse-message-failed",
    projectors: [
      projector(MessageFailed, () =>
        refuse ? Effect.fail(new CommandRejected({ reason: "Refused by the test." })) : Effect.void,
      ),
    ],
  });
  return {
    module,
    allow: () => {
      refuse = false;
    },
  };
};

describe("archiving a headless Thread", () => {
  it.effect("stops the process, cancels its pending delivery, and fails undelivered Messages", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs, drain } = yield* setup();
      const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Working on it." });
      yield* drain();
      expect(fake.prompts).toHaveLength(1);
      yield* fake.latest.startTurn;
      yield* fake.latest.handled;
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Waiting one." });
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Waiting two." });

      const archived = yield* regent.archive(thread.id);

      expect(archived.failedMessages).toMatchObject([
        { sender: "human", body: "Waiting one." },
        { sender: "human", body: "Waiting two." },
      ]);
      yield* fake.latest.released;
      expect(fake.latest.exited).toBe(true);
      const detail = yield* regent.show(thread.id);
      expect(detail.lease).toBeNull();
      expect(detail.recentMessages.slice(0, 2)).toMatchObject([
        { body: "Waiting two.", status: "failed", failure: expect.stringMatching(/archived/) },
        { body: "Waiting one.", status: "failed" },
      ]);
      // Nothing is delivered, now or later.
      yield* drain({ advance: true });
      expect(fake.prompts).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("fails the inbox, cancels deliveries, and stops the process in one transaction", () =>
    Effect.gen(function* () {
      const refusal = refuseFailedMessages();
      const { fake, regent, verbs, drain } = yield* setup({}, [refusal.module]);
      const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Working on it." });
      yield* drain();
      expect(fake.prompts).toHaveLength(1);
      yield* fake.latest.startTurn;
      yield* fake.latest.handled;
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Waiting." });

      expect(yield* rejected(regent.archive(thread.id))).toMatchObject({
        error: { code: "rejected", message: "Refused by the test." },
      });
      yield* drain();
      const kept = yield* regent.show(thread.id);
      expect(kept).toMatchObject({ archivedAt: null, inboxCount: 1, lease: expect.anything() });
      expect(kept.recentMessages[0]).toMatchObject({ body: "Waiting.", status: "pending" });
      expect(fake.latest.exited).toBe(false);

      refusal.allow();
      const archived = yield* regent.archive(thread.id);
      expect(archived.failedMessages).toMatchObject([{ body: "Waiting." }]);
      yield* fake.latest.released;
      expect(fake.latest.exited).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("cancels deliveries in the same transaction", () =>
    Effect.gen(function* () {
      const refusal = refuseFailedMessages();
      const { fake, regent, verbs, drain } = yield* setup({}, [refusal.module]);
      const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
      fake.failNextStarts(1);
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Soon." });
      // The first start fails, so the delivery waits out its retry backoff with no turn open:
      // only the unfinished delivery makes the Thread `working`.
      expect(yield* drain()).toBe(1);
      expect(fake.processes).toHaveLength(0);

      expect(yield* rejected(regent.archive(thread.id))).toMatchObject({
        error: { code: "rejected" },
      });
      expect(yield* regent.show(thread.id)).toMatchObject({
        archivedAt: null,
        turnState: "working",
      });

      refusal.allow();
      yield* regent.archive(thread.id);
      expect(yield* regent.show(thread.id)).toMatchObject({ turnState: "idle" });
    }).pipe(Effect.scoped),
  );

  it.effect("cancels a delivery the worker has not run yet", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs, drain } = yield* setup();
      const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
      fake.failNextStarts(1);
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Soon." });
      // The first start fails, so the delivery waits out its retry backoff.
      expect(yield* drain()).toBe(1);

      const archived = yield* regent.archive(thread.id);
      expect(archived.failedMessages).toMatchObject([{ body: "Soon." }]);

      // The retry never comes due.
      yield* drain({ advance: true });
      expect(fake.processes).toHaveLength(0);
    }).pipe(Effect.scoped),
  );
});

describe("regent peek", () => {
  it.effect("streams Messages, turns, and tool activity", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs, drain } = yield* setup();
      const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
      const events = yield* Queue.unbounded<PeekEvent>();
      yield* regent.peek(thread.id).pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const seen = [yield* Queue.take(events)];
      expect(seen[0]).toMatchObject({ type: "snapshot", turnState: "idle", pid: null, inbox: [] });

      yield* verbs.human.send({ to: { ref: thread.id }, body: "Look around." });
      yield* drain();
      expect(fake.prompts).toHaveLength(1);
      const process = fake.latest;
      yield* process.startTurn;
      // Live activity and recorded events are separate streams that peek merges unordered, so
      // the activity starts only once the turn's start has been seen, and the turn ends only
      // once its activity has.
      while (seen.at(-1)!.type !== "turn-started") seen.push(yield* Queue.take(events));
      yield* process.activity({ kind: "tool-started", tool: "bash", summary: '{"command":"ls"}' });
      yield* process.activity({ kind: "tool-ended", tool: "bash", isError: false });
      yield* process.activity({ kind: "text", text: "Two files." });
      const isText = (event: PeekEvent) => event.type === "activity" && event.kind === "text";
      while (!isText(seen.at(-1)!)) seen.push(yield* Queue.take(events));
      yield* process.endTurn("completed", "Two files.");
      while (seen.at(-1)!.type !== "turn-ended") seen.push(yield* Queue.take(events));

      const types = seen.map((event) =>
        event.type === "activity" ? `activity:${event.kind}` : event.type,
      );
      expect(types).toEqual([
        "snapshot",
        "message",
        "delivering",
        "process-started",
        "session-changed",
        "sent",
        "accepted",
        "turn-started",
        "activity:tool-started",
        "activity:tool-ended",
        "activity:text",
        "turn-ended",
      ]);
      expect(seen[1]).toMatchObject({ sender: "human", body: "Look around.", outcome: "woke" });
      expect(seen[3]).toMatchObject({ pid: process.pid });
      expect(seen[4]).toMatchObject({ sessionRef: process.sessionRef });
      expect(seen[5]).toMatchObject({
        messageIds: [seen[1]!.type === "message" && seen[1]!.messageId],
      });
      expect(seen[7]).toMatchObject({ origin: "regent" });
      expect(seen[8]).toMatchObject({ tool: "bash", summary: '{"command":"ls"}' });
      expect(seen[11]).toMatchObject({ outcome: "completed", finalText: "Two files." });
    }).pipe(Effect.scoped),
  );

  it.effect("refuses an unknown Thread", () =>
    Effect.gen(function* () {
      const { regent } = yield* setup();
      const failure = yield* regent
        .peek("00000000-0000-4000-8000-000000000000")
        .pipe(Stream.runCollect, Effect.flip);
      expect(failure).toMatchObject({ error: { code: "rejected" } });
    }).pipe(Effect.scoped),
  );
});

describe("a daemon restart", () => {
  it.effect(
    "interrupts a running turn on the way down, records it cut off, and continues it on the next start",
    () =>
      Effect.gen(function* () {
        const root = yield* tempStateDir;
        const stateDir = yield* tempStateDir;
        const before = yield* Effect.scoped(
          Effect.gen(function* () {
            const { fake, regent, verbs, drain } = yield* boot({ root, stateDir });
            const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
            yield* verbs.human.send({
              to: { ref: thread.id },
              body: "Mid-turn when the daemon stops.",
            });
            yield* drain();
            expect(fake.prompts).toHaveLength(1);
            yield* fake.latest.startTurn;
            yield* fake.latest.handled;
            expect((yield* regent.show(thread.id)).turnState).toBe("working");
            return { thread, process: fake.latest };
          }),
        );
        expect(before.process.interrupts).toBe(1);
        expect(before.process.exited).toBe(true);

        const { fake, regent, drain } = yield* boot({ root, stateDir });
        yield* drain();
        expect(fake.prompts).toHaveLength(1);
        expect(fake.latest.spec.sessionRef).toBe(before.process.sessionRef);
        expect(fake.latest.prompts[0]).toContain("Regent was restarted");
        const detail = yield* regent.show(before.thread.id);
        expect(detail.recentTurns[0]).toMatchObject({ status: "interrupted" });
      }).pipe(Effect.scoped),
  );
});

describe("a planned daemon stop", () => {
  /**
   * Boots a daemon with one Thread mid-turn and starts closing it, as its stop does. The close
   * reads and writes the database on its writer thread, which the TestClock does not wait for:
   * a test moves the clock only once the close reaches the timer it waits on.
   */
  const stopMidTurn = (driver: FakeDriverOptions) =>
    Effect.gen(function* () {
      const daemonScope = yield* Scope.fork(yield* Effect.scope, "sequential");
      const process = yield* Effect.gen(function* () {
        const { fake, verbs, drain } = yield* boot({ driver });
        const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
        yield* verbs.human.send({
          to: { ref: thread.id },
          body: "Mid-turn when the daemon stops.",
        });
        yield* drain();
        yield* fake.latest.startTurn;
        yield* fake.latest.handled;
        return fake.latest;
      }).pipe(Scope.provide(daemonScope));
      const stopAt = yield* Clock.currentTimeMillis;
      let closed = false;
      yield* Scope.close(daemonScope, Exit.void).pipe(
        Effect.andThen(
          Effect.sync(() => {
            closed = true;
          }),
        ),
        Effect.forkChild,
      );
      // The shutdown interrupts the turn; the fake never acknowledges it.
      yield* process.interrupted(1);
      yield* TestClock.adjust(SHUTDOWN_INTERRUPT_GRACE);
      expect(yield* process.stopRequest).toBe(stopAt + Duration.toMillis(SHUTDOWN_INTERRUPT_GRACE));
      return { process, stopAt, closed: () => closed };
    });

  it.effect("stops a process that never acknowledges the interrupt, then closes the database", () =>
    Effect.gen(function* () {
      const { process, closed } = yield* stopMidTurn({ holdInterrupts: true });
      // The rest of the close runs at this time, well inside the grace.
      yield* waitOutsideDaemon("the stopping daemon's database writer closes", closed);
      expect(process.exited).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("closes the database before the grace exit when a process never exits", () =>
    Effect.gen(function* () {
      const { stopAt, closed } = yield* stopMidTurn({ holdInterrupts: true, holdStops: true });
      // The Supervisor gives up on the process within its shutdown timeout, so the close is done
      // before the daemon's grace exit fires at STOP_GRACE.
      yield* TestClock.setTime(stopAt + Duration.toMillis(STOP_GRACE) - 1);
      yield* waitOutsideDaemon("the stopping daemon's database writer closes", closed);
    }).pipe(Effect.scoped),
  );
});

describe("a stop request lets sent deliveries settle (#384)", () => {
  /**
   * Boots a daemon whose `begun` completes once a stop request has stopped new deliveries: the
   * settle wait subscribes to the engine's events only then.
   */
  const bootStopping = (
    options: {
      readonly root?: string;
      readonly stateDir?: string;
      readonly driver?: FakeDriverOptions;
    } = {},
  ) =>
    Effect.gen(function* () {
      const begun = yield* Deferred.make<void>();
      const booted = yield* boot({
        ...options,
        wrapEngine: (engine) => ({
          ...engine,
          subscribe: engine.subscribe.pipe(Effect.tap(() => Deferred.succeed(begun, undefined))),
        }),
      });
      return { ...booted, begun: Deferred.await(begun) };
    });

  it.effect("answers at once when nothing is sent", () =>
    Effect.gen(function* () {
      const { client, verbs, untilStop } = yield* bootStopping();
      yield* verbs.human.create({ where: { project: "alpha" } });
      // The TestClock never moves, so a wait on the settle limit would hang here.
      expect(yield* client.stop).toMatchObject({ type: "stopping", unsettled: [] });
      yield* untilStop;
    }).pipe(Effect.scoped),
  );

  it.effect("reads a sent delivery whose turn starts within the limit, before the interrupt", () =>
    Effect.gen(function* () {
      const { client, fake, regent, verbs, drain, begun, untilStop } = yield* bootStopping();
      const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Sent as the stop begins." });
      yield* drain();
      expect(fake.prompts).toHaveLength(1);
      const stopping = yield* client.stop.pipe(Effect.forkChild);
      yield* begun;

      yield* fake.latest.startTurn;
      yield* fake.latest.handled;

      expect(yield* Fiber.join(stopping)).toMatchObject({ unsettled: [] });
      yield* untilStop;
      expect((yield* regent.show(thread.id)).recentMessages[0]).toMatchObject({
        body: "Sent as the stop begins.",
        status: "delivered",
      });
      expect(fake.latest.interrupts).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.effect("names a Thread whose delivery does not settle within the limit, and stops", () =>
    Effect.gen(function* () {
      const { client, fake, verbs, drain, begun, untilStop } = yield* bootStopping();
      const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Never started." });
      yield* drain();
      expect(fake.prompts).toHaveLength(1);
      const stopping = yield* client.stop.pipe(Effect.forkChild);
      yield* begun;

      yield* TestClock.adjust(SETTLE_LIMIT);

      expect(yield* Fiber.join(stopping)).toMatchObject({
        unsettled: [`${thread.project}:${thread.name}`],
      });
      yield* untilStop;
    }).pipe(Effect.scoped),
  );

  it.effect("counts a delivery that was starting its process when the stop began", () =>
    Effect.gen(function* () {
      const { client, fake, verbs, drain, begun, untilStop } = yield* bootStopping({
        driver: { holdStarts: true },
      });
      const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Past the gate, not yet sent." });
      yield* fake.startHeld;
      const stopping = yield* client.stop.pipe(Effect.forkChild);
      yield* begun;

      yield* fake.releaseStarts;
      yield* drain();
      expect(fake.prompts).toHaveLength(1);
      yield* TestClock.adjust(SETTLE_LIMIT);

      expect(yield* Fiber.join(stopping)).toMatchObject({
        unsettled: [`${thread.project}:${thread.name}`],
      });
      yield* untilStop;
    }).pipe(Effect.scoped),
  );

  it.effect("starts no delivery once the stop has begun; the next start delivers it", () =>
    Effect.gen(function* () {
      const root = yield* tempStateDir;
      const stateDir = yield* tempStateDir;
      const waiting = yield* Effect.scoped(
        Effect.gen(function* () {
          const { client, fake, regent, verbs, drain, begun, untilStop } = yield* bootStopping({
            root,
            stateDir,
          });
          const busy = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
          const idle = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
          yield* verbs.human.send({ to: { ref: busy.id }, body: "Holds the stop open." });
          yield* drain();
          const stopping = yield* client.stop.pipe(Effect.forkChild);
          yield* begun;

          yield* verbs.human.send({ to: { ref: idle.id }, body: "Sent after the stop began." });
          yield* drain();
          expect(fake.processes).toHaveLength(1);
          expect((yield* regent.show(idle.id)).recentMessages[0]).toMatchObject({
            body: "Sent after the stop began.",
            status: "delivering",
          });

          yield* fake.latest.startTurn;
          yield* fake.latest.handled;
          yield* Fiber.join(stopping);
          yield* untilStop;
          return idle;
        }),
      );

      const { fake, drain } = yield* boot({ root, stateDir });
      yield* drain();
      const prompted = fake.processes.filter((process) => process.spec.threadId === waiting.id);
      expect(prompted.flatMap((process) => process.prompts)).toEqual([
        expect.stringContaining("Sent after the stop began."),
      ]);
    }).pipe(Effect.scoped),
  );
});
