/**
 * Headless pi Threads and Messages that wake (ticket #4), driven over the Daemon socket as the
 * CLI drives it, with a fake pi Driver standing in for `pi --mode rpc`.
 */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Fixtures write real config, Project, and log files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type * as Duration from "effect/Duration";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import {
  CommandRejected,
  DaemonEngine,
  type EngineHandle,
  type ModuleFactory,
} from "../src/engine/Module.ts";
import { makeHarnessRegistry } from "../src/harness/HarnessRegistry.ts";
import { makeHeadlessModule } from "../src/headless/HeadlessModule.ts";
import { makeThreadsModule } from "../src/threads/ThreadsModule.ts";
import { type FakeDriverOptions, makeFakeDriver } from "./fakeDriver.ts";
import { unusedHiddenTui } from "./fakeHiddenTui.ts";
import { afterCommit, bootDaemon, connect, tempStateDir } from "./harness.ts";
import { settle, waitFor } from "./probe.ts";

const MODEL = "openai-codex/gpt-6.2-sol";

interface Fixture {
  readonly root: string;
  readonly configDir: string;
  readonly alpha: string;
}

const makeFixture: Effect.Effect<Fixture, never, Scope.Scope> = Effect.gen(function* () {
  const root = yield* tempStateDir;
  const configDir = NodePath.join(root, "config");
  const alpha = NodePath.join(root, "alpha");
  NodeFS.mkdirSync(alpha, { recursive: true });
  NodeFS.mkdirSync(NodePath.join(configDir, "projects"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(configDir, "projects", "alpha.toml"),
    `root = "${alpha}"\n[defaults]\nharness = "pi"\nmodel = "${MODEL}"\n`,
  );
  return { root, configDir, alpha };
});

let counter = 0;
const nextId = () => `cmd-${++counter}`;

const boot = (
  fixture: Fixture,
  stateDir: string,
  options: FakeDriverOptions = {},
  extraModules: ReadonlyArray<ModuleFactory> = [],
  /** Wraps the engine the Headless module reports to, to act at a report's commit. */
  wrapEngine: (engine: EngineHandle) => EngineHandle = (engine) => engine,
) =>
  Effect.gen(function* () {
    const fake = makeFakeDriver(options);
    const daemon = yield* bootDaemon({
      stateDir,
      modules: [
        makeThreadsModule({ configDir: fixture.configDir }),
        makeHeadlessModule({
          configDir: fixture.configDir,
          harnesses: makeHarnessRegistry({ drivers: { pi: fake.driver } }),
          hiddenTui: unusedHiddenTui,
        }).pipe(Effect.updateService(DaemonEngine, wrapEngine)),
        ...extraModules,
      ],
    });
    const client = yield* connect(daemon.socketPath);
    const dispatch = (type: string, payload: unknown, threadId?: string) =>
      client
        .dispatch({
          commandId: nextId(),
          type,
          ...(threadId === undefined ? {} : { threadId }),
          payload,
        })
        .pipe(
          Effect.map((reply) => ("error" in (reply as object) ? reply : (reply as any).result)),
        );
    const regent = {
      create: (payload: Record<string, unknown> = {}) =>
        dispatch("thread.create", { cwd: fixture.alpha, ...payload }).pipe(
          Effect.map((view) => view as { id: string; name: string }),
        ),
      send: (threadId: string, body: string, mode?: string) =>
        dispatch(
          "message.send",
          { body, ...(mode === undefined ? {} : { deliveryMode: mode }) },
          threadId,
        ),
      archive: (threadId: string) => dispatch("thread.archive", {}, threadId),
      show: (threadId: string) =>
        client
          .call({ type: "query", name: "thread.show", input: { ref: threadId } })
          .pipe(Effect.map((detail) => detail as any)),
      peek: (threadId: string) => client.subscribe("thread.peek", { threadId }),
    };
    return { fake, regent };
  });

const setup = (
  options: FakeDriverOptions = {},
  extraModules: ReadonlyArray<ModuleFactory> = [],
  wrapEngine?: (engine: EngineHandle) => EngineHandle,
) =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    return {
      fixture,
      ...(yield* boot(fixture, yield* tempStateDir, options, extraModules, wrapEngine)),
    };
  });

const realNow = TestClock.withLive(Clock.currentTimeMillis);
const realPause = TestClock.withLive(Effect.sleep("5 millis"));

/** Polls an effect until its value passes `check`, optionally moving the TestClock each time. */
const eventually = <A, E>(
  read: Effect.Effect<A, E>,
  check: (value: A) => boolean,
  options: { readonly advance?: Duration.Input } = {},
) =>
  Effect.gen(function* () {
    const deadline = (yield* realNow) + 5_000;
    while (true) {
      const value = yield* read;
      if (check(value)) return value;
      if ((yield* realNow) > deadline) {
        return yield* Effect.die(
          new Error(`eventually timed out; last value ${JSON.stringify(value)}`),
        );
      }
      yield* realPause;
      if (options.advance !== undefined) yield* TestClock.adjust(options.advance);
    }
  });

describe("a Headless pi Thread", () => {
  it.effect("is created with a first Message and runs its first turn Headless", () =>
    Effect.gen(function* () {
      const { fixture, fake, regent } = yield* setup();
      const thread = yield* regent.create();

      const sent = yield* regent.send(thread.id, "Say hello.");
      expect(sent).toMatchObject({ outcome: "woke" });

      yield* waitFor(() => fake.processes.length === 1 && fake.latest.prompts.length === 1);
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
      yield* eventually(regent.show(thread.id), (detail) => detail.turnState === "working");
      yield* process.endTurn("completed", "Hello, Ben.");
      const detail = yield* eventually(
        regent.show(thread.id),
        (detail) => detail.recentTurns[0]?.status === "completed",
      );

      expect(detail).toMatchObject({
        turnState: "idle",
        inboxCount: 0,
        session: { current: process.sessionRef, superseded: [] },
        lease: { holder: "headless", pid: process.pid },
      });
      expect(detail.recentTurns).toMatchObject([
        { origin: "regent", status: "completed", finalText: "Hello, Ben." },
      ]);
      expect(detail.recentMessages).toMatchObject([
        { sender: "ben", body: "Say hello.", outcome: "woke", status: "delivered" },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("queues Messages to a busy Thread and delivers them together, in order", () =>
    Effect.gen(function* () {
      const { fake, regent } = yield* setup();
      const thread = yield* regent.create();
      yield* regent.send(thread.id, "First task.");
      yield* waitFor(() => fake.prompts.length === 1);
      yield* fake.latest.startTurn;
      yield* fake.latest.handled;

      const second = yield* regent.send(thread.id, "Second.");
      const third = yield* regent.send(thread.id, "Third.");

      expect(second).toMatchObject({ outcome: "queued" });
      expect(third).toMatchObject({ outcome: "queued" });
      yield* settle;
      expect(fake.prompts).toHaveLength(1);
      expect(yield* regent.show(thread.id)).toMatchObject({ inboxCount: 2, turnState: "working" });

      yield* fake.latest.endTurn();
      yield* waitFor(() => fake.prompts.length === 2);
      expect(fake.processes).toHaveLength(1);
      expect(fake.prompts[1]).toMatch(/\[1\] From ben:\nSecond\.\n\n\[2\] From ben:\nThird\./);

      yield* fake.latest.startTurn;
      yield* fake.latest.endTurn();
      const detail = yield* eventually(
        regent.show(thread.id),
        (detail) => detail.recentTurns.length === 2 && detail.turnState === "idle",
      );
      expect(detail.inboxCount).toBe(0);
      expect(
        detail.recentMessages.map((message: any) => [
          message.body,
          message.outcome,
          message.status,
        ]),
      ).toEqual([
        ["Third.", "queued", "delivered"],
        ["Second.", "queued", "delivered"],
        ["First task.", "woke", "delivered"],
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("reuses the warm process for a Message sent before the idle timeout", () =>
    Effect.gen(function* () {
      const { fake, regent } = yield* setup();
      const thread = yield* regent.create();
      yield* regent.send(thread.id, "One.");
      yield* waitFor(() => fake.prompts.length === 1);
      yield* fake.latest.startTurn;
      yield* fake.latest.endTurn();
      yield* fake.latest.handled;

      yield* TestClock.adjust("100 seconds");
      expect(yield* regent.send(thread.id, "Two.")).toMatchObject({ outcome: "woke" });
      yield* waitFor(() => fake.prompts.length === 2);

      expect(fake.processes).toHaveLength(1);
      expect(fake.latest.stopRequested).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "exits after the idle timeout, releases the Lease only on exit, and resumes the same session",
    () =>
      Effect.gen(function* () {
        const { fake, regent } = yield* setup({ holdStops: true });
        const thread = yield* regent.create();
        yield* regent.send(thread.id, "Work.");
        yield* waitFor(() => fake.prompts.length === 1);
        const first = fake.latest;
        yield* first.startTurn;
        yield* first.endTurn();
        yield* first.handled;
        expect((yield* regent.show(thread.id)).turnState).toBe("idle");

        yield* TestClock.adjust("119 seconds");
        yield* settle;
        expect(first.stopRequested).toBe(false);
        yield* TestClock.adjust("1 second");
        yield* waitFor(() => first.stopRequested);

        // Asked to stop, but not exited: the Lease stays held.
        yield* settle;
        expect((yield* regent.show(thread.id)).lease).toMatchObject({ pid: first.pid });

        yield* first.exit(0);
        yield* eventually(regent.show(thread.id), (detail) => detail.lease === null);

        expect(yield* regent.send(thread.id, "More work.")).toMatchObject({ outcome: "woke" });
        yield* waitFor(() => fake.processes.length === 2 && fake.latest.prompts.length === 1);
        expect(fake.latest.spec.sessionRef).toBe(first.sessionRef);
        const detail = yield* eventually(regent.show(thread.id), (detail) => detail.lease !== null);
        expect(detail.lease.pid).toBe(fake.latest.pid);
        expect(detail.session).toEqual({ current: first.sessionRef, superseded: [] });
        // Stops are held in this test, so let the process go for the Daemon's shutdown.
        yield* fake.latest.exit(0);
      }).pipe(Effect.scoped),
  );

  it.effect("arms the idle timer before it reports the turn end", () =>
    Effect.gen(function* () {
      // The whole idle timeout passes the moment the turn end commits: only a timer armed
      // before the report sees it.
      const { fake, regent } = yield* setup(
        {},
        [],
        afterCommit("turn.ended", TestClock.adjust("120 seconds")),
      );
      const thread = yield* regent.create();
      yield* regent.send(thread.id, "Work.");
      yield* waitFor(() => fake.prompts.length === 1);
      yield* fake.latest.startTurn;
      yield* fake.latest.endTurn();
      yield* fake.latest.handled;
      yield* waitFor(() => fake.latest.stopRequested);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "records a turn cut off when the process dies mid-turn, and the next Message resumes it",
    () =>
      Effect.gen(function* () {
        const { fake, regent } = yield* setup();
        const thread = yield* regent.create();
        yield* regent.send(thread.id, "Long job.");
        yield* waitFor(() => fake.prompts.length === 1);
        const first = fake.latest;
        yield* first.startTurn;
        yield* eventually(regent.show(thread.id), (detail) => detail.turnState === "working");

        yield* first.exit(1);
        const detail = yield* eventually(regent.show(thread.id), (detail) => detail.lease === null);
        expect(detail.turnState).toBe("cut-off");
        expect(detail.recentTurns[0]).toMatchObject({ status: "interrupted" });

        expect(yield* regent.send(thread.id, "Are you there?")).toMatchObject({ outcome: "woke" });
        yield* waitFor(() => fake.processes.length === 2 && fake.latest.prompts.length === 1);
        expect(fake.latest.spec.sessionRef).toBe(first.sessionRef);
      }).pipe(Effect.scoped),
  );

  it.effect("puts a prompt back in the Inbox when the process dies before reading it", () =>
    Effect.gen(function* () {
      const { fake, regent } = yield* setup();
      const thread = yield* regent.create();
      yield* regent.send(thread.id, "Unread.");
      yield* waitFor(() => fake.prompts.length === 1);
      yield* eventually(
        regent.show(thread.id),
        (detail) => detail.recentMessages[0]?.status === "delivering",
      );

      yield* fake.latest.exit(1);

      const detail = yield* eventually(regent.show(thread.id), (detail) => detail.lease === null);
      expect(detail).toMatchObject({ inboxCount: 1 });
      expect(detail.recentMessages[0]).toMatchObject({ body: "Unread.", status: "pending" });
      // Not redelivered by itself, so a pi that dies on every prompt cannot loop.
      yield* settle;
      expect(fake.processes).toHaveLength(1);

      yield* regent.send(thread.id, "Hello again.");
      yield* waitFor(() => fake.processes.length === 2 && fake.latest.prompts.length === 1);
      expect(fake.latest.prompts[0]).toMatch(/Unread\.[\s\S]*Hello again\./);
    }).pipe(Effect.scoped),
  );

  it.effect("delivers Messages queued behind a delivery that failed", () =>
    Effect.gen(function* () {
      const { fake, regent } = yield* setup();
      const thread = yield* regent.create();
      // Exactly the first delivery's five attempts fail.
      fake.failNextStarts(5);
      yield* regent.send(thread.id, "Doomed.");
      expect(yield* regent.send(thread.id, "Behind it.")).toMatchObject({ outcome: "queued" });

      yield* eventually(
        Effect.sync(() => fake.prompts.length),
        (count) => count === 1,
        { advance: "1 second" },
      );
      expect(fake.prompts).toEqual(["Behind it."]);
      const detail = yield* regent.show(thread.id);
      expect(detail.recentMessages[1]).toMatchObject({ body: "Doomed.", status: "failed" });
    }).pipe(Effect.scoped),
  );

  it.effect("follows the Harness to a new session and keeps the old one", () =>
    Effect.gen(function* () {
      const { fake, regent } = yield* setup();
      const thread = yield* regent.create();
      yield* regent.send(thread.id, "Hi.");
      yield* waitFor(() => fake.prompts.length === 1);
      const old = fake.latest.sessionRef;

      yield* fake.latest.changeSession("/fake/sessions/switched.jsonl");

      const detail = yield* eventually(
        regent.show(thread.id),
        (detail) => detail.session.current === "/fake/sessions/switched.jsonl",
      );
      expect(detail.session.superseded).toEqual([old]);
    }).pipe(Effect.scoped),
  );

  it.effect("fails the Messages when the process cannot start, after retrying", () =>
    Effect.gen(function* () {
      const { fake, regent } = yield* setup();
      const thread = yield* regent.create();
      fake.failNextStarts(100);

      expect(yield* regent.send(thread.id, "Hello?")).toMatchObject({ outcome: "woke" });

      const detail = yield* eventually(
        regent.show(thread.id),
        (detail) => detail.recentMessages[0]?.status === "failed",
        { advance: "1 second" },
      );
      expect(detail.recentMessages[0].failure).toMatch(/fake start failure/);
      expect(detail).toMatchObject({ turnState: "idle", inboxCount: 0, lease: null });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "refuses a Message to a Harness it cannot run Headless, and to an archived Thread",
    () =>
      Effect.gen(function* () {
        const { regent } = yield* setup();
        const claude = yield* regent.create({ harness: "claude" });
        const pi = yield* regent.create();
        yield* regent.archive(pi.id);

        expect(yield* regent.send(claude.id, "Hi.")).toMatchObject({
          error: {
            code: "rejected",
            message: expect.stringMatching(/cannot run claude Threads Headless/),
          },
        });
        expect(yield* regent.send(pi.id, "Hi.")).toMatchObject({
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
    projectors: {
      "message.failed": () =>
        refuse ? Effect.fail(new CommandRejected({ reason: "Refused by the test." })) : Effect.void,
    },
  });
  return {
    module,
    allow: () => {
      refuse = false;
    },
  };
};

describe("archiving a Headless Thread", () => {
  it.effect("stops the process, cancels its pending delivery, and fails undelivered Messages", () =>
    Effect.gen(function* () {
      const { fake, regent } = yield* setup();
      const thread = yield* regent.create();
      yield* regent.send(thread.id, "Working on it.");
      yield* waitFor(() => fake.prompts.length === 1);
      yield* fake.latest.startTurn;
      yield* fake.latest.handled;
      yield* regent.send(thread.id, "Waiting one.");
      yield* regent.send(thread.id, "Waiting two.");

      const archived = (yield* regent.archive(thread.id)) as any;

      expect(archived.failedMessages).toMatchObject([
        { sender: "ben", body: "Waiting one." },
        { sender: "ben", body: "Waiting two." },
      ]);
      yield* waitFor(() => fake.latest.exited);
      const detail = yield* eventually(regent.show(thread.id), (detail) => detail.lease === null);
      expect(detail.recentMessages.slice(0, 2)).toMatchObject([
        { body: "Waiting two.", status: "failed", failure: expect.stringMatching(/archived/) },
        { body: "Waiting one.", status: "failed" },
      ]);
      // Ending the turn now must not deliver anything.
      yield* settle;
      expect(fake.prompts).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("fails the Inbox, cancels deliveries, and stops the process in one transaction", () =>
    Effect.gen(function* () {
      const refusal = refuseFailedMessages();
      const { fake, regent } = yield* setup({}, [refusal.module]);
      const thread = yield* regent.create();
      yield* regent.send(thread.id, "Working on it.");
      yield* waitFor(() => fake.prompts.length === 1);
      yield* fake.latest.startTurn;
      yield* fake.latest.handled;
      yield* regent.send(thread.id, "Waiting.");

      expect(yield* regent.archive(thread.id)).toMatchObject({
        error: { code: "rejected", message: "Refused by the test." },
      });
      yield* settle;
      const kept = yield* regent.show(thread.id);
      expect(kept).toMatchObject({ archivedAt: null, inboxCount: 1, lease: expect.anything() });
      expect(kept.recentMessages[0]).toMatchObject({ body: "Waiting.", status: "pending" });
      expect(fake.latest.exited).toBe(false);

      refusal.allow();
      const archived = (yield* regent.archive(thread.id)) as any;
      expect(archived.failedMessages).toMatchObject([{ body: "Waiting." }]);
      yield* waitFor(() => fake.latest.exited);
    }).pipe(Effect.scoped),
  );

  it.effect("cancels deliveries in the same transaction", () =>
    Effect.gen(function* () {
      const refusal = refuseFailedMessages();
      const { fake, regent } = yield* setup({}, [refusal.module]);
      const thread = yield* regent.create();
      fake.failNextStarts(1);
      yield* regent.send(thread.id, "Soon.");
      // The first start fails, so the delivery waits out its retry backoff with no turn open:
      // only the unfinished delivery makes the Thread `working`.
      yield* settle;

      expect(yield* regent.archive(thread.id)).toMatchObject({ error: { code: "rejected" } });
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
      const { fake, regent } = yield* setup();
      const thread = yield* regent.create();
      fake.failNextStarts(1);
      yield* regent.send(thread.id, "Soon.");
      // The first start fails, so the delivery waits out its retry backoff.
      yield* settle;

      const archived = (yield* regent.archive(thread.id)) as any;
      expect(archived.failedMessages).toMatchObject([{ body: "Soon." }]);

      yield* TestClock.adjust("10 seconds");
      yield* settle;
      expect(fake.processes).toHaveLength(0);
    }).pipe(Effect.scoped),
  );
});

describe("regent peek", () => {
  it.effect("streams Messages, turns, and tool activity", () =>
    Effect.gen(function* () {
      const { fake, regent } = yield* setup();
      const thread = yield* regent.create();
      const seen: Array<any> = [];
      yield* regent.peek(thread.id).pipe(
        Stream.runForEach((event) => Effect.sync(() => seen.push(event))),
        Effect.forkScoped,
      );
      yield* waitFor(() => seen.length === 1);
      expect(seen[0]).toMatchObject({ type: "snapshot", turnState: "idle", pid: null, inbox: [] });

      yield* regent.send(thread.id, "Look around.");
      yield* waitFor(() => fake.prompts.length === 1);
      const process = fake.latest;
      yield* process.startTurn;
      yield* process.activity({ kind: "tool-started", tool: "bash", summary: '{"command":"ls"}' });
      yield* process.activity({ kind: "tool-ended", tool: "bash", isError: false });
      yield* process.activity({ kind: "text", text: "Two files." });
      yield* process.endTurn("completed", "Two files.");
      yield* waitFor(() => seen.some((event) => event.type === "turn-ended"));

      const types = seen.map((event) =>
        event.type === "activity" ? `activity:${event.kind}` : event.type,
      );
      expect(types).toEqual([
        "snapshot",
        "message",
        "delivering",
        "process-started",
        "session-changed",
        "accepted",
        "turn-started",
        "activity:tool-started",
        "activity:tool-ended",
        "activity:text",
        "turn-ended",
      ]);
      expect(seen[1]).toMatchObject({ sender: "ben", body: "Look around.", outcome: "woke" });
      expect(seen[3]).toMatchObject({ pid: process.pid });
      expect(seen[4]).toMatchObject({ sessionRef: process.sessionRef });
      expect(seen[6]).toMatchObject({ origin: "regent" });
      expect(seen[7]).toMatchObject({ tool: "bash", summary: '{"command":"ls"}' });
      expect(seen[10]).toMatchObject({ outcome: "completed", finalText: "Two files." });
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

describe("a Daemon restart", () => {
  it.effect(
    "stops Headless processes on the way down, and the next Message resumes the session",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture;
        const stateDir = yield* tempStateDir;
        const before = yield* Effect.scoped(
          Effect.gen(function* () {
            const { fake, regent } = yield* boot(fixture, stateDir);
            const thread = yield* regent.create();
            yield* regent.send(thread.id, "Mid-turn when the Daemon stops.");
            yield* waitFor(() => fake.prompts.length === 1);
            yield* fake.latest.startTurn;
            yield* eventually(regent.show(thread.id), (detail) => detail.turnState === "working");
            return { thread, process: fake.latest };
          }),
        );
        expect(before.process.exited).toBe(true);

        const { fake, regent } = yield* boot(fixture, stateDir);
        const detail = yield* regent.show(before.thread.id);
        expect(detail).toMatchObject({
          turnState: "cut-off",
          lease: null,
          session: { current: before.process.sessionRef },
        });

        expect(yield* regent.send(before.thread.id, "Carry on.")).toMatchObject({
          outcome: "woke",
        });
        yield* waitFor(() => fake.prompts.length === 1);
        expect(fake.latest.spec.sessionRef).toBe(before.process.sessionRef);
      }).pipe(Effect.scoped),
  );
});
