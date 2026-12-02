/**
 * Crash recovery and restart (ticket #13), driven over the socket. A crash is taken as an image
 * of the database at a chosen point (`crashImage`): the first Daemon closes, and the next one
 * boots on the database as the crash left it, as t3code's restart tests run two runtimes on one
 * database file. A planned stop is the first Daemon's scope closing, as `regent daemon stop`
 * closes it.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { type AttachSetupOptions, setupAttach } from "./attachFixture.ts";
import { claudeSession, startChannel } from "./claudeSession.ts";
import { crashImage, tempStateDir } from "./harness.ts";
import { eventually, settle, waitFor } from "./probe.ts";
import type { AttentionItemView } from "../src/attention/attention.ts";

type Running = Effect.Success<ReturnType<typeof setupAttach>>;

/**
 * A first Daemon that can crash or stop, then hand over to the next on the same directories.
 * Options apply to both unless the next one says otherwise.
 */
const restartable = (options: Omit<AttachSetupOptions, "dirs"> = {}) =>
  Effect.gen(function* () {
    const dirs = { root: yield* tempStateDir, stateDir: yield* tempStateDir };
    const scope = yield* Scope.fork(yield* Effect.scope, "sequential");
    const first = yield* setupAttach({ ...options, dirs }).pipe(Scope.provide(scope));
    const boot = (next: Omit<AttachSetupOptions, "dirs">) =>
      setupAttach({ ...options, ...next, dirs });
    return {
      first,
      /**
       * The first Daemon crashes here: nothing it does after this counts. `beforeClose` lets
       * its fakes go so its scope can close.
       */
      crash: (
        next: Omit<AttachSetupOptions, "dirs"> = {},
        beforeClose: Effect.Effect<void> = Effect.void,
      ) =>
        Effect.gen(function* () {
          const image = yield* crashImage(dirs.stateDir);
          yield* beforeClose;
          yield* Scope.close(scope, Exit.void);
          yield* image.restore;
          return yield* boot(next);
        }),
      /** `regent daemon stop`, then a start. */
      stop: (next: Omit<AttachSetupOptions, "dirs"> = {}) =>
        Effect.gen(function* () {
          yield* Scope.close(scope, Exit.void);
          return yield* boot(next);
        }),
    };
  });

/** A Thread whose Headless turn is running. */
const midTurn = (daemon: Running, body = "Long job.") =>
  Effect.gen(function* () {
    const thread = (yield* daemon.verbs.ben.create({ where: { project: "alpha" } })).thread;
    yield* daemon.verbs.ben.send({ to: { ref: thread.id }, body: body });
    yield* waitFor(() => daemon.fake.prompts.length > 0);
    const process = daemon.fake.latest;
    yield* process.startTurn;
    yield* eventually(
      daemon.regent.show(thread.id),
      (detail) => detail.recentTurns[0]?.status === "open",
    );
    return { thread, process };
  });

const openKinds = (items: ReadonlyArray<AttentionItemView>) =>
  items.map((item) => item.kind).sort();

describe("a Daemon that crashed", () => {
  it.effect(
    "ends a Codex Attach, whose TUI lost the app-server it shared, and stays Headless",
    () =>
      Effect.gen(function* () {
        const daemons = yield* restartable({ harness: "codex" });
        const { layout, regent, verbs, idleThread, wrapperFor } = daemons.first;
        const { thread } = yield* idleThread;
        yield* verbs.ben.attach({ thread: { ref: thread.id } });
        yield* waitFor(() => layout.opens.length === 1);
        const wrapper = wrapperFor(layout.opens[0]!.request);
        yield* wrapper.ready();
        yield* wrapper.started;
        yield* eventually(regent.show(thread.id), (detail) => detail.attach?.status === "running");

        const next = yield* daemons.crash();

        const detail = yield* eventually(
          next.regent.show(thread.id),
          (detail) => detail.attach === null,
        );
        expect(detail).toMatchObject({ mode: "headless", lease: null });
        yield* next.verbs.ben.send({ to: { ref: thread.id }, body: "After the crash." });
        yield* waitFor(() => next.fake.prompts.length === 1);
      }).pipe(Effect.scoped),
  );

  it.effect("continues a Headless turn it cut, in a new process on the same session", () =>
    Effect.gen(function* () {
      const daemons = yield* restartable();
      const { thread, process } = yield* midTurn(daemons.first);

      const next = yield* daemons.crash();

      yield* waitFor(() => next.fake.prompts.length === 1);
      expect(next.fake.latest.spec.sessionRef).toBe(process.sessionRef);
      expect(next.fake.prompts[0]).toContain("the regent Daemon ended unexpectedly");
      expect(next.fake.prompts[0]).toContain("Continue where you left off.");
      yield* next.fake.latest.startTurn;
      const detail = yield* eventually(
        next.regent.show(thread.id),
        (detail) => detail.recentTurns.length === 2,
      );
      expect(detail.recentTurns.map((turn) => [turn.origin, turn.status])).toEqual([
        ["continuation", "open"],
        ["regent", "interrupted"],
      ]);
      // A crash's Continuation spends a Wake (#1, story 7).
      expect(detail.wakeBudgetLeft).toBe(detail.wakeBudget - 1);
    }).pipe(Effect.scoped),
  );

  it.effect("delivers a Message whose delivery it committed but never ran, exactly once", () =>
    Effect.gen(function* () {
      const daemons = yield* restartable({ holdStarts: true });
      const { thread } = yield* daemons.first.verbs.ben.create({ where: { project: "alpha" } });
      expect(
        (yield* daemons.first.verbs.ben.send({ to: { ref: thread.id }, body: "Do the thing." }))
          .sent,
      ).toMatchObject({
        outcome: "woke",
      });
      // The deliver effect is running: it waits for the Headless process to start.
      yield* waitFor(() => daemons.first.fake.startsWaiting === 1);

      const next = yield* daemons.crash({ holdStarts: false }, daemons.first.fake.releaseStarts);

      yield* waitFor(() => next.fake.prompts.length === 1);
      expect(next.fake.prompts[0]).toContain("Do the thing.");
      yield* next.fake.latest.startTurn;
      yield* next.fake.latest.endTurn("completed", "Done.");
      yield* next.fake.latest.handled;
      const detail = yield* next.regent.show(thread.id);
      expect(detail.turnState).toBe("idle");
      expect(detail.recentMessages).toMatchObject([{ body: "Do the thing.", status: "delivered" }]);
      yield* settle;
      expect(next.fake.prompts).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "mid-handoff, abandons the Attach, keeps the Thread Headless, and continues its turn",
    () =>
      Effect.gen(function* () {
        const daemons = yield* restartable();
        const { thread, process } = yield* midTurn(daemons.first);
        expect(
          (yield* daemons.first.verbs.ben.attach({ thread: { ref: thread.id } })).attached,
        ).toMatchObject({
          outcome: "attaching",
          midTurn: true,
        });
        // The handoff waits for the turn's next tool boundary.
        yield* eventually(
          daemons.first.regent.show(thread.id),
          (detail) => detail.attach?.status === "handoff",
        );

        const next = yield* daemons.crash();

        yield* waitFor(() => next.fake.prompts.length === 1);
        expect(next.fake.latest.spec.sessionRef).toBe(process.sessionRef);
        expect(next.fake.prompts[0]).toContain("Continue where you left off.");
        expect(next.layout.opens).toEqual([]);
        const detail = yield* next.regent.show(thread.id);
        expect(detail.attach).toBeNull();
        expect(detail.lease).toMatchObject({ holder: "headless", pid: next.fake.latest.pid });
      }).pipe(Effect.scoped),
  );

  it.effect(
    "keeps an Attached Thread whose TUI still runs Attached, and its Adapter reconnects",
    () =>
      Effect.gen(function* () {
        const daemons = yield* restartable();
        const { thread } = yield* daemons.first.idleThread;
        const { pi } = yield* daemons.first.attachRunning(thread.id);

        const next = yield* daemons.crash();

        const detail = yield* next.regent.show(thread.id);
        expect(detail.attach).toMatchObject({ status: "running" });
        expect(detail.lease).toMatchObject({ holder: "attached", pid: process.pid });
        // The TUI's pi extension reconnects to the new Daemon by itself, with backoff.
        yield* eventually(next.regent.show(thread.id), (detail) => detail.attach?.adapter === true);
        expect(
          (yield* next.verbs.ben.send({ to: { ref: thread.id }, body: "Through the TUI." })).sent,
        ).toMatchObject({
          outcome: "woke",
        });
        yield* waitFor(() => pi.sent.length === 1);
        expect(pi.sent[0]!.content).toContain("Through the TUI.");
        expect(next.fake.processes).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it.effect("Detaches a Thread whose TUI pid now belongs to another process", () =>
    Effect.gen(function* () {
      const daemons = yield* restartable();
      const { thread, process: headless } = yield* daemons.first.idleThread;
      const before = daemons.first.layout.opens.length;
      yield* daemons.first.verbs.ben.attach({ thread: { ref: thread.id } });
      yield* waitFor(() => daemons.first.layout.opens.length > before);
      const wrapper = daemons.first.wrapperFor(daemons.first.layout.opens.at(-1)!.request);
      yield* wrapper.ready();
      // A live pid with another start time: the TUI is gone and the pid was reused.
      yield* wrapper.startedAs(process.pid, "Thu Jan  1 00:00:00 1970");

      const next = yield* daemons.crash();

      const detail = yield* next.regent.show(thread.id);
      expect(detail.attach).toBeNull();
      expect(detail.lease).toBeNull();
      expect(
        (yield* next.verbs.ben.send({ to: { ref: thread.id }, body: "Back to Headless." })).sent,
      ).toMatchObject({
        outcome: "woke",
      });
      yield* waitFor(() => next.fake.prompts.length === 1);
      expect(next.fake.latest.spec.sessionRef).toBe(headless.sessionRef);
    }).pipe(Effect.scoped),
  );

  it.effect("stops a Headless process that outlived it before resuming the session", () =>
    Effect.gen(function* () {
      const daemons = yield* restartable({ realProcesses: true });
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

      const next = yield* daemons.crash({ realProcesses: false });
      // Recovery is over before the Daemon answers, and the survivor is gone by then.
      expect(alive()).toBe(false);
      yield* waitFor(() => next.fake.prompts.length === 1);
      expect(next.fake.latest.spec.sessionRef).toBe(survivor.sessionRef);
    }).pipe(Effect.scoped),
  );

  it.effect("does not continue a turn whose Approval the crash orphaned", () =>
    Effect.gen(function* () {
      const daemons = yield* restartable();
      const { thread, process } = yield* midTurn(daemons.first);
      yield* process.requestApproval({ requestId: "toolu_1" });
      yield* eventually(
        daemons.first.regent.show(thread.id),
        (detail) => detail.turnState === "blocked-on-approval",
      );

      const next = yield* daemons.crash();

      expect(openKinds(yield* next.regent.attention)).toEqual(["approval-expired"]);
      yield* settle;
      expect(next.fake.processes).toEqual([]);
      expect((yield* next.regent.show(thread.id)).turnState).toBe("cut-off");
    }).pipe(Effect.scoped),
  );
});

describe("a planned restart", () => {
  it.effect("resends a prompt the stopped process had accepted but not started", () =>
    Effect.gen(function* () {
      const daemons = yield* restartable();
      const { thread } = yield* daemons.first.verbs.ben.create({ where: { project: "alpha" } });
      yield* daemons.first.verbs.ben.send({ to: { ref: thread.id }, body: "Not started yet." });
      yield* waitFor(() => daemons.first.fake.prompts.length === 1);
      yield* eventually(
        daemons.first.regent.show(thread.id),
        (detail) => detail.recentMessages[0]?.status === "delivering",
      );

      const next = yield* daemons.stop();

      yield* waitFor(() => next.fake.prompts.length === 1);
      expect(next.fake.prompts[0]).toContain("Not started yet.");
      expect(next.fake.prompts[0]).not.toContain("Continue where you left off.");
    }).pipe(Effect.scoped),
  );

  // The Wake-spend check reads the Continuation's delivery before the turn's start is staged,
  // which marks it done (#286).
  it.effect("charges no Wake when the Continuation's turn starts", () =>
    Effect.gen(function* () {
      const daemons = yield* restartable();
      const { thread } = yield* midTurn(daemons.first);
      const before = yield* daemons.first.regent.show(thread.id);
      expect(before.wakeBudgetLeft).toBe(before.wakeBudget);

      const next = yield* daemons.stop();

      yield* waitFor(() => next.fake.prompts.length === 1);
      expect(next.fake.prompts[0]).toContain("regent was restarted");
      yield* next.fake.latest.startTurn;
      const after = yield* eventually(
        next.regent.show(thread.id),
        (detail) =>
          detail.recentTurns[0]?.origin === "continuation" && detail.turnState === "working",
      );
      expect(after.wakeBudgetLeft).toBe(before.wakeBudget);
    }).pipe(Effect.scoped),
  );
});

describe("the crash-loop cap", () => {
  /** The Thread's process dies mid-turn; regent continues it in a new one. */
  const dies = (daemon: Running) =>
    Effect.gen(function* () {
      const count = daemon.fake.processes.length;
      yield* daemon.fake.latest.exit(1);
      yield* waitFor(
        () => daemon.fake.processes.length === count + 1 && daemon.fake.latest.prompts.length > 0,
      );
      yield* daemon.fake.latest.startTurn;
      const continued = daemon.fake.latest;
      yield* eventually(
        daemon.regent.show(continued.spec.threadId),
        (detail) =>
          detail.recentTurns[0]?.origin === "continuation" &&
          detail.recentTurns[0]?.status === "open",
      );
    });

  it.effect(
    "continues 3 times within 5 minutes, then stops the Thread and tells Ben, and his Message restarts it",
    () =>
      Effect.gen(function* () {
        const daemon = yield* setupAttach();
        const { thread } = yield* midTurn(daemon);
        for (let i = 0; i < 3; i++) yield* dies(daemon);
        expect(daemon.fake.processes).toHaveLength(4);

        yield* daemon.fake.latest.exit(1);
        const items = yield* eventually(daemon.regent.attention, (items) => items.length === 1);
        expect(items[0]).toMatchObject({
          kind: "crash-loop",
          summary: expect.stringContaining("lost its process 4 times within 5 minutes"),
        });
        yield* settle;
        expect(daemon.fake.processes).toHaveLength(4);
        expect((yield* daemon.regent.show(thread.id)).turnState).toBe("cut-off");

        expect(
          (yield* daemon.verbs.ben.send({ to: { ref: thread.id }, body: "Try again." })).sent,
        ).toMatchObject({
          outcome: "woke",
        });
        yield* waitFor(
          () => daemon.fake.processes.length === 5 && daemon.fake.latest.prompts.length === 1,
        );
        expect(daemon.fake.latest.prompts[0]).toContain("Try again.");
        expect(yield* daemon.regent.attention).toEqual([]);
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
      expect(yield* daemon.regent.attention).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("does not count a planned restart, which continues the turn for free", () =>
    Effect.gen(function* () {
      const daemons = yield* restartable();
      const { thread } = yield* midTurn(daemons.first);
      for (let i = 0; i < 3; i++) yield* dies(daemons.first);
      const before = yield* daemons.first.regent.show(thread.id);
      expect(before.wakeBudgetLeft).toBe(before.wakeBudget - 3);

      const next = yield* daemons.stop();

      yield* waitFor(() => next.fake.prompts.length === 1);
      expect(next.fake.prompts[0]).toContain("regent was restarted");
      yield* next.fake.latest.startTurn;
      const after = yield* eventually(
        next.regent.show(thread.id),
        (detail) => detail.turnState === "working",
      );
      expect(after.wakeBudgetLeft).toBe(before.wakeBudgetLeft);
      // The stop recorded the turn it cut as cut off.
      expect(after.recentTurns[1]).toMatchObject({ origin: "continuation", status: "interrupted" });
      expect(yield* next.regent.attention).toEqual([]);
    }).pipe(Effect.scoped),
  );
});

describe("the transcript-tip check on resume", () => {
  /** A Thread whose idle process exited, so the next Message resumes its session. */
  const leftIdle = (daemon: Running) =>
    Effect.gen(function* () {
      const { thread, process } = yield* daemon.idleThread;
      yield* process.exit(0);
      yield* eventually(daemon.regent.show(thread.id), (detail) => detail.lease === null);
      return { thread, process };
    });

  it.effect("raises an Attention item when the session was written after regent let it go", () =>
    Effect.gen(function* () {
      const daemon = yield* setupAttach();
      const { thread, process } = yield* leftIdle(daemon);
      daemon.setTranscriptTip(process.sessionRef, (yield* Clock.currentTimeMillis) + 60_000);

      yield* daemon.verbs.ben.send({ to: { ref: thread.id }, body: "Carry on." });

      const items = yield* eventually(daemon.regent.attention, (items) => items.length === 1);
      expect(items[0]).toMatchObject({
        kind: "session-diverged",
        summary: expect.stringContaining(process.sessionRef),
      });
      // It resumes anyway: the check is defence in depth.
      yield* waitFor(() => daemon.fake.prompts.length === 2);
      expect(daemon.fake.latest.spec.sessionRef).toBe(process.sessionRef);
    }).pipe(Effect.scoped),
  );

  it.effect("catches a session written while a crashed Daemon was down", () =>
    Effect.gen(function* () {
      const daemons = yield* restartable();
      const { thread, process } = yield* daemons.first.idleThread;
      const lastSeen = yield* Clock.currentTimeMillis;
      // The Daemon crashes with the idle process holding the Lease. Ben runs `claude --resume`
      // on the session during the outage, and regent restarts a minute later.
      yield* TestClock.adjust("1 minute");
      const next = yield* daemons.crash();
      next.setTranscriptTip(process.sessionRef, lastSeen + 30_000);

      yield* next.verbs.ben.send({ to: { ref: thread.id }, body: "Carry on." });

      const items = yield* eventually(next.regent.attention, (items) => items.length === 1);
      expect(items[0]).toMatchObject({ kind: "session-diverged" });
    }).pipe(Effect.scoped),
  );

  it.effect("stays quiet about the cut turn's own prompt, written just after its start", () =>
    Effect.gen(function* () {
      const daemons = yield* restartable();
      const { thread, process } = yield* midTurn(daemons.first);
      // The Harness writes a turn's prompt row a few milliseconds after regent records the
      // turn's start (pi: after `agent_start`; Claude: after `UserPromptSubmit`).
      const promptWritten = (yield* Clock.currentTimeMillis) + 3;
      yield* TestClock.adjust("1 minute");

      const next = yield* daemons.crash({
        transcriptTips: { [process.sessionRef]: promptWritten },
      });

      yield* waitFor(() => next.fake.prompts.length === 1);
      expect(next.fake.prompts[0]).toContain("Continue where you left off.");
      expect((yield* next.regent.show(thread.id)).lease).not.toBeNull();
      expect(yield* next.regent.attention).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("stays quiet when the transcript ends before regent let go", () =>
    Effect.gen(function* () {
      const daemon = yield* setupAttach();
      const { thread, process } = yield* leftIdle(daemon);
      daemon.setTranscriptTip(process.sessionRef, (yield* Clock.currentTimeMillis) - 1);

      yield* daemon.verbs.ben.send({ to: { ref: thread.id }, body: "Carry on." });

      yield* waitFor(() => daemon.fake.prompts.length === 2);
      expect(yield* daemon.regent.attention).toEqual([]);
    }).pipe(Effect.scoped),
  );
});

describe("an Attached Claude TUI across a Daemon crash", () => {
  /**
   * A Claude Thread Attached in a TUI whose turn Ben started. `tuiAlive`: the wrapper reports
   * a TUI that is running; otherwise one whose pid was reused, as a TUI that closed while the
   * Daemon was down leaves it.
   */
  const attachedClaude = (tuiAlive: boolean) =>
    Effect.gen(function* () {
      const transcripts = yield* tempStateDir;
      const session = (env: Readonly<Record<string, string>>, sessionId: string) =>
        claudeSession({ env, sessionId, dir: transcripts });
      const daemons = yield* restartable({
        harness: "claude",
        transcriptOf: (sessionRef) => session({}, sessionRef).transcriptPath(),
      });
      const { first } = daemons;
      // A first Headless turn, reported by the session's hooks.
      const thread = (yield* first.verbs.ben.create({ where: { project: "alpha" } })).thread;
      yield* first.verbs.ben.send({ to: { ref: thread.id }, body: "First task." });
      yield* waitFor(() => first.fake.processes.length === 1);
      const headless = first.fake.latest;
      const hooks = session(headless.spec.env, headless.sessionRef);
      yield* headless.startTurn;
      yield* hooks.prompt("p1", "[regent: from ben]\nFirst task.", undefined);
      yield* hooks.stop("p1", "Did it.");
      yield* headless.result({
        outcome: "completed",
        finalText: "Did it.",
        promptRefs: headless.promptRefs,
      });
      yield* headless.handled;
      yield* first.verbs.ben.attach({ thread: { ref: thread.id } });
      yield* waitFor(() => first.layout.opens.length === 1);
      const wrapper = first.wrapperFor(first.layout.opens[0]!.request);
      yield* wrapper.ready();
      if (tuiAlive) yield* wrapper.started;
      else yield* wrapper.startedAs(process.pid, "Thu Jan  1 00:00:00 1970");
      const sessionId = (yield* first.regent.show(thread.id)).session.current as string;
      const env = { ...wrapper.env, CLAUDE_CODE_SESSION_ID: sessionId };
      const tui = session(env, sessionId);
      yield* tui.prompt("p2", "Refactor the parser.");
      yield* eventually(first.regent.show(thread.id), (detail) => detail.turnState === "working");
      return { daemons, thread, tui, env };
    });

  it.effect("stays Attached when the TUI still runs, and its channel reconnects", () =>
    Effect.gen(function* () {
      const { daemons, thread, tui, env } = yield* attachedClaude(true);
      const channel = yield* startChannel(env);
      yield* eventually(
        daemons.first.regent.show(thread.id),
        (detail) => detail.attach?.adapter === true,
      );

      const next = yield* daemons.crash();

      expect((yield* next.regent.show(thread.id)).attach).toMatchObject({ status: "running" });
      // The channel server reconnects to the new Daemon by itself, with backoff.
      yield* eventually(next.regent.show(thread.id), (detail) => detail.attach?.adapter === true);
      // The turn Ben started before the crash ends, as its Stop hook reports.
      yield* tui.stop("p2", "Refactored.");
      expect(
        (yield* next.verbs.ben.send({ to: { ref: thread.id }, body: "Next step." })).sent,
      ).toMatchObject({ outcome: "woke" });
      yield* waitFor(() => channel.pushes.length === 1);
      expect(channel.pushes[0]!.content).toContain("Next step.");
      expect(next.fake.processes).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("resumes Headless with a Continuation when the TUI closed mid-turn meanwhile", () =>
    Effect.gen(function* () {
      const { daemons, thread } = yield* attachedClaude(false);

      const next = yield* daemons.crash();

      yield* waitFor(() => next.fake.prompts.length === 1);
      expect(next.fake.prompts[0]).toMatch(/Continue where you left off/);
      const detail = yield* next.regent.show(thread.id);
      expect(detail.mode).toBe("headless");
      expect(detail.recentTurns[0]).toMatchObject({ origin: "ben", status: "interrupted" });
    }).pipe(Effect.scoped),
  );

  it.effect("leaves the Thread idle, its Inbox held, when Ben pressed Esc before it closed", () =>
    Effect.gen(function* () {
      const { daemons, thread, tui } = yield* attachedClaude(false);
      // Esc writes Claude's marker and fires no hook; the SessionEnd that follows is lost.
      yield* tui.escape("p2");

      const next = yield* daemons.crash();

      const detail = yield* next.regent.show(thread.id);
      expect(detail.mode).toBe("headless");
      expect(detail.attach).toBeNull();
      expect(detail.turnState).toBe("cut-off");
      // Ben stopped it, so regent does not continue it (amendment 11 of #1).
      yield* settle;
      expect(next.fake.processes).toEqual([]);
    }).pipe(Effect.scoped),
  );
});
