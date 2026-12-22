/**
 * Crash recovery and restart (ticket #13), driven over the socket. A crash is taken as an image
 * of the database at a chosen point (`crashImage`): the first daemon closes, and the next one
 * boots on the database as the crash left it, as t3code's restart tests run two runtimes on one
 * database file. A planned stop is the first daemon's scope closing, as `regent daemon stop`
 * closes it.
 */
// @effect-diagnostics nodeBuiltinImport:off -- A child plays a TUI the test ends by its pid, and the database loses an older build's missing watch.
import * as NodeChildProcess from "node:child_process";
import * as NodeSqlite from "node:sqlite";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { type AttachSetupOptions, setupAttach } from "./attachFixture.ts";
import { channelPrompt, claudeSession, startChannel } from "./claudeSession.ts";
import { crashImage, tempStateDir } from "./harness.ts";
import { failingSends } from "./failingSends.ts";
import { readOutsideDaemon, waitOutsideDaemon } from "./realWait.ts";
import type { AttentionItemView } from "../src/attention/attention.ts";
import { ATTACHED_CHECK_EFFECT } from "../src/headless/attachedRecovery.ts";
import { SETTLE_EFFECT } from "../src/headless/decisions.ts";
import { processStart } from "../src/headless/processIdentity.ts";
import { statePaths } from "../src/paths.ts";

type Running = Effect.Success<ReturnType<typeof setupAttach>>;

/**
 * A first daemon that can crash or stop, then hand over to the next on the same directories.
 * Options apply to both unless the next one says otherwise.
 */
const restartable = (options: Omit<AttachSetupOptions, "root" | "stateDir"> = {}) =>
  Effect.gen(function* () {
    const dirs = { root: yield* tempStateDir, stateDir: yield* tempStateDir };
    const scope = yield* Scope.fork(yield* Effect.scope, "sequential");
    const first = yield* setupAttach({
      ...options,
      ...dirs,
    }).pipe(Scope.provide(scope));
    const boot = (next: Omit<AttachSetupOptions, "root" | "stateDir">) =>
      setupAttach({
        ...options,
        ...next,
        ...dirs,
      });
    return {
      first,
      /**
       * The first daemon crashes here: nothing it does after this counts. `beforeClose` lets
       * its fakes go so its scope can close.
       */
      crash: (
        next: Omit<AttachSetupOptions, "root" | "stateDir"> = {},
        beforeClose: Effect.Effect<void> = Effect.void,
      ) =>
        Effect.gen(function* () {
          const image = yield* crashImage(dirs.stateDir);
          yield* beforeClose;
          yield* Scope.close(scope, Exit.void);
          yield* image.restore;
          return yield* boot(next);
        }),
      /** The first daemon crashed when it took `image` (`crashImage`): nothing after counts. */
      crashedAt: (
        image: Effect.Success<ReturnType<typeof crashImage>>,
        next: Omit<AttachSetupOptions, "root" | "stateDir"> = {},
      ) =>
        Effect.gen(function* () {
          yield* Scope.close(scope, Exit.void);
          yield* image.restore;
          return yield* boot(next);
        }),
      /** `regent daemon stop`, then `whileDown`, then a start. */
      stop: (
        next: Omit<AttachSetupOptions, "root" | "stateDir"> = {},
        whileDown: Effect.Effect<void> = Effect.void,
      ) =>
        Effect.gen(function* () {
          yield* Scope.close(scope, Exit.void);
          yield* whileDown;
          return yield* boot(next);
        }),
    };
  });

/** A Thread whose headless turn is running. */
const midTurn = (daemon: Running, body = "Long job.") =>
  Effect.gen(function* () {
    const thread = (yield* daemon.world.verbs.human.create({ where: { project: "alpha" } })).thread;
    yield* daemon.world.verbs.human.send({ to: { ref: thread.id }, body: body });
    yield* daemon.world.drain();
    expect(daemon.fake.prompts).toHaveLength(1);
    const process = daemon.fake.latest;
    yield* process.startTurn;
    yield* process.handled;
    expect((yield* daemon.world.regent.show(thread.id)).recentTurns[0]?.status).toBe("open");
    return { thread, process };
  });

const openKinds = (items: ReadonlyArray<AttentionItemView>) =>
  items.map((item) => item.kind).sort();

describe("a daemon that crashed", () => {
  it.effect(
    "ends a Codex attach, whose TUI lost the app-server it shared, and stays headless",
    () =>
      Effect.gen(function* () {
        const daemons = yield* restartable({ harness: "codex" });
        const {
          idleThread,
          wrapperFor,
          world: { layout, regent, verbs, drain },
        } = daemons.first;
        const { thread } = yield* idleThread;
        yield* verbs.human.attach({ thread: { ref: thread.id } });
        yield* layout.opened(1);
        const wrapper = wrapperFor(layout.opens[0]!.request);
        yield* wrapper.ready();
        yield* wrapper.started;
        yield* drain();
        expect((yield* regent.show(thread.id)).attach?.status).toBe("running");

        const closed = yield* Effect.forkScoped(wrapper.closed);

        const next = yield* daemons.crash();

        yield* next.world.drain();
        const detail = yield* next.world.regent.show(thread.id);
        expect(detail).toMatchObject({ mode: "headless", lease: null, attach: null });
        // The TUI cannot rejoin: the next app-server listens on a socket of its own. Its wrapper,
        // which outlived the daemon, hears the attach is over and closes it (#737).
        // It listens again each second after it lost the daemon.
        yield* waitOutsideDaemon(
          "the wrapper, on its own socket, closes its TUI",
          () => closed.pollUnsafe() !== undefined,
          { step: "1 second" },
        );
        yield* next.world.verbs.human.send({ to: { ref: thread.id }, body: "After the crash." });
        yield* next.world.drain();
        expect(next.fake.prompts).toHaveLength(1);
      }).pipe(Effect.scoped),
  );

  it.effect("continues a headless turn it cut, in a new process on the same session", () =>
    Effect.gen(function* () {
      const daemons = yield* restartable();
      const { thread, process } = yield* midTurn(daemons.first);

      const next = yield* daemons.crash();

      yield* next.world.drain();
      expect(next.fake.prompts).toHaveLength(1);
      expect(next.fake.latest.spec.sessionRef).toBe(process.sessionRef);
      expect(next.fake.prompts[0]).toContain("the Regent daemon ended unexpectedly");
      expect(next.fake.prompts[0]).toContain("Continue where you left off.");
      yield* next.fake.latest.startTurn;
      yield* next.fake.latest.handled;
      const detail = yield* next.world.regent.show(thread.id);
      expect(detail.recentTurns.map((turn) => [turn.origin, turn.status])).toEqual([
        ["continuation", "open"],
        ["regent", "interrupted"],
      ]);
      // A crash's continuation spends a wake (#1, story 7).
      expect(detail.wakeBudgetLeft).toBe(detail.wakeBudget - 1);
    }).pipe(Effect.scoped),
  );

  it.effect("delivers a Message whose delivery it committed but never ran, exactly once", () =>
    Effect.gen(function* () {
      const daemons = yield* restartable({
        driver: {
          holdStarts: true,
        },
      });
      const { thread } = yield* daemons.first.world.verbs.human.create({
        where: { project: "alpha" },
      });
      expect(
        (yield* daemons.first.world.verbs.human.send({
          to: { ref: thread.id },
          body: "Do the thing.",
        })).sent,
      ).toMatchObject({
        outcome: "woke",
      });
      // The deliver effect is running: it waits for the headless process to start.
      yield* daemons.first.fake.startHeld;
      expect(daemons.first.fake.startsWaiting).toBe(1);

      const next = yield* daemons.crash(
        {
          driver: {
            holdStarts: false,
          },
        },
        daemons.first.fake.releaseStarts,
      );

      yield* next.world.drain();
      expect(next.fake.prompts).toHaveLength(1);
      expect(next.fake.prompts[0]).toContain("Do the thing.");
      yield* next.fake.latest.startTurn;
      yield* next.fake.latest.endTurn("completed", "Done.");
      yield* next.fake.latest.handled;
      const detail = yield* next.world.regent.show(thread.id);
      expect(detail.turnState).toBe("idle");
      expect(detail.recentMessages).toMatchObject([{ body: "Do the thing.", status: "delivered" }]);
      yield* next.world.drain({ advance: true });
      expect(next.fake.prompts).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "mid-handoff, abandons the attach, keeps the Thread headless, and continues its turn",
    () =>
      Effect.gen(function* () {
        const daemons = yield* restartable();
        const { thread, process } = yield* midTurn(daemons.first);
        expect(
          (yield* daemons.first.world.verbs.human.attach({ thread: { ref: thread.id } })).attached,
        ).toMatchObject({
          outcome: "attaching",
          midTurn: true,
        });
        // The handoff waits for the turn's next tool boundary.
        expect((yield* daemons.first.world.regent.show(thread.id)).attach?.status).toBe("handoff");

        const next = yield* daemons.crash();

        yield* next.world.drain();
        expect(next.fake.prompts).toHaveLength(1);
        expect(next.fake.latest.spec.sessionRef).toBe(process.sessionRef);
        expect(next.fake.prompts[0]).toContain("Continue where you left off.");
        expect(next.world.layout.opens).toEqual([]);
        const detail = yield* next.world.regent.show(thread.id);
        expect(detail.attach).toBeNull();
        expect(detail.lease).toMatchObject({ holder: "headless", pid: next.fake.latest.pid });
      }).pipe(Effect.scoped),
  );

  it.effect(
    "keeps an attached Thread whose TUI still runs attached, and its adapter reconnects",
    () =>
      Effect.gen(function* () {
        const daemons = yield* restartable();
        const { thread } = yield* daemons.first.idleThread;
        const { pi } = yield* daemons.first.attachRunning(thread.id);

        const next = yield* daemons.crash();

        const detail = yield* next.world.regent.show(thread.id);
        expect(detail.attach).toMatchObject({ status: "running" });
        expect(detail.lease).toMatchObject({ holder: "attached", pid: process.pid });
        // The TUI's pi extension reconnects to the new daemon by itself, with backoff.
        yield* readOutsideDaemon(
          "the pi extension's adapter reconnects, after its real-time backoff",
          next.world.regent.show(thread.id),
          (detail) => detail.attach?.adapter === true,
        );
        expect(
          (yield* next.world.verbs.human.send({ to: { ref: thread.id }, body: "Through the TUI." }))
            .sent,
        ).toMatchObject({
          outcome: "woke",
        });
        yield* next.world.drain();
        yield* waitOutsideDaemon(
          "the pi extension reads the delivery off its socket",
          () => pi.sent.length === 1,
        );
        expect(pi.sent[0]!.content).toContain("Through the TUI.");
        expect(next.fake.processes).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it.effect("Detaches a Thread whose TUI pid now belongs to another process", () =>
    Effect.gen(function* () {
      const daemons = yield* restartable();
      const { thread, process: headless } = yield* daemons.first.idleThread;
      const before = daemons.first.world.layout.opens.length;
      yield* daemons.first.world.verbs.human.attach({ thread: { ref: thread.id } });
      yield* daemons.first.world.layout.opened(before + 1);
      const wrapper = daemons.first.wrapperFor(daemons.first.world.layout.opens.at(-1)!.request);
      yield* wrapper.ready();
      // A live pid with another start time: the TUI is gone and the pid was reused.
      yield* wrapper.startedAs(process.pid, "Thu Jan  1 00:00:00 1970");

      const next = yield* daemons.crash();

      const detail = yield* next.world.regent.show(thread.id);
      expect(detail.attach).toBeNull();
      expect(detail.lease).toBeNull();
      expect(
        (yield* next.world.verbs.human.send({ to: { ref: thread.id }, body: "Back to headless." }))
          .sent,
      ).toMatchObject({
        outcome: "woke",
      });
      yield* next.world.drain();
      expect(next.fake.prompts).toHaveLength(1);
      expect(next.fake.latest.spec.sessionRef).toBe(headless.sessionRef);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps an attach whose wrapper claimed it and still runs, for its TUI (#521)", () =>
    Effect.gen(function* () {
      const daemons = yield* restartable();
      const { thread } = yield* daemons.first.idleThread;
      const before = daemons.first.world.layout.opens.length;
      yield* daemons.first.world.verbs.human.attach({ thread: { ref: thread.id } });
      yield* daemons.first.world.layout.opened(before + 1);
      const wrapper = daemons.first.wrapperFor(daemons.first.world.layout.opens.at(-1)!.request);
      // The wrapper, this process, claimed the attach and has not started its TUI yet.
      yield* wrapper.ready();

      const next = yield* daemons.crash();

      const kept = yield* next.world.regent.show(thread.id);
      expect(kept.attach).toMatchObject({ status: "opening" });
      expect(kept.lease).toMatchObject({ holder: "attached", pid: process.pid });
      // Its TUI starts on the new daemon, as the wrapper reports it there.
      expect(next.world.socketPath).toBe(daemons.first.world.socketPath);
      expect(yield* wrapper.started).toMatchObject({ replayed: false });
      yield* next.world.drain();
      expect((yield* next.world.regent.show(thread.id)).attach).toMatchObject({
        status: "running",
      });
      expect(next.fake.processes).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect.each(["a quiet in-memory watch", "an older build with no watch"])(
    "watches a running attach after a crash with %s",
    (scenario) =>
      Effect.gen(function* () {
        const daemons = yield* restartable();
        const { first } = daemons;
        const { thread } = yield* first.idleThread;
        const before = first.world.layout.opens.length;
        yield* first.world.verbs.human.attach({ thread: { ref: thread.id } });
        yield* first.world.layout.opened(before + 1);
        const wrapper = first.wrapperFor(first.world.layout.opens.at(-1)!.request);
        yield* wrapper.ready();
        // A TUI of the test's own: a child it can end once the next daemon runs.
        const tui = yield* Effect.acquireRelease(
          Effect.sync(() => NodeChildProcess.spawn("sleep", ["60"], { stdio: "ignore" })),
          (child) => Effect.sync(() => child.kill()),
        );
        yield* wrapper.startedAs(tui.pid!, processStart(tui.pid!)!);
        yield* first.world.drain();
        if (scenario === "a quiet in-memory watch") {
          yield* TestClock.adjust("2 seconds");
          yield* first.world.drain();
          yield* TestClock.adjust("4 seconds");
          yield* first.world.drain();
        } else {
          // An older build enqueued no watch.
          const db = new NodeSqlite.DatabaseSync(statePaths(first.world.stateDir).database);
          try {
            db.exec("DELETE FROM effect_outbox WHERE effect_type = 'attach.watch'");
          } finally {
            db.close();
          }
        }
        const next = yield* daemons.crash();
        expect((yield* next.world.regent.show(thread.id)).attach).toMatchObject({
          status: "running",
        });
        yield* Effect.callback<void>((resume) => {
          tui.once("exit", () => resume(Effect.void));
          tui.kill();
        });
        yield* next.world.drain({ advance: true });
        expect((yield* next.world.regent.show(thread.id)).attach).toBeNull();
      }).pipe(Effect.scoped),
  );
  it.effect("stops a headless process that outlived it before resuming the session", () =>
    Effect.gen(function* () {
      const daemons = yield* restartable({
        driver: {
          realProcesses: true,
        },
      });
      yield* Effect.addFinalizer(() => daemons.first.fake.killSurvivors);
      const { process: survivor } = yield* midTurn(daemons.first);
      const alive = () => {
        try {
          process.kill(survivor.pid, 0);
          return true;
        } catch {
          return false;
        }
      };

      const next = yield* daemons.crash({
        driver: {
          realProcesses: false,
        },
      });
      // Recovery is over before the daemon answers, and the survivor is gone by then.
      expect(alive()).toBe(false);
      yield* next.world.drain();
      expect(next.fake.prompts).toHaveLength(1);
      expect(next.fake.latest.spec.sessionRef).toBe(survivor.sessionRef);
    }).pipe(Effect.scoped),
  );

  it.effect("does not continue a turn whose approval the crash orphaned", () =>
    Effect.gen(function* () {
      const daemons = yield* restartable();
      const { thread, process } = yield* midTurn(daemons.first);
      yield* process.requestApproval({ requestId: "toolu_1" });
      yield* process.handled;
      expect((yield* daemons.first.world.regent.show(thread.id)).turnState).toBe(
        "blocked-on-approval",
      );

      const next = yield* daemons.crash();

      expect(openKinds(yield* next.world.regent.attention())).toEqual(["approval-expired"]);
      yield* next.world.drain({ advance: true });
      expect(next.fake.processes).toEqual([]);
      expect((yield* next.world.regent.show(thread.id)).turnState).toBe("cut-off");
    }).pipe(Effect.scoped),
  );
});

describe("a planned restart", () => {
  it.effect("resends a prompt the stopped process had accepted but not started", () =>
    Effect.gen(function* () {
      const daemons = yield* restartable();
      const { thread } = yield* daemons.first.world.verbs.human.create({
        where: { project: "alpha" },
      });
      yield* daemons.first.world.verbs.human.send({
        to: { ref: thread.id },
        body: "Not started yet.",
      });
      yield* daemons.first.world.drain();
      expect(daemons.first.fake.prompts).toHaveLength(1);
      expect((yield* daemons.first.world.regent.show(thread.id)).recentMessages[0]?.status).toBe(
        "delivering",
      );

      const next = yield* daemons.stop();

      yield* next.world.drain();
      expect(next.fake.prompts).toHaveLength(1);
      expect(next.fake.prompts[0]).toContain("Not started yet.");
      expect(next.fake.prompts[0]).not.toContain("Continue where you left off.");
    }).pipe(Effect.scoped),
  );

  it.effect("charges no wake when the continuation's turn starts", () =>
    Effect.gen(function* () {
      const daemons = yield* restartable();
      const { thread } = yield* midTurn(daemons.first);
      const before = yield* daemons.first.world.regent.show(thread.id);
      expect(before.wakeBudgetLeft).toBe(before.wakeBudget);

      const next = yield* daemons.stop();

      yield* next.world.drain();
      expect(next.fake.prompts).toHaveLength(1);
      expect(next.fake.prompts[0]).toContain("Regent was restarted");
      yield* next.fake.latest.startTurn;
      yield* next.fake.latest.handled;
      const after = yield* next.world.regent.show(thread.id);
      expect(after.recentTurns[0]?.origin).toBe("continuation");
      expect(after.turnState).toBe("working");
      expect(after.wakeBudgetLeft).toBe(before.wakeBudget);
    }).pipe(Effect.scoped),
  );
});

describe("the crash-loop cap", () => {
  /** The Thread's process dies mid-turn; regent continues it in a new one. */
  const dies = (daemon: Running) =>
    Effect.gen(function* () {
      const count = daemon.fake.processes.length;
      const dying = daemon.fake.latest;
      yield* dying.exit(1);
      yield* dying.released;
      yield* daemon.world.drain();
      expect(daemon.fake.processes).toHaveLength(count + 1);
      const continued = daemon.fake.latest;
      expect(continued.prompts).toHaveLength(1);
      yield* continued.startTurn;
      yield* continued.handled;
      expect(
        (yield* daemon.world.regent.show(continued.spec.threadId)).recentTurns[0],
      ).toMatchObject({
        origin: "continuation",
        status: "open",
      });
    });

  it.effect(
    "continues 3 times within 5 minutes, then stops the Thread and tells the user, and their Message restarts it",
    () =>
      Effect.gen(function* () {
        const daemon = yield* setupAttach();
        const { thread } = yield* midTurn(daemon);
        for (let i = 0; i < 3; i++) yield* dies(daemon);
        expect(daemon.fake.processes).toHaveLength(4);

        const fourth = daemon.fake.latest;
        yield* fourth.exit(1);
        yield* fourth.released;
        // Not continued, now or later.
        yield* daemon.world.drain({ advance: true });
        const items = yield* daemon.world.regent.attention();
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({
          kind: "crash-loop",
          summary: expect.stringContaining("lost its process 4 times within 5 minutes"),
        });
        expect(daemon.fake.processes).toHaveLength(4);
        expect((yield* daemon.world.regent.show(thread.id)).turnState).toBe("cut-off");

        expect(
          (yield* daemon.world.verbs.human.send({ to: { ref: thread.id }, body: "Try again." }))
            .sent,
        ).toMatchObject({
          outcome: "woke",
        });
        yield* daemon.world.drain();
        expect(daemon.fake.processes).toHaveLength(5);
        expect(daemon.fake.latest.prompts).toHaveLength(1);
        expect(daemon.fake.latest.prompts[0]).toContain("Try again.");
        expect(yield* daemon.world.regent.attention()).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it.effect("counts only the last 5 minutes", () =>
    Effect.gen(function* () {
      const daemon = yield* setupAttach();
      yield* midTurn(daemon);
      for (let i = 0; i < 3; i++) yield* dies(daemon);
      yield* TestClock.adjust("5 minutes");

      yield* dies(daemon);

      expect(daemon.fake.processes).toHaveLength(5);
      expect(yield* daemon.world.regent.attention()).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("does not count a planned restart, which continues the turn for free", () =>
    Effect.gen(function* () {
      const daemons = yield* restartable();
      const { thread } = yield* midTurn(daemons.first);
      for (let i = 0; i < 3; i++) yield* dies(daemons.first);
      const before = yield* daemons.first.world.regent.show(thread.id);
      expect(before.wakeBudgetLeft).toBe(before.wakeBudget - 3);

      const next = yield* daemons.stop();

      yield* next.world.drain();
      expect(next.fake.prompts).toHaveLength(1);
      expect(next.fake.prompts[0]).toContain("Regent was restarted");
      yield* next.fake.latest.startTurn;
      yield* next.fake.latest.handled;
      const after = yield* next.world.regent.show(thread.id);
      expect(after.turnState).toBe("working");
      expect(after.wakeBudgetLeft).toBe(before.wakeBudgetLeft);
      // The stop recorded the turn it cut as cut off.
      expect(after.recentTurns[1]).toMatchObject({ origin: "continuation", status: "interrupted" });
      expect(yield* next.world.regent.attention()).toEqual([]);
    }).pipe(Effect.scoped),
  );
});

describe("the transcript-tip check on resume", () => {
  /** A Thread whose idle process exited, so the next Message resumes its session. */
  const leftIdle = (daemon: Running) =>
    Effect.gen(function* () {
      const { thread, process } = yield* daemon.idleThread;
      yield* process.exit(0);
      yield* process.released;
      expect((yield* daemon.world.regent.show(thread.id)).lease).toBeNull();
      return { thread, process };
    });

  it.effect("raises an attention item when the session was written after regent let it go", () =>
    Effect.gen(function* () {
      const daemon = yield* setupAttach();
      const { thread, process } = yield* leftIdle(daemon);
      daemon.world.setTranscriptTip(process.sessionRef, (yield* Clock.currentTimeMillis) + 60_000);

      yield* daemon.world.verbs.human.send({ to: { ref: thread.id }, body: "Carry on." });
      yield* daemon.world.drain();

      const items = yield* daemon.world.regent.attention();
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({
        kind: "session-diverged",
        summary: expect.stringContaining(process.sessionRef),
      });
      // It resumes anyway: the check is defence in depth.
      expect(daemon.fake.prompts).toHaveLength(2);
      expect(daemon.fake.latest.spec.sessionRef).toBe(process.sessionRef);
    }).pipe(Effect.scoped),
  );

  it.effect("catches a session written while a crashed daemon was down", () =>
    Effect.gen(function* () {
      const daemons = yield* restartable();
      const { thread, process } = yield* daemons.first.idleThread;
      const lastSeen = yield* Clock.currentTimeMillis;
      // The daemon crashes with the idle process holding the lease. The user runs `claude --resume`
      // on the session during the outage, and regent restarts a minute later.
      yield* TestClock.adjust("1 minute");
      const next = yield* daemons.crash();
      next.world.setTranscriptTip(process.sessionRef, lastSeen + 30_000);

      yield* next.world.verbs.human.send({ to: { ref: thread.id }, body: "Carry on." });
      yield* next.world.drain();

      const items = yield* next.world.regent.attention();
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ kind: "session-diverged" });
    }).pipe(Effect.scoped),
  );

  it.effect("stays quiet about the cut turn's own prompt, written just after its start", () =>
    Effect.gen(function* () {
      const daemons = yield* restartable();
      const { thread, process } = yield* midTurn(daemons.first);
      // The harness writes a turn's prompt row a few milliseconds after regent records the
      // turn's start (pi: after `agent_start`; Claude: after `UserPromptSubmit`).
      const promptWritten = (yield* Clock.currentTimeMillis) + 3;
      yield* TestClock.adjust("1 minute");

      const next = yield* daemons.crash({
        transcriptTips: { [process.sessionRef]: promptWritten },
      });

      yield* next.world.drain();
      expect(next.fake.prompts).toHaveLength(1);
      expect(next.fake.prompts[0]).toContain("Continue where you left off.");
      expect((yield* next.world.regent.show(thread.id)).lease).not.toBeNull();
      expect(yield* next.world.regent.attention()).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("stays quiet when the transcript ends before regent let go", () =>
    Effect.gen(function* () {
      const daemon = yield* setupAttach();
      const { thread, process } = yield* leftIdle(daemon);
      daemon.world.setTranscriptTip(process.sessionRef, (yield* Clock.currentTimeMillis) - 1);

      yield* daemon.world.verbs.human.send({ to: { ref: thread.id }, body: "Carry on." });

      yield* daemon.world.drain();
      expect(daemon.fake.prompts).toHaveLength(2);
      expect(yield* daemon.world.regent.attention()).toEqual([]);
    }).pipe(Effect.scoped),
  );
});

describe("an attached Claude TUI across a daemon crash", () => {
  /**
   * A Claude Thread attached in a TUI whose turn the user started. `tuiAlive`: the wrapper reports
   * a TUI that is running; otherwise one whose pid was reused, as a TUI that closed while the
   * daemon was down leaves it.
   */
  const attachedClaude = (
    tuiAlive: boolean,
    options: Omit<AttachSetupOptions, "root" | "stateDir"> = {},
  ) =>
    Effect.gen(function* () {
      const transcripts = yield* tempStateDir;
      const session = (env: Readonly<Record<string, string>>, sessionId: string) =>
        claudeSession({ env, sessionId, dir: transcripts });
      const daemons = yield* restartable({
        harness: "claude",
        transcriptOf: (sessionRef) => session({}, sessionRef).transcriptPath(),
        ...options,
      });
      const { first } = daemons;
      // A first headless turn, reported by the session's hooks.
      const thread = (yield* first.world.verbs.human.create({ where: { project: "alpha" } }))
        .thread;
      yield* first.world.verbs.human.send({ to: { ref: thread.id }, body: "First task." });
      yield* first.world.drain();
      expect(first.fake.processes).toHaveLength(1);
      const headless = first.fake.latest;
      const hooks = session(headless.spec.env, headless.sessionRef);
      yield* headless.startTurn;
      yield* hooks.prompt("p1", "[regent: from human]\nFirst task.", undefined);
      yield* hooks.stop("p1", "Did it.");
      yield* headless.result({
        outcome: "completed",
        finalText: "Did it.",
        promptRefs: headless.promptRefs,
      });
      yield* headless.handled;
      yield* first.world.verbs.human.attach({ thread: { ref: thread.id } });
      yield* first.world.layout.opened(1);
      const wrapper = first.wrapperFor(first.world.layout.opens[0]!.request);
      yield* wrapper.ready();
      if (tuiAlive) yield* wrapper.started;
      else yield* wrapper.startedAs(process.pid, "Thu Jan  1 00:00:00 1970");
      const sessionId = (yield* first.world.regent.show(thread.id)).session.current as string;
      const env = { ...wrapper.env, CLAUDE_CODE_SESSION_ID: sessionId };
      const tui = session(env, sessionId);
      yield* tui.prompt("p2", "Refactor the parser.");
      yield* first.world.drain();
      expect((yield* first.world.regent.show(thread.id)).turnState).toBe("working");
      return { daemons, thread, tui, env };
    });

  it.effect("stays attached when the TUI still runs, and its channel reconnects", () =>
    Effect.gen(function* () {
      const { daemons, thread, tui, env } = yield* attachedClaude(true);
      const channel = yield* startChannel(env);
      yield* readOutsideDaemon(
        "the channel server registers as the Thread's adapter",
        daemons.first.world.regent.show(thread.id),
        (detail) => detail.attach?.adapter === true,
      );

      const next = yield* daemons.crash();

      expect((yield* next.world.regent.show(thread.id)).attach).toMatchObject({
        status: "running",
      });
      // The channel server reconnects to the new daemon by itself, with backoff.
      yield* readOutsideDaemon(
        "the channel server reconnects, after its real-time backoff",
        next.world.regent.show(thread.id),
        (detail) => detail.attach?.adapter === true,
      );
      // The turn the user started before the crash ends, as its Stop hook reports.
      yield* tui.stop("p2", "Refactored.");
      expect(
        (yield* next.world.verbs.human.send({ to: { ref: thread.id }, body: "Next step." })).sent,
      ).toMatchObject({ outcome: "woke" });
      yield* next.world.drain();
      yield* waitOutsideDaemon(
        "the channel server pushes the Message to Claude Code",
        () => channel.pushes.length === 1,
      );
      expect(channel.pushes[0]!.content).toContain("Next step.");
      expect(next.fake.processes).toEqual([]);
    }).pipe(Effect.scoped),
  );

  // #553: a restart mid-turn left a delivery the turn took in `delivering`, and every later
  // Message pending behind it.
  it.effect(
    "settles a delivery in flight when the turn that took it in ends, and holds the rest until then",
    () =>
      Effect.gen(function* () {
        const { daemons, thread, tui, env } = yield* attachedClaude(true);
        const channel = yield* startChannel(env);
        yield* readOutsideDaemon(
          "the channel server registers as the Thread's adapter",
          daemons.first.world.regent.show(thread.id),
          (detail) => detail.attach?.adapter === true,
        );
        yield* tui.stop("p2", "Refactored.");
        yield* daemons.first.world.drain();
        // The push reaches the idle TUI just as the user starts a turn, which takes it in.
        yield* daemons.first.world.verbs.human.send({
          to: { ref: thread.id },
          body: "Check the build.",
        });
        yield* daemons.first.world.drain();
        yield* waitOutsideDaemon(
          "the channel server pushes the Message to Claude Code",
          () => channel.pushes.length === 1,
        );
        yield* tui.prompt("p3", "Now add tests.");
        yield* tui.absorbed(channelPrompt(channel.pushes[0]!));
        const queued = yield* daemons.first.world.verbs.human.send({
          to: { ref: thread.id },
          body: "Then the docs.",
        });
        expect(queued.sent).toMatchObject({ outcome: "queued" });

        const next = yield* daemons.stop();
        yield* readOutsideDaemon(
          "the channel server reconnects, after its real-time backoff",
          next.world.regent.show(thread.id),
          (detail) => detail.attach?.adapter === true,
        );
        yield* next.world.drain();
        const message = (body: string) =>
          next.world.regent
            .show(thread.id)
            .pipe(
              Effect.map((detail) =>
                detail.recentMessages.find((candidate) => candidate.body === body),
              ),
            );
        // The turn still runs, so the reconnect pushes nothing into it.
        expect(channel.pushes).toHaveLength(1);
        expect(yield* message("Then the docs.")).toMatchObject({ status: "pending" });

        yield* tui.stop("p3", "Added.");
        yield* next.world.drain();
        expect(yield* message("Check the build.")).toMatchObject({ status: "delivered" });
        yield* waitOutsideDaemon(
          "the channel server pushes the next Message to Claude Code",
          () => channel.pushes.length === 2,
        );
        expect(channel.pushes[1]!.content).toContain("Then the docs.");
      }).pipe(Effect.scoped),
  );

  // #560: the hook script gives up when the socket is gone, so the turn stayed open, and every
  // Message waited for the user's next prompt to cut it.
  it.effect(
    "ends a turn whose Stop fired while the daemon was down, as its transcript shows, and sends what waited",
    () =>
      Effect.gen(function* () {
        const { daemons, thread, tui, env } = yield* attachedClaude(true);
        const channel = yield* startChannel(env);
        yield* readOutsideDaemon(
          "the channel server registers as the Thread's adapter",
          daemons.first.world.regent.show(thread.id),
          (detail) => detail.attach?.adapter === true,
        );
        const queued = yield* daemons.first.world.verbs.human.send({
          to: { ref: thread.id },
          body: "Then the docs.",
        });
        expect(queued.sent).toMatchObject({ outcome: "queued" });

        // The turn ends while the daemon is down: its Stop hook finds no socket.
        const next = yield* daemons.stop({}, tui.stopHook("p2", "Refactored."));
        yield* readOutsideDaemon(
          "the channel server reconnects, after its real-time backoff",
          next.world.regent.show(thread.id),
          (detail) => detail.attach?.adapter === true,
        );
        yield* next.world.drain();
        // Claude Code writes the turn-end rows once its Stop hooks have run, after the restart's
        // first read of the transcript.
        expect((yield* next.world.regent.show(thread.id)).recentTurns[0]).toMatchObject({
          status: "open",
        });
        expect(channel.pushes).toEqual([]);
        yield* tui.turnEndRows;
        yield* next.world.drain({ advance: true });

        yield* waitOutsideDaemon(
          "the channel server pushes the waiting Message to Claude Code",
          () => channel.pushes.length === 1,
        );
        expect(channel.pushes[0]!.content).toContain("Then the docs.");
        expect((yield* next.world.regent.show(thread.id)).recentTurns[0]).toMatchObject({
          origin: "human",
          status: "completed",
          finalText: "Refactored.",
        });
      }).pipe(Effect.scoped),
  );

  // #560: the send was recorded, and the daemon died before the push, so the delivery stayed sent
  // and held every later Message until a detach settled it.
  it.effect("sends again a delivery recorded sent whose push the crash cut", () =>
    Effect.gen(function* () {
      const sends = failingSends();
      const { daemons, thread, tui, env } = yield* attachedClaude(true, {
        instrument: sends.instrument,
        // The verdict comes from the transcript the test writes.
        settle: () => undefined,
      });
      const channel = yield* startChannel(env);
      yield* readOutsideDaemon(
        "the channel server registers as the Thread's adapter",
        daemons.first.world.regent.show(thread.id),
        (detail) => detail.attach?.adapter === true,
      );
      yield* tui.stop("p2", "Refactored.");
      yield* daemons.first.world.drain();
      // The daemon dies as the send commits, before the push.
      let image: Effect.Success<ReturnType<typeof crashImage>> | undefined;
      sends.failNext(
        crashImage(daemons.first.world.stateDir).pipe(
          Effect.map((taken) => {
            image = taken;
          }),
        ),
      );
      yield* daemons.first.world.verbs.human.send({
        to: { ref: thread.id },
        body: "Check the build.",
      });
      yield* daemons.first.world.drain();
      expect(channel.pushes).toEqual([]);

      const next = yield* daemons.crashedAt(image!);
      const message = () =>
        next.world.regent
          .show(thread.id)
          .pipe(
            Effect.map((detail) =>
              detail.recentMessages.find((candidate) => candidate.body === "Check the build."),
            ),
          );
      yield* readOutsideDaemon(
        "the channel server reconnects, after its real-time backoff",
        next.world.regent.show(thread.id),
        (detail) => detail.attach?.adapter === true,
      );
      yield* next.world.drain();

      yield* waitOutsideDaemon(
        "the channel server pushes the Message again to Claude Code",
        () => channel.pushes.length === 1,
      );
      expect(channel.pushes[0]!.content).toContain("Check the build.");
      yield* tui.prompt("p3", channelPrompt(channel.pushes[0]!), "peer");
      yield* next.world.drain();
      expect(yield* message()).toMatchObject({ status: "delivered" });
    }).pipe(Effect.scoped),
  );

  // #633: the adapter's go-live delivered despite a delivery under way, so B went out while A,
  // handed to the TUI before the restart, was unsettled.
  it.effect(
    "holds what waits from a reconnected adapter until the restart's check settles what the TUI was handed",
    () =>
      Effect.gen(function* () {
        const { daemons, thread, tui, env } = yield* attachedClaude(true, {
          // The verdict comes from the transcript the test writes.
          settle: () => undefined,
        });
        const channel = yield* startChannel(env);
        yield* readOutsideDaemon(
          "the channel server registers as the Thread's adapter",
          daemons.first.world.regent.show(thread.id),
          (detail) => detail.attach?.adapter === true,
        );
        yield* tui.stop("p2", "Refactored.");
        yield* daemons.first.world.drain();
        // A reaches the idle TUI, which starts no turn before the restart.
        yield* daemons.first.world.verbs.human.send({
          to: { ref: thread.id },
          body: "Check the build.",
        });
        yield* daemons.first.world.drain();
        yield* waitOutsideDaemon(
          "the channel server pushes A to Claude Code",
          () => channel.pushes.length === 1,
        );
        const queued = yield* daemons.first.world.verbs.human.send({
          to: { ref: thread.id },
          body: "Then the docs.",
        });
        expect(queued.sent).toMatchObject({ outcome: "queued" });

        // The restart's check of the TUI reports only once the adapter is live.
        const checking = yield* Deferred.make<void>();
        const adapterLive = yield* Deferred.make<void>();
        const next = yield* daemons.stop({
          instrument: (modules) => ({
            ...modules,
            headless: modules.headless.pipe(
              Effect.map((module) => {
                const check = module.effects![ATTACHED_CHECK_EFFECT]!;
                return {
                  ...module,
                  effects: {
                    ...module.effects,
                    [ATTACHED_CHECK_EFFECT]: {
                      ...check,
                      execute: (claimed) =>
                        Deferred.succeed(checking, undefined).pipe(
                          Effect.andThen(Deferred.await(adapterLive)),
                          // @effect-diagnostics-next-line anyUnknownInErrorContext:off -- A Module's executor may fail with anything, as the worker runs it.
                          Effect.andThen(check.execute(claimed)),
                        ),
                    },
                  },
                };
              }),
            ),
          }),
        });
        yield* readOutsideDaemon(
          "the channel server reconnects, after its real-time backoff",
          next.world.regent.show(thread.id),
          (detail) => detail.attach?.adapter === true,
        );
        yield* Deferred.await(checking);
        yield* next.world.drain({ held: 1 });
        const message = (body: string) =>
          next.world.regent
            .show(thread.id)
            .pipe(
              Effect.map((detail) =>
                detail.recentMessages.find((candidate) => candidate.body === body),
              ),
            );
        expect(yield* message("Then the docs.")).toMatchObject({ status: "pending" });
        expect(channel.pushes).toHaveLength(1);

        yield* Deferred.succeed(adapterLive, undefined);
        yield* next.world.drain();
        // A's verdict sends it again, with B behind it in the same delivery.
        yield* waitOutsideDaemon(
          "the channel server pushes A again, and B, to Claude Code",
          () => channel.pushes.length === 2,
        );
        const resent = channel.pushes[1]!.content;
        expect(resent).toMatch(/Check the build\.[\s\S]*Then the docs\./);
        yield* tui.prompt("p3", channelPrompt(channel.pushes[1]!), "peer");
        yield* next.world.drain();
        expect(yield* message("Check the build.")).toMatchObject({ status: "delivered" });
        expect(yield* message("Then the docs.")).toMatchObject({ status: "delivered" });
        expect(channel.pushes).toHaveLength(2);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "holds what the restart's check settles while the user's turn in the TUI runs, until it ends",
    () =>
      Effect.gen(function* () {
        const { daemons, thread, tui, env } = yield* attachedClaude(true, {
          // The verdict comes from the transcript the test writes.
          settle: () => undefined,
        });
        const channel = yield* startChannel(env);
        yield* readOutsideDaemon(
          "the channel server registers as the Thread's adapter",
          daemons.first.world.regent.show(thread.id),
          (detail) => detail.attach?.adapter === true,
        );
        yield* tui.stop("p2", "Refactored.");
        yield* daemons.first.world.drain();
        // A reaches the idle TUI, which starts no turn before the restart.
        yield* daemons.first.world.verbs.human.send({
          to: { ref: thread.id },
          body: "Check the build.",
        });
        yield* daemons.first.world.drain();
        yield* waitOutsideDaemon(
          "the channel server pushes A to Claude Code",
          () => channel.pushes.length === 1,
        );

        // The settle the restart's check asks for reads the record only once the user has typed
        // in the TUI.
        const settling = yield* Deferred.make<void>();
        const typed = yield* Deferred.make<void>();
        const next = yield* daemons.stop({
          instrument: (modules) => ({
            ...modules,
            headless: modules.headless.pipe(
              Effect.map((module) => {
                const settle = module.effects![SETTLE_EFFECT]!;
                return {
                  ...module,
                  effects: {
                    ...module.effects,
                    [SETTLE_EFFECT]: {
                      ...settle,
                      execute: (claimed) =>
                        Deferred.succeed(settling, undefined).pipe(
                          Effect.andThen(Deferred.await(typed)),
                          // @effect-diagnostics-next-line anyUnknownInErrorContext:off -- A Module's executor may fail with anything, as the worker runs it.
                          Effect.andThen(settle.execute(claimed)),
                        ),
                    },
                  },
                };
              }),
            ),
          }),
        });
        yield* Deferred.await(settling);
        yield* tui.prompt("p3", "Look at the logs first.");
        yield* readOutsideDaemon(
          "the channel server reconnects, after its real-time backoff",
          next.world.regent.show(thread.id),
          (detail) => detail.attach?.adapter === true,
        );
        yield* next.world.drain({ held: 1 });
        expect((yield* next.world.regent.show(thread.id)).turnState).toBe("working");

        // A's verdict puts it back, and it waits for the user's turn to end.
        yield* Deferred.succeed(typed, undefined);
        yield* next.world.drain();
        expect(
          (yield* next.world.regent.show(thread.id)).recentMessages.find(
            (message) => message.body === "Check the build.",
          ),
        ).toMatchObject({ status: "pending" });
        expect(channel.pushes).toHaveLength(1);

        yield* tui.stop("p3", "The logs are clean.");
        yield* next.world.drain();
        yield* waitOutsideDaemon(
          "the channel server pushes A again once the user's turn ends",
          () => channel.pushes.length === 2,
        );
        expect(channel.pushes[1]!.content).toMatch(/Check the build\./);
      }).pipe(Effect.scoped),
  );

  it.effect("resumes headless with a continuation when the TUI closed mid-turn meanwhile", () =>
    Effect.gen(function* () {
      const { daemons, thread } = yield* attachedClaude(false);

      const next = yield* daemons.crash();

      yield* next.world.drain();
      expect(next.fake.prompts).toHaveLength(1);
      expect(next.fake.prompts[0]).toMatch(/Continue where you left off/);
      const detail = yield* next.world.regent.show(thread.id);
      expect(detail.mode).toBe("headless");
      expect(detail.recentTurns[0]).toMatchObject({ origin: "human", status: "interrupted" });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "holds a Message the channel pushed but Claude never showed, when the user pressed Esc before it closed (#414)",
    () =>
      Effect.gen(function* () {
        const transcripts = yield* tempStateDir;
        const session = (env: Readonly<Record<string, string>>, sessionId: string) =>
          claudeSession({ env, sessionId, dir: transcripts });
        const daemons = yield* restartable({
          harness: "claude",
          transcriptOf: (sessionRef) => session({}, sessionRef).transcriptPath(),
          // The real reader reads the transcript the test writes.
          settle: () => undefined,
        });
        const { first } = daemons;
        const thread = (yield* first.world.verbs.human.create({ where: { project: "alpha" } }))
          .thread;
        yield* first.world.verbs.human.send({ to: { ref: thread.id }, body: "First task." });
        yield* first.world.drain();
        const headless = first.fake.latest;
        const hooks = session(headless.spec.env, headless.sessionRef);
        yield* headless.startTurn;
        yield* hooks.prompt("p1", "[regent: from human]\nFirst task.", undefined);
        yield* hooks.stop("p1", "Did it.");
        yield* headless.result({
          outcome: "completed",
          finalText: "Did it.",
          promptRefs: headless.promptRefs,
        });
        yield* headless.handled;
        yield* first.world.verbs.human.attach({ thread: { ref: thread.id } });
        yield* first.world.layout.opened(1);
        const wrapper = first.wrapperFor(first.world.layout.opens[0]!.request);
        yield* wrapper.ready();
        yield* wrapper.startedAs(process.pid, "Thu Jan  1 00:00:00 1970");
        const sessionId = (yield* first.world.regent.show(thread.id)).session.current as string;
        const env = { ...wrapper.env, CLAUDE_CODE_SESSION_ID: sessionId };
        const channel = yield* startChannel(env);
        yield* readOutsideDaemon(
          "the channel server registers as the Thread's adapter",
          first.world.regent.show(thread.id),
          (detail) => detail.attach?.adapter === true,
        );
        yield* first.world.verbs.human.send({ to: { ref: thread.id }, body: "Pushed, then Esc." });
        yield* first.world.drain();
        yield* waitOutsideDaemon(
          "the channel server pushes the delivery to Claude Code",
          () => channel.pushes.length === 1,
        );
        // The user's prompt took the turn first, then they pressed Esc; Claude never showed the push.
        const tui = session(env, sessionId);
        yield* tui.prompt("p2", "Refactor the parser.");
        yield* tui.escape("p2");
        yield* first.world.drain();

        const next = yield* daemons.crash();

        yield* next.world.drain({ advance: true });
        expect(next.fake.processes).toEqual([]);
        const detail = yield* next.world.regent.show(thread.id);
        expect(detail.mode).toBe("headless");
        expect(detail.turnState).toBe("cut-off");
        expect(detail.recentMessages.find((m) => m.body === "Pushed, then Esc.")).toMatchObject({
          status: "pending",
        });
      }).pipe(Effect.scoped),
  );

  it.effect(
    "leaves the Thread idle, its inbox held, when the user pressed Esc before it closed",
    () =>
      Effect.gen(function* () {
        const { daemons, thread, tui } = yield* attachedClaude(false);
        // Esc writes Claude's marker and fires no hook; the SessionEnd that follows is lost.
        yield* tui.escape("p2");

        const next = yield* daemons.crash();

        const detail = yield* next.world.regent.show(thread.id);
        expect(detail.mode).toBe("headless");
        expect(detail.attach).toBeNull();
        expect(detail.turnState).toBe("cut-off");
        // The user stopped it, so regent does not continue it (amendment 11 of #1).
        yield* next.world.drain({ advance: true });
        expect(next.fake.processes).toEqual([]);
      }).pipe(Effect.scoped),
  );
});
