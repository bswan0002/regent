/**
 * Headless Claude Threads (ticket #5), driven over the daemon socket as the CLI drives them.
 * A fake Claude driver stands in for the Agent SDK, and the adapter plugin's real hook script
 * reports hook events, with the env the daemon gave the launch.
 */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Fixtures write real config files and run the real hook script.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { CONTINUATION_TEXT } from "../src/claude/turnOrigin.ts";
import { STOP_GRACE } from "../src/daemon/stopGrace.ts";
import { DaemonEngine, type EngineHandle } from "../src/engine/Module.ts";
import type { FakeDriverOptions, FakeProcess } from "./fakeDriver.ts";
import { makeClaudeDriver } from "../src/claude/ClaudeDriver.ts";
import { makeFakeQuery, result } from "./fakeClaudeQuery.ts";
import { afterCommit } from "./harness.ts";
import { runHookScript } from "./hookScript.ts";
import { waitOutsideDaemon } from "./realWait.ts";
import { makeWorld } from "./world.ts";
import type { PeekEvent } from "../src/headless/operations.ts";
import type { ThreadDetail } from "../src/threads/operations.ts";
import { createdThread } from "./createFixture.ts";

const MODEL = "claude-opus-5-5";

const TEST_PATH = process.env["PATH"] ?? "";
/** 2026-12-03T16:00:00Z, in epoch ms. */
const RESET_MS = 1_796_313_600_000;

const setupWith = (
  wrapEngine: (engine: EngineHandle) => EngineHandle = (engine) => engine,
  fakeOptions: FakeDriverOptions = {},
) =>
  Effect.gen(function* () {
    const world = yield* makeWorld({
      projects: { alpha: `[defaults]\nharness = "claude"\nmodel = "${MODEL}"\n` },
      claude: fakeOptions,
      drivers: ({ claude }) => ({ claude: claude.driver }),
      instrument: (modules) => ({
        ...modules,
        headless: modules.headless.pipe(Effect.updateService(DaemonEngine, wrapEngine)),
      }),
    });
    const alpha = world.dir("alpha");
    /** Queries, and the daemon commands no verb runs. Verbs run through `verbs` (#249). */
    const regent = {
      show: world.regent.show,
      peek: world.regent.peek,
      attention: world.regent.attention(),
    };
    return {
      alpha,
      fake: world.claude,
      regent,
      verbs: world.verbs,
      socketPath: world.socketPath,
      drain: world.drain,
    };
  });
const setup = setupWith();

/** Runs the plugin's hook script as Claude Code would, with `env` as the session's env. */
const runHook = (
  event: string,
  input: Record<string, unknown>,
  env: Readonly<Record<string, string>>,
): Effect.Effect<number> =>
  runHookScript(event, JSON.stringify(input, null, 2), { PATH: TEST_PATH, ...env }).pipe(
    Effect.map(({ code, stdout }) => {
      // The hook must never write to stdout: Claude adds UserPromptSubmit's to the prompt.
      if (stdout !== "") throw new Error(`the hook wrote to stdout: ${stdout}`);
      return code;
    }),
  );

/** The hook events of one launch, with its env and session. */
const hooksOf = (process: FakeProcess) => {
  const fire = (event: string, input: Record<string, unknown> = {}) =>
    runHook(
      event,
      { session_id: process.sessionRef, hook_event_name: event, ...input },
      process.spec.env,
    );
  return {
    fire,
    prompt: (promptId: string, prompt: string) =>
      fire("UserPromptSubmit", { prompt_id: promptId, prompt }),
    stop: (promptId: string, text: string) =>
      fire("Stop", {
        prompt_id: promptId,
        last_assistant_message: text,
        stop_hook_active: false,
        background_tasks: [],
      }),
  };
};

/**
 * Subscribes to a Thread's peek, then returns a wait for its next `count` events that pass
 * `check`. Peek's first event is its snapshot, so the subscription is live once that arrives.
 */
const watchPeek = <E>(
  peek: Stream.Stream<PeekEvent, E>,
  check: (event: PeekEvent) => boolean,
  count = 1,
) =>
  Effect.gen(function* () {
    const subscribed = yield* Deferred.make<void>();
    const fiber = yield* peek.pipe(
      Stream.tap((event) =>
        event.type === "snapshot" ? Deferred.succeed(subscribed, undefined) : Effect.void,
      ),
      Stream.filter(check),
      Stream.take(count),
      Stream.runCollect,
      Effect.forkScoped,
    );
    yield* Deferred.await(subscribed);
    return Fiber.join(fiber);
  });

/** A Thread woken by a first Message, with its process. */
const woken = (fixture: Effect.Success<typeof setup>, body = "Say hello.") =>
  Effect.gen(function* () {
    const thread = (yield* fixture.verbs.human.create({ where: { project: "alpha" } })).thread;
    yield* fixture.verbs.human.send({ to: { ref: thread.id }, body: body });
    yield* fixture.drain();
    expect(fixture.fake.processes).toHaveLength(1);
    expect(fixture.fake.prompts).toHaveLength(1);
    const process = fixture.fake.latest;
    return { thread, process, hooks: hooksOf(process) };
  });

describe("a headless Claude Thread", () => {
  it.effect("starts with the fixed launch env and records its session id and cwd", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      const { thread, process } = yield* woken(fixture);

      expect(process.spec).toMatchObject({
        threadId: thread.id,
        cwd: NodeFS.realpathSync(fixture.alpha),
        model: MODEL,
        permissionMode: "auto",
        sessionRef: undefined,
      });
      expect(process.spec.env).toMatchObject({
        REGENT_THREAD: thread.id,
        REGENT_HEADLESS: "1",
        REGENT_SOCKET: fixture.socketPath,
      });
      expect(process.spec.env["REGENT_TOKEN"]).toMatch(/^[0-9a-f]{64}$/);
      const detail = yield* fixture.regent.show(thread.id);
      expect(detail).toMatchObject({
        harness: "claude",
        cwd: NodeFS.realpathSync(fixture.alpha),
        session: { current: process.sessionRef },
      });
    }).pipe(Effect.scoped),
  );

  it.effect("opens a turn on UserPromptSubmit and closes it on Stop with the final text", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      const { thread, process, hooks } = yield* woken(fixture);

      expect(yield* hooks.prompt("p1", "Say hello.")).toBe(0);
      const working = yield* fixture.regent.show(thread.id);
      expect(working).toMatchObject({ turnState: "working" });
      expect(working.recentTurns).toMatchObject([{ origin: "regent", status: "open" }]);
      expect(working.recentMessages).toMatchObject([{ status: "delivered" }]);

      yield* hooks.stop("p1", "Hello, the user.");
      yield* process.result({
        outcome: "completed",
        finalText: "Hello, the user.",
        promptRefs: process.promptRefs,
      });
      yield* process.handled;
      const detail = yield* fixture.regent.show(thread.id);
      expect(detail.turnState).toBe("idle");
      expect(detail.recentTurns).toMatchObject([
        { origin: "regent", status: "completed", finalText: "Hello, the user." },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("records a turn still open at the next prompt or at SessionEnd as interrupted", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      const { thread, hooks } = yield* woken(fixture);
      yield* hooks.prompt("p1", "Say hello.");
      yield* hooks.prompt("p2", "<task-notification>done</task-notification>");
      yield* hooks.fire("SessionEnd", { prompt_id: "p2", reason: "other" });

      const detail = yield* fixture.regent.show(thread.id);
      expect(detail.recentTurns.map((turn) => [turn.origin, turn.status])).toEqual([
        ["harness", "interrupted"],
        ["regent", "interrupted"],
      ]);
      expect(detail.turnState).toBe("cut-off");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "queues a second continuation when the process dies in another turn before reading the first",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setup;
        const { thread, process, hooks } = yield* woken(fixture);
        yield* hooks.prompt("p1", "Say hello.");
        yield* process.exit(1);
        yield* process.released;
        yield* fixture.drain();
        expect(fixture.fake.processes).toHaveLength(2);
        expect(fixture.fake.latest.prompts).toHaveLength(1);
        const relaunched = fixture.fake.latest;
        expect(relaunched.prompts[0]).toContain(CONTINUATION_TEXT);
        // The new process accepted the continuation, but a background task's notice starts a
        // turn first, and the process dies in that turn.
        yield* hooksOf(relaunched).prompt("n1", "<task-notification>done</task-notification>");
        yield* relaunched.exit(1);
        yield* relaunched.released;

        // That turn gets a continuation of its own, though the first one waits unread: the check
        // for a waiting continuation does not see one this exit requeues. This pins main's
        // behaviour through the staging migration (#283); #289 decides whether it is right.
        yield* fixture.drain();
        expect(fixture.fake.processes).toHaveLength(3);
        expect(fixture.fake.latest.prompts).toHaveLength(1);
        expect(fixture.fake.latest.prompts[0]).toContain(CONTINUATION_TEXT);
        const detail = yield* fixture.regent.show(thread.id);
        expect(detail.recentTurns.map((turn) => [turn.origin, turn.status])).toEqual([
          ["harness", "interrupted"],
          ["regent", "interrupted"],
        ]);
        expect(
          detail.recentMessages
            .filter((message) => message.sender === "regent")
            .map((message) => message.status),
        ).toEqual(["delivering", "pending"]);
      }).pipe(Effect.scoped),
  );

  it.effect("ignores duplicate hook events and orphan SubagentStops", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      const { thread, hooks } = yield* woken(fixture);
      const peek = yield* watchPeek(
        fixture.regent.peek(thread.id),
        (event) => event.type.startsWith("subagent") || event.type.startsWith("turn"),
        4,
      );

      yield* hooks.prompt("p1", "Say hello.");
      yield* hooks.prompt("p1", "Say hello.");
      yield* hooks.fire("SubagentStop", { agent_id: "internal-fork", agent_type: "" });
      yield* hooks.fire("SubagentStart", { agent_id: "a1", agent_type: "general-purpose" });
      yield* hooks.fire("SubagentStart", { agent_id: "a1", agent_type: "general-purpose" });
      yield* hooks.fire("SubagentStop", { agent_id: "a1", agent_type: "general-purpose" });
      yield* hooks.fire("SubagentStop", { agent_id: "a1", agent_type: "general-purpose" });
      yield* hooks.stop("p1", "Hi.");
      yield* hooks.stop("p1", "Hi.");

      const detail = yield* fixture.regent.show(thread.id);
      expect(detail.recentTurns).toMatchObject([{ status: "completed", finalText: "Hi." }]);
      expect(detail.recentTurns).toHaveLength(1);
      const seen = yield* peek;
      const detailOf = (event: PeekEvent) =>
        "agentId" in event ? event.agentId : "outcome" in event ? event.outcome : undefined;
      expect([...seen].map((event) => [event.type, detailOf(event)])).toEqual([
        ["turn-started", undefined],
        ["subagent-started", "a1"],
        ["subagent-ended", "a1"],
        ["turn-ended", "completed"],
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "tells Messages, continuations, subagent hand-backs, and self-started turns apart",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setup;
        const { thread, hooks } = yield* woken(fixture);
        const turn = (id: string, prompt: string) =>
          hooks.prompt(id, prompt).pipe(Effect.andThen(hooks.stop(id, "ok")));
        yield* turn("p1", "Say hello.");
        yield* turn("p2", `${CONTINUATION_TEXT} You were running the tests.`);
        yield* turn("p3", '<agent-message from="a6363d">[Subagent hand-back] done</agent-message>');
        yield* turn("p4", "<task-notification>background task finished</task-notification>");
        // A turn Claude started with no UserPromptSubmit, such as a scheduled wakeup's.
        yield* hooks.stop("p5", "Woke up.");

        const detail = yield* fixture.regent.show(thread.id);
        expect(detail.recentTurns).toHaveLength(5);
        expect(detail.recentTurns.map((turn) => turn.origin).toReversed()).toEqual([
          "regent",
          "continuation",
          "subagent",
          "harness",
          "harness",
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect("cross-checks turns with the SDK result", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      const { thread, process, hooks } = yield* woken(fixture);
      const show = () => fixture.regent.show(thread.id);

      // The Stop hook was lost: the result closes the turn.
      yield* hooks.prompt("p1", "Say hello.");
      yield* process.result({
        outcome: "completed",
        finalText: "Hello.",
        promptRefs: process.promptRefs,
      });
      yield* process.handled;
      expect((yield* show()).recentTurns[0]?.status).toBe("completed");

      // Claude reported an API error as success: the turn counts as failed.
      yield* fixture.verbs.human.send({ to: { ref: thread.id }, body: "Again." });
      yield* fixture.drain();
      expect(process.prompts).toHaveLength(2);
      yield* hooks.prompt("p2", "Again.");
      yield* hooks.stop("p2", "API Error: 429");
      yield* process.result({ outcome: "failed", promptRefs: [process.promptRefs[1]!] });
      yield* process.handled;
      expect((yield* show()).recentTurns[0]?.status).toBe("failed");

      // No hook arrived at all: the result records the turn and delivers its Messages.
      yield* fixture.verbs.human.send({ to: { ref: thread.id }, body: "Third." });
      yield* fixture.drain();
      expect(process.prompts).toHaveLength(3);
      yield* process.result({
        outcome: "completed",
        finalText: "Done.",
        promptRefs: [process.promptRefs[2]!],
      });
      yield* process.handled;
      const detail = yield* show();
      expect(detail.turnState).toBe("idle");
      expect(detail.recentTurns.map((turn) => [turn.origin, turn.status, turn.finalText])).toEqual([
        ["regent", "completed", "Done."],
        ["regent", "failed", "API Error: 429"],
        ["regent", "completed", "Hello."],
      ]);
      expect(detail.recentMessages.every((message) => message.status === "delivered")).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { first: "the StopFailure hook", hookFirst: true },
    { first: "the SDK result", hookFirst: false },
  ])("keeps a usage limit's reset time when $first ends the turn (#424)", ({ hookFirst }) =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      const { thread, process, hooks } = yield* woken(fixture);
      yield* hooks.prompt("p1", "Say hello.");
      const stopFailure = hooks.fire("StopFailure", { prompt_id: "p1", error: "rate_limit" });
      const result = process.result({
        outcome: "failed",
        promptRefs: process.promptRefs,
        failure: { class: "usage-limit", resetsAt: RESET_MS, label: "rate_limit" },
      });
      if (hookFirst) yield* stopFailure;
      yield* result;
      yield* process.handled;
      if (!hookFirst) yield* stopFailure;
      yield* fixture.drain();
      expect((yield* fixture.regent.show(thread.id)).recentTurns[0]).toMatchObject({
        status: "failed",
        failure: {
          class: "usage-limit",
          resetsAt: "2026-12-03T16:00:00.000Z",
          label: "rate_limit",
        },
      });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "raises account-blocked when the SDK result fails a turn its Stop hook completed, and resolves it only on a checked completion (#427)",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setup;
        const { thread, process, hooks } = yield* woken(fixture);
        yield* hooks.prompt("p1", "Say hello.");
        yield* hooks.stop("p1", "Invalid API key · Please run /login");
        yield* process.result({
          outcome: "failed",
          promptRefs: process.promptRefs,
          failure: { class: "credentials", label: "authentication_failed" },
        });
        yield* process.handled;
        yield* fixture.drain();
        expect(yield* fixture.regent.attention).toMatchObject([
          { kind: "account-blocked", threadId: thread.id },
        ]);

        yield* fixture.verbs.human.send({ to: { ref: thread.id }, body: "Again." });
        yield* fixture.drain();
        yield* hooks.prompt("p2", "Again.");
        yield* hooks.stop("p2", "Hello.");
        yield* fixture.drain();
        // The Stop hook may yet be failed by the result, so the item waits for it.
        expect((yield* fixture.regent.attention).map((item) => item.kind)).toEqual([
          "account-blocked",
        ]);

        yield* process.result({
          outcome: "completed",
          finalText: "Hello.",
          promptRefs: [process.promptRefs[1]!],
        });
        yield* process.handled;
        yield* fixture.drain();
        expect(yield* fixture.regent.attention).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "pauses its account for the fallback period once the SDK result, too, gives no reset time (#425)",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setup;
        const { thread, process, hooks } = yield* woken(fixture);
        yield* hooks.prompt("p1", "Say hello.");
        yield* hooks.fire("StopFailure", { prompt_id: "p1", error: "rate_limit" });
        yield* fixture.drain();
        // The SDK result may yet carry the reset time, so the pause waits for it.
        expect((yield* fixture.regent.show(thread.id)).paused).toBeUndefined();

        yield* process.result({
          outcome: "failed",
          promptRefs: process.promptRefs,
          failure: { class: "usage-limit", label: "rate_limit" },
        });
        yield* process.handled;
        yield* fixture.drain();
        expect((yield* fixture.regent.show(thread.id)).paused).toMatchObject({
          basis: "fallback",
        });
      }).pipe(Effect.scoped),
  );

  it.effect("delivers Messages that queued during a turn when its Stop arrives", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      const { thread, process, hooks } = yield* woken(fixture);
      yield* hooks.prompt("p1", "Say hello.");
      expect(
        (yield* fixture.verbs.human.send({ to: { ref: thread.id }, body: "Next." })).sent,
      ).toMatchObject({ outcome: "queued" });
      yield* fixture.drain();
      expect(process.prompts).toHaveLength(1);

      yield* hooks.stop("p1", "Hello.");
      yield* fixture.drain();
      expect(process.prompts).toHaveLength(2);
      expect(process.prompts[1]).toBe("Next.");
      expect(fixture.fake.processes).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "spends the Wake budget on a continuation, and never resets it for self-started or subagent turns",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setup;
        NodeFS.writeFileSync(
          NodePath.join(NodePath.dirname(fixture.alpha), "config", "config.toml"),
          "wake_budget = 2\n",
        );
        const { thread, hooks } = yield* woken(fixture);
        yield* hooks.prompt("p1", "Say hello.");
        yield* hooks.stop("p1", "Hello.");
        expect(yield* fixture.regent.show(thread.id)).toMatchObject({ wakeBudgetLeft: 2 });

        yield* hooks.prompt("p2", CONTINUATION_TEXT);
        yield* hooks.stop("p2", "Continued.");
        yield* hooks.prompt("p3", "<task-notification>done</task-notification>");
        yield* hooks.stop("p3", "Noted.");
        yield* hooks.prompt("p4", '<agent-message from="helper">Found it.</agent-message>');
        yield* hooks.stop("p4", "Thanks.");

        const detail = yield* fixture.regent.show(thread.id);
        expect(detail.recentTurns.slice(0, 3).map((turn) => turn.origin)).toEqual([
          "subagent",
          "harness",
          "continuation",
        ]);
        expect(detail).toMatchObject({ wakeBudgetLeft: 1 });
      }).pipe(Effect.scoped),
  );

  it.effect("stays warm while background work is pending, for up to 4 hours", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      // An idle timeout that divides the 4-hour cap, so the checks fall at 1:20, 2:40 and 4:00.
      NodeFS.writeFileSync(
        NodePath.join(NodePath.dirname(fixture.alpha), "config", "config.toml"),
        "headless_idle_timeout_seconds = 4800\n",
      );
      const { thread, process, hooks } = yield* woken(fixture);
      yield* hooks.prompt("p1", "Start the build in the background.");
      yield* hooks.stop("p1", "Started.");
      // Each idle check asks the process for pending work: the answer counts the checks.
      let checks = 0;
      Object.defineProperty(process, "pendingWork", {
        get: () => {
          checks += 1;
          return true;
        },
      });
      yield* process.result({ outcome: "completed", promptRefs: process.promptRefs });
      yield* process.handled;
      const idleFrom = yield* Clock.currentTimeMillis;

      // The check at 4:00 finds the work pending for the whole cap, and stops the process.
      yield* fixture.drain({ advance: true });
      expect(checks).toBe(3);
      expect(yield* process.stopRequest).toBe(idleFrom + 4 * 60 * 60_000);
      yield* process.released;
      yield* fixture.drain();
      expect((yield* fixture.regent.show(thread.id)).lease).toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("stops after the idle timeout once background work is done", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      const { process, hooks } = yield* woken(fixture);
      yield* hooks.prompt("p1", "Say hello.");
      yield* hooks.stop("p1", "Hello.");
      yield* process.result({ outcome: "completed", promptRefs: process.promptRefs });
      yield* process.handled;
      const idleFrom = yield* Clock.currentTimeMillis;
      yield* fixture.drain({ advance: true });
      yield* process.released;
      expect(yield* process.stopRequest).toBe(idleFrom + 120_000);
    }).pipe(Effect.scoped),
  );

  it.effect("arms the idle timer before it reports the turn's result", () =>
    Effect.gen(function* () {
      // The whole idle timeout passes the moment the result commits: only a timer armed
      // before the report sees it.
      const fixture = yield* setupWith(afterCommit("turn.result", TestClock.adjust("120 seconds")));
      const { process, hooks } = yield* woken(fixture);
      yield* hooks.prompt("p1", "Say hello.");
      yield* hooks.stop("p1", "Hello.");
      yield* process.result({ outcome: "completed", promptRefs: process.promptRefs });
      yield* process.handled;
      // A timer armed after the report would not be due yet.
      yield* fixture.drain();
      yield* process.released;
      expect(process.stopRequested).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("accepts hooks only from the lease holder's launch and session", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      const { thread, process, hooks } = yield* woken(fixture);
      const forged = { ...process.spec.env, REGENT_TOKEN: "0".repeat(64) };
      yield* runHook(
        "UserPromptSubmit",
        { session_id: process.sessionRef, prompt_id: "x1", prompt: "Hi" },
        forged,
      );
      // A nested claude started from the agent's shell inherits the env but has its own session.
      yield* runHook(
        "UserPromptSubmit",
        { session_id: "nested-session", prompt_id: "x2", prompt: "Hi" },
        process.spec.env,
      );
      yield* runHook(
        "SessionStart",
        { session_id: "nested-session", source: "startup" },
        process.spec.env,
      );
      let detail = yield* fixture.regent.show(thread.id);
      expect(detail.recentTurns).toEqual([]);
      expect(detail.session.current).toBe(process.sessionRef);

      // Without REGENT_THREAD the hook does nothing at all.
      const { REGENT_THREAD: _, ...outside } = process.spec.env;
      expect(
        yield* runHook(
          "UserPromptSubmit",
          { session_id: process.sessionRef, prompt_id: "x3", prompt: "Hi" },
          outside,
        ),
      ).toBe(0);
      detail = yield* fixture.regent.show(thread.id);
      expect(detail.recentTurns).toEqual([]);

      yield* hooks.prompt("p1", "Say hello.");
      detail = yield* fixture.regent.show(thread.id);
      expect(detail.recentTurns).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("never moves the Thread to a nested claude's session, even on /clear", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      const { thread, process, hooks } = yield* woken(fixture);
      yield* hooks.fire("SessionStart", { session_id: "nested-session", source: "clear" });
      yield* hooks.fire("SessionStart", { session_id: "nested-session", source: "compact" });
      const detail = yield* fixture.regent.show(thread.id);
      expect(detail.session).toEqual({ current: process.sessionRef, superseded: [] });
    }).pipe(Effect.scoped),
  );

  it.effect("follows its session across /clear, and show lists the superseded id", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      const { thread, process, hooks } = yield* woken(fixture);
      yield* hooks.prompt("p1", "Say hello.");
      yield* hooks.stop("p1", "Hello.");
      // As Claude Code 2.1.333 fires them for /clear: the old session ends, a new one starts.
      yield* hooks.fire("SessionEnd", { reason: "clear" });
      yield* hooks.fire("SessionStart", { session_id: "cleared-session", source: "clear" });

      const detail = yield* fixture.regent.show(thread.id);
      expect(detail.session).toEqual({
        current: "cleared-session",
        superseded: [process.sessionRef],
      });
      // The new session's hooks are the Thread's now, and the old one's are not.
      yield* hooks.fire("UserPromptSubmit", {
        session_id: "cleared-session",
        prompt_id: "p2",
        prompt: "What next?",
      });
      yield* hooks.prompt("p3", "Stale.");
      const after = yield* fixture.regent.show(thread.id);
      expect(after.recentTurns.map((turn) => turn.status)).toEqual(["open", "completed"]);
    }).pipe(Effect.scoped),
  );

  it.effect("does not follow a nested claude's /clear, though its session ends the same way", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      const { thread, process, hooks } = yield* woken(fixture);
      yield* hooks.fire("SessionStart", { session_id: "nested-session", source: "startup" });
      yield* hooks.fire("SessionEnd", { session_id: "nested-session", reason: "clear" });
      yield* hooks.fire("SessionStart", { session_id: "nested-cleared", source: "clear" });
      // The Thread's own session ending for another reason is no /clear either.
      yield* hooks.fire("SessionEnd", { reason: "prompt_input_exit" });
      yield* hooks.fire("SessionStart", { session_id: "nested-cleared-2", source: "clear" });
      const detail = yield* fixture.regent.show(thread.id);
      expect(detail.session).toEqual({ current: process.sessionRef, superseded: [] });
    }).pipe(Effect.scoped),
  );

  it.effect("shows turns and tool activity in peek", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      const { thread, process, hooks } = yield* woken(fixture);
      const peek = yield* watchPeek(
        fixture.regent.peek(thread.id),
        (event) => ["turn-started", "activity", "turn-ended"].includes(event.type),
        3,
      );
      yield* hooks.prompt("p1", "Say hello.");
      yield* process.activity({ kind: "tool-started", tool: "Bash", summary: '{"command":"ls"}' });
      yield* hooks.stop("p1", "Hello.");
      const seen = [...(yield* peek)];
      expect(seen.map((event) => event.type)).toEqual(["turn-started", "activity", "turn-ended"]);
      expect(seen[1]).toMatchObject({ kind: "tool-started", tool: "Bash" });
    }).pipe(Effect.scoped),
  );
});

describe("Delivery modes for a headless Claude Thread", () => {
  const messageOf = (detail: ThreadDetail, body: string) =>
    detail.recentMessages.find((message) => message.body === body);

  it.effect("keeps the turn open when the steer's own UserPromptSubmit reuses its prompt_id", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      const { thread, process, hooks } = yield* woken(fixture);
      yield* hooks.prompt("p1", "Say hello.");
      expect(
        (yield* fixture.verbs.human.send({
          to: { ref: thread.id },
          body: "Also wave.",
          mode: "steer",
        })).sent,
      ).toMatchObject({
        outcome: "steer-requested",
      });
      yield* fixture.drain();
      expect(process.steers).toHaveLength(1);
      // Claude fires UserPromptSubmit for a steer it reads, with the open turn's prompt_id
      // (spike for #8), and starts the command.
      yield* hooks.prompt("p1", "Also wave.");
      yield* process.readSteer(process.steers[0]!.ref);
      yield* process.handled;
      expect(messageOf(yield* fixture.regent.show(thread.id), "Also wave.")?.outcome).toBe(
        "steered",
      );
      yield* hooks.stop("p1", "Hello, waving.");
      yield* fixture.drain();
      // The turn was open before the Stop hook, so idle comes from its end.
      const detail = yield* fixture.regent.show(thread.id);
      expect(detail.turnState).toBe("idle");
      expect(detail.recentTurns).toMatchObject([{ status: "completed" }]);
      expect(messageOf(detail, "Also wave.")).toMatchObject({ status: "delivered" });
    }).pipe(Effect.scoped),
  );

  // #65: the hook opens the turn before the Supervisor has handled the driver's `turn-started`.
  it.effect("steers a turn the hook opened before the driver's turn start was handled", () =>
    Effect.gen(function* () {
      const fixture = yield* setupWith(undefined, { lateTurnStarts: true });
      const { thread, process, hooks } = yield* woken(fixture);
      yield* hooks.prompt("p1", "Say hello.");
      expect(
        (yield* fixture.verbs.human.send({
          to: { ref: thread.id },
          body: "Also wave.",
          mode: "steer",
        })).sent,
      ).toMatchObject({
        outcome: "steer-requested",
      });
      yield* fixture.drain();
      expect(process.steers).toHaveLength(1);
      expect(process.prompts).toHaveLength(1);
      yield* process.startTurn;
      yield* process.readSteer(process.steers[0]!.ref);
      yield* process.result({ outcome: "completed", promptRefs: [process.promptRefs[0]!] });
      yield* process.handled;
      yield* hooks.stop("p1", "Hello, waving.");
      yield* fixture.drain();
      const detail = yield* fixture.regent.show(thread.id);
      expect(detail.turnState).toBe("idle");
      expect(messageOf(detail, "Also wave.")).toMatchObject({
        outcome: "steered",
        status: "delivered",
      });
      expect(detail.recentTurns).toMatchObject([{ status: "completed" }]);
      expect(process.prompts).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("runs a late steer as the next turn and records it as queued", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      const { thread, process, hooks } = yield* woken(fixture);
      yield* hooks.prompt("p1", "Say hello.");
      yield* fixture.verbs.human.send({
        to: { ref: thread.id },
        body: "One more thing.",
        mode: "steer",
      });
      yield* fixture.drain();
      expect(process.steers).toHaveLength(1);

      // The turn ends before Claude reads the steer.
      yield* process.result({ outcome: "completed", promptRefs: [process.promptRefs[0]!] });
      yield* process.handled;
      yield* hooks.stop("p1", "Hello.");
      yield* fixture.drain();
      const ended = yield* fixture.regent.show(thread.id);
      expect(messageOf(ended, "One more thing.")?.outcome).toBe("queued");
      expect(ended.recentTurns).toMatchObject([{ status: "completed" }]);

      // Claude runs it as its next prompt; that turn delivers it.
      yield* hooks.prompt("p2", "One more thing.");
      yield* fixture.drain();
      const detail = yield* fixture.regent.show(thread.id);
      expect(messageOf(detail, "One more thing.")?.status).toBe("delivered");
      expect(detail.recentTurns[0]).toMatchObject({ origin: "regent", status: "open" });
      expect(process.prompts).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("queues a steer sent after the turn's result, behind the sender's late steer", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      const { thread, process, hooks } = yield* woken(fixture);
      yield* hooks.prompt("p1", "Say hello.");
      yield* fixture.verbs.human.send({ to: { ref: thread.id }, body: "Late one.", mode: "steer" });
      yield* fixture.drain();
      expect(process.steers).toHaveLength(1);
      // The turn ends before Claude reads the steer: it now waits behind the turn as a prompt.
      yield* process.result({ outcome: "completed", promptRefs: [process.promptRefs[0]!] });
      yield* process.handled;
      yield* fixture.drain();
      expect(messageOf(yield* fixture.regent.show(thread.id), "Late one.")?.outcome).toBe("queued");
      expect(
        (yield* fixture.verbs.human.send({
          to: { ref: thread.id },
          body: "Next one.",
          mode: "steer",
        })).sent,
      ).toMatchObject({
        outcome: "queued",
        fallback: expect.any(String),
      });
      yield* fixture.drain();
      expect(process.steers).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("interrupts the running turn and delivers the Message as the next prompt", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      const { thread, process, hooks } = yield* woken(fixture);
      yield* hooks.prompt("p1", "Say hello.");
      expect(
        (yield* fixture.verbs.human.send({
          to: { ref: thread.id },
          body: "Stop.",
          mode: "interrupt",
        })).sent,
      ).toMatchObject({
        outcome: "interrupt-requested",
      });
      yield* fixture.drain();
      expect(process.interrupts).toBe(1);
      // An interrupted Claude turn fires no Stop hook; the SDK result ends it.
      yield* process.result({ outcome: "interrupted" });
      yield* process.handled;
      yield* fixture.drain();
      expect(process.prompts).toHaveLength(2);
      expect(process.prompts[1]).toBe("Stop.");
      const detail = yield* fixture.regent.show(thread.id);
      expect(messageOf(detail, "Stop.")?.outcome).toBe("interrupted");
      expect(detail.recentTurns.at(-1)).toMatchObject({ status: "interrupted" });
    }).pipe(Effect.scoped),
  );
});

/**
 * When what waits is delivered behind a late steer, which Claude runs as its next prompt: the
 * steer's delivery is under way until that turn starts (#628).
 */
describe("what waits behind a headless Claude's late steer", () => {
  const messageOf = (detail: ThreadDetail, body: string) =>
    detail.recentMessages.find((message) => message.body === body);

  /**
   * A Thread in turn p1, with `steers` steers Claude has not read ("Steer 1.", ...), and then a
   * Message queued behind them. A steer takes its sender's earlier waiting Messages with it, so
   * the queued one comes last.
   */
  const lateSteersAhead = (steers = 1, fakeOptions: FakeDriverOptions = {}) =>
    Effect.gen(function* () {
      const fixture = yield* setupWith(undefined, fakeOptions);
      const woke = yield* woken(fixture);
      const { thread, process, hooks } = woke;
      yield* hooks.prompt("p1", "Say hello.");
      for (let n = 1; n <= steers; n++) {
        yield* fixture.verbs.human.send({
          to: { ref: thread.id },
          body: `Steer ${n}.`,
          mode: "steer",
        });
        yield* fixture.drain();
      }
      expect(process.steers).toHaveLength(steers);
      expect(
        (yield* fixture.verbs.human.send({ to: { ref: thread.id }, body: "Queued." })).sent.outcome,
      ).toBe("queued");
      return { ...fixture, ...woke };
    });

  it.effect("waits through the turn's end and its result, and goes at the steer's turn end", () =>
    Effect.gen(function* () {
      const { regent, drain, thread, process, hooks } = yield* lateSteersAhead();
      // The turn ends before Claude reads the steer: a turn's end does not deliver past it.
      yield* hooks.stop("p1", "Hello.");
      yield* drain();
      expect(process.prompts).toHaveLength(1);

      // Claude runs the steer as its next turn, and only then reports the first turn's result.
      yield* hooks.prompt("p2", "Steer 1.");
      yield* drain();
      yield* process.result({ outcome: "completed", promptRefs: [process.promptRefs[0]!] });
      yield* process.handled;
      yield* drain();
      // The result's check does not deliver while the steer's turn runs.
      expect(process.prompts).toHaveLength(1);
      expect(messageOf(yield* regent.show(thread.id), "Queued.")?.status).toBe("pending");

      yield* hooks.stop("p2", "Steered.");
      yield* drain();
      expect(process.prompts).toEqual(["Say hello.", "Queued."]);
    }).pipe(Effect.scoped),
  );

  it.effect("goes at the turn's result when it shows the turn read the steer", () =>
    Effect.gen(function* () {
      const { regent, drain, thread, process, hooks } = yield* lateSteersAhead();
      yield* hooks.stop("p1", "Hello.");
      yield* drain();
      expect(process.prompts).toHaveLength(1);

      // The result lists the steer: the turn read it, so nothing is under way any more.
      yield* process.result({
        outcome: "completed",
        promptRefs: [process.promptRefs[0]!, process.steers[0]!.ref],
      });
      yield* process.handled;
      yield* drain();
      expect(messageOf(yield* regent.show(thread.id), "Steer 1.")?.status).toBe("delivered");
      expect(process.prompts).toEqual(["Say hello.", "Queued."]);
    }).pipe(Effect.scoped),
  );

  it.effect("waits at the turn's result when it read one steer and another is under way", () =>
    Effect.gen(function* () {
      const { drain, process, hooks } = yield* lateSteersAhead(2);
      yield* hooks.stop("p1", "Hello.");
      yield* drain();
      // The turn read the first steer; Claude runs the second as its next prompt.
      yield* process.result({
        outcome: "completed",
        promptRefs: [process.promptRefs[0]!, process.steers[0]!.ref],
      });
      yield* process.handled;
      yield* drain();
      expect(process.prompts).toHaveLength(1);

      yield* hooks.prompt("p2", "Steer 2.");
      yield* hooks.stop("p2", "Steered.");
      yield* drain();
      expect(process.prompts).toEqual(["Say hello.", "Queued."]);
    }).pipe(Effect.scoped),
  );

  it.effect("a steer dropped unread after the turn waits behind another still under way", () =>
    Effect.gen(function* () {
      const { regent, drain, thread, process, hooks } = yield* lateSteersAhead(2);
      yield* hooks.stop("p1", "Hello.");
      yield* process.result({ outcome: "completed", promptRefs: [process.promptRefs[0]!] });
      yield* process.handled;
      yield* drain();

      yield* process.dropInput(process.steers[1]!.ref);
      yield* process.handled;
      yield* drain();
      expect(messageOf(yield* regent.show(thread.id), "Steer 2.")?.status).toBe("pending");
      expect(process.prompts).toHaveLength(1);

      // The first steer's turn ends, and what waited goes then, in arrival order.
      yield* hooks.prompt("p2", "Steer 1.");
      yield* hooks.stop("p2", "Steered.");
      yield* drain();
      expect(process.prompts).toHaveLength(2);
      expect(process.prompts[1]).toMatch(/Steer 2\.[\s\S]*Queued\./);
    }).pipe(Effect.scoped),
  );

  it.effect("an interrupt answered after the turn ended waits behind the steer", () =>
    Effect.gen(function* () {
      const { verbs, drain, thread, process, hooks } = yield* lateSteersAhead(1, {
        holdInterrupts: true,
      });
      expect(
        (yield* verbs.human.send({
          to: { ref: thread.id },
          body: "Stop.",
          mode: "interrupt",
        })).sent.outcome,
      ).toBe("interrupt-requested");
      yield* process.interrupted(1);
      // The turn ends by itself before Claude answers the interrupt.
      yield* hooks.stop("p1", "Hello.");
      yield* drain({ held: 1 });
      yield* process.ackInterrupt;
      yield* drain();
      expect(process.prompts).toHaveLength(1);

      yield* hooks.prompt("p2", "Steer 1.");
      yield* hooks.stop("p2", "Steered.");
      yield* drain();
      expect(process.prompts).toHaveLength(2);
      expect(process.prompts[1]).toMatch(/Queued\.[\s\S]*Stop\./);
      // Its stop would wait for an answer to an interrupt that this fake holds.
      yield* process.exit(0);
      yield* process.released;
    }).pipe(Effect.scoped),
  );
});

/**
 * The real Claude driver over a fake Agent SDK (`fakeClaudeQuery.ts`), so the Supervisor sees
 * the driver's own account of when a turn runs.
 */
describe("a turn a headless Claude starts by itself (#268)", () => {
  const messageOf = (detail: ThreadDetail, body: string) =>
    detail.recentMessages.find((message) => message.body === body);

  /** A Thread whose first turn ended, then a background command's notice started another. */
  const selfStarted = Effect.gen(function* () {
    const { fake, query } = makeFakeQuery();
    fake.interruptStyle = "result";
    /** The Supervisor has recorded the driver's account of the first turn's result. */
    const resulted = yield* Deferred.make<void>();
    const world = yield* makeWorld({
      projects: { alpha: `[defaults]\nharness = "claude"\nmodel = "${MODEL}"\n` },
      drivers: () => ({
        claude: makeClaudeDriver({ query, claudePath: "/usr/local/bin/claude-fake" }),
      }),
      instrument: (modules) => ({
        ...modules,
        headless: modules.headless.pipe(
          Effect.updateService(
            DaemonEngine,
            afterCommit("turn.result", Deferred.succeed(resulted, undefined).pipe(Effect.asVoid)),
          ),
        ),
      }),
    });
    const thread = createdThread(
      yield* world.dispatch("thread.create", { cwd: world.dir("alpha") }),
    ) as {
      readonly id: string;
    };
    yield* world.verbs.human.send({ to: { ref: thread.id }, body: "Say hello." });
    yield* world.drain();
    yield* Effect.promise(() => fake.untilReceived(1));
    const sessionId = fake.options!.sessionId!;
    const hook = (event: string, input: Record<string, unknown>) =>
      runHook(
        event,
        { session_id: sessionId, hook_event_name: event, ...input },
        fake.options!.env as Record<string, string>,
      );
    yield* hook("UserPromptSubmit", { prompt_id: "p1", prompt: "Say hello." });
    fake.push({ type: "system", subtype: "init", session_id: sessionId });
    fake.push(result({ result: "Hello.", user_message_uuids: [fake.received[0]!.uuid] }));
    yield* hook("Stop", {
      prompt_id: "p1",
      last_assistant_message: "Hello.",
      stop_hook_active: false,
      background_tasks: [],
    });
    yield* Deferred.await(resulted);
    yield* world.drain();
    expect((yield* world.regent.show(thread.id)).turnState).toBe("idle");

    // As the CLI does: the notice, its UserPromptSubmit, then init; the first assistant message
    // comes later.
    fake.push({ type: "system", subtype: "task_notification", task_id: "b1" });
    yield* hook("UserPromptSubmit", { prompt_id: "p2", prompt: "<task-notification>done" });
    fake.push({ type: "system", subtype: "init", session_id: sessionId });
    // The hook alone already reads as working: wait for the driver to have handled init.
    yield* Effect.promise(() => fake.untilDrained());
    return { fake, world, thread };
  });

  it.effect("steers the running turn", () =>
    Effect.gen(function* () {
      const { fake, world, thread } = yield* selfStarted;
      expect(
        (yield* world.verbs.human.send({
          to: { ref: thread.id },
          body: "Also this.",
          mode: "steer",
        })).sent,
      ).toMatchObject({
        outcome: "steer-requested",
      });
      yield* world.drain();
      yield* Effect.promise(() => fake.untilReceived(2));
      const steer = fake.received[1]!;
      expect(steer).toMatchObject({ priority: "next" });
      // The driver reports the steer read, and the Supervisor records its delivery.
      const delivered = yield* watchPeek(
        world.regent.peek(thread.id),
        (e) => e.type === "delivered",
      );
      fake.push({ type: "command_lifecycle", command_uuid: steer.uuid, state: "started" });
      yield* delivered;
      yield* world.drain();
      const detail = yield* world.regent.show(thread.id);
      expect(messageOf(detail, "Also this.")?.status).toBe("delivered");
      expect(messageOf(detail, "Also this.")).toMatchObject({ outcome: "steered" });
      expect(fake.received).toHaveLength(2);
    }).pipe(Effect.scoped),
  );

  it.effect("interrupts the running turn", () =>
    Effect.gen(function* () {
      const { fake, world, thread } = yield* selfStarted;
      expect(
        (yield* world.verbs.human.send({
          to: { ref: thread.id },
          body: "Stop.",
          mode: "interrupt",
        })).sent,
      ).toMatchObject({
        outcome: "interrupt-requested",
      });
      // The interrupt ended the turn: the Message goes in as the next prompt.
      yield* Effect.promise(() => fake.untilReceived(2));
      yield* world.drain();
      expect(fake.interrupts).toBe(1);
      expect(fake.received[1]).toMatchObject({ message: { content: "Stop." } });
      const detail = yield* world.regent.show(thread.id);
      expect(messageOf(detail, "Stop.")?.outcome).toBe("interrupted");
      expect(detail.recentTurns[0]).toMatchObject({ origin: "harness", status: "interrupted" });
    }).pipe(Effect.scoped),
  );
});

describe("a planned daemon stop with a headless Claude Thread (#435)", () => {
  it.effect("closes the database before the grace exit when claude ignores its stop", () =>
    Effect.gen(function* () {
      // Claude never answers the interrupt, and its CLI ignores its input ending and TERM.
      const { fake, query } = makeFakeQuery({ cli: "ignores-stop" });
      fake.interruptStyle = "unanswered";
      const daemonScope = yield* Scope.fork(yield* Effect.scope, "sequential");
      yield* Effect.gen(function* () {
        const world = yield* makeWorld({
          projects: { alpha: `[defaults]\nharness = "claude"\nmodel = "${MODEL}"\n` },
          drivers: () => ({
            claude: makeClaudeDriver({ query, claudePath: "/usr/local/bin/claude-fake" }),
          }),
        });
        const thread = createdThread(
          yield* world.dispatch("thread.create", { cwd: world.dir("alpha") }),
        ) as {
          readonly id: string;
        };
        yield* world.verbs.human.send({ to: { ref: thread.id }, body: "Mid-turn when it stops." });
        yield* world.drain();
        yield* Effect.promise(() => fake.untilReceived(1));
        yield* Effect.promise(() => fake.untilIgnoringStop());
        yield* world.drain();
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
      // The close reaches the Supervisor's shutdown, which interrupts the running turn.
      yield* waitOutsideDaemon(
        "the stopping daemon interrupts claude's turn",
        () => fake.interrupts > 0,
      );
      // The Supervisor's shutdown gives up on claude in time to kill it, so the close is done
      // before the daemon's grace exit fires at STOP_GRACE.
      yield* TestClock.setTime(stopAt + Duration.toMillis(STOP_GRACE) - 1);
      yield* waitOutsideDaemon("the stopping daemon's database writer closes", () => closed);
    }).pipe(Effect.scoped),
  );
});
