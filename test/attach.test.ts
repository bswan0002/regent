/**
 * Attach and detach for pi (ticket #9), driven over the daemon socket as the CLI, the
 * attached-run wrapper, and the pi extension drive it, with a fake driver, a fake layout, and a
 * fake pi that regent's real extension loads into.
 */
// @effect-diagnostics nodeBuiltinImport:off -- A raw socket plays an adapter that stops reading, and the database shows what was pushed to it.
import * as NodeNet from "node:net";
import * as NodeSqlite from "node:sqlite";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { setupAttach, tuiCommand } from "./attachFixture.ts";
import type { FakeProcess } from "./fakeDriver.ts";
import { rejected } from "./harness.ts";
import { readOutsideDaemon } from "./realWait.ts";
import { mergePathEntries } from "../src/env.ts";
import { LAUNCH_VARIABLES } from "../src/headless/launchEnv.ts";
import { MessageSend, type PeekEvent } from "../src/headless/operations.ts";
import { ADAPTER_DELIVERIES } from "../src/attach/operations.ts";
import { statePaths } from "../src/paths.ts";
import { BUILD_VERSION, makeLineSplitter, PROTOCOL_VERSION } from "../src/protocol.ts";

/** The in-process daemon's PATH, which a headless launch gets. */
const runnerPid = process.env.REGENT_TEST_RUNNER_PID;
const daemonPath = process.env["PATH"];

describe("Attach", () => {
  it.effect("opens the layout at once, and the TUI once the idle process has exited", () =>
    Effect.gen(function* () {
      const {
        fake,
        idleThread,
        wrapperFor,
        world: { layout, regent, verbs, drain },
      } = yield* setupAttach({
        driver: {
          holdStops: true,
        },
      });
      const { thread, process } = yield* idleThread;

      expect((yield* verbs.human.attach({ thread: { ref: thread.id } })).attached).toMatchObject({
        outcome: "attaching",
        midTurn: false,
        rexSession: "alpha-rex",
      });
      yield* process.stopRequest;
      // The layout runs while the process is still stopping (#501): its wrapper waits.
      yield* layout.opened(1);
      expect(process.exited).toBe(false);
      expect((yield* regent.show(thread.id)).mode).toBe("attached");
      const { request, layout: command } = layout.opens[0]!;
      expect(command).toBeUndefined();
      expect(request.command).toContain(`REGENT_TEST_RUNNER_PID=${runnerPid}`);
      expect(request).toMatchObject({
        thread: { id: thread.id },
        project: { name: "alpha", rexSession: "alpha-rex" },
        harness: "pi",
      });
      const wrapper = wrapperFor(request);
      // The wrapper waits for the exit: the yield holds it, so the attach is still handing off.
      const claiming = yield* wrapper.ready().pipe(Effect.forkScoped);
      expect((yield* regent.show(thread.id)).attach?.status).toBe("handoff");

      yield* process.exit(0);
      expect(yield* Fiber.join(claiming)).toMatchObject({
        command: tuiCommand("pi"),
        args: ["--session", process.sessionRef, "--model", process.spec.model],
      });
      yield* wrapper.started;
      yield* drain();
      const detail = yield* regent.show(thread.id);
      expect(detail.lease).toMatchObject({ holder: "attached", pid: globalThis.process.pid });
      expect(detail.attach).toMatchObject({ status: "running", block: "block:test" });
      // No headless process starts while the TUI holds the lease.
      expect(fake.processes).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("delivers what waits once the TUI starts, when its adapter registered first", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        wrapperFor,
        loadExtension,
        world: { layout, regent, verbs, drain },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      yield* verbs.human.attach({ thread: { ref: thread.id } });
      yield* layout.opened(1);
      const wrapper = wrapperFor(layout.opens[0]!.request);
      const tui = yield* wrapper.ready();
      // A Message sent while the TUI opens waits for it.
      expect(
        (yield* verbs.human.send({ to: { ref: thread.id }, body: "For the TUI." })).sent.outcome,
      ).toBe("queued");

      // pi loads regent's extension, whose adapter registers before the wrapper reports the start.
      const pi = loadExtension(wrapper.env, tui.args[1]!);
      yield* pi.emit("session_start", { reason: "startup" });
      yield* readOutsideDaemon(
        "the pi extension's adapter registers with the daemon over its own socket",
        regent.show(thread.id),
        (detail) => detail.attach?.adapter === true,
      );
      // The user types before the start is recorded: pi, which regent steers, takes what waits
      // all the same, queued behind that turn.
      yield* pi.humanTypes;
      yield* drain();
      expect(pi.sent).toEqual([]);

      yield* wrapper.started;
      yield* pi.received(1);
      expect(pi.sent[0]).toMatchObject({ content: "For the TUI." });
    }).pipe(Effect.scoped),
  );

  it.effect("births a Thread with no session yet in the TUI, on a session file regent names", () =>
    Effect.gen(function* () {
      // `regent create --attach`, or a pre-start hook's attach: the Thread has had no Message.
      const {
        fake,
        attachRunning,
        world: { regent, verbs, drain },
      } = yield* setupAttach();
      const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
      const { wrapper, pi, tui } = yield* attachRunning(thread.id);
      const session = (yield* regent.show(thread.id)).session.current as string;
      // Where pi would put a new session for the Thread's cwd.
      expect(session).toMatch(
        /\/pi-agent\/sessions\/--[^/]*-alpha--\/\d{4}-\d\d-\d\dT[\d-]+Z_[0-9a-f-]{36}\.jsonl$/,
      );
      expect(tui.args.slice(0, 2)).toEqual(["--session", session]);

      // The first Message reaches the TUI through the extension.
      expect(
        (yield* verbs.human.send({ to: { ref: thread.id }, body: "First task." })).sent,
      ).toMatchObject({ outcome: "woke" });
      yield* pi.received(1);
      yield* pi.runsDelivery(pi.sent[0]!.deliveryId);
      yield* pi.settles();
      yield* drain();
      const detail = yield* regent.show(thread.id);
      expect(detail.recentTurns).toEqual([
        expect.objectContaining({ origin: "regent", status: "completed" }),
      ]);

      // Detached, it resumes that session headless.
      yield* wrapper.exited(0);
      yield* drain();
      expect((yield* regent.show(thread.id)).mode).toBe("headless");
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Next." });
      yield* drain();
      expect(fake.processes).toHaveLength(1);
      expect(fake.latest.spec).toMatchObject({ sessionRef: session, mustResume: true });
    }).pipe(Effect.scoped),
  );

  it.effect("gives the wrapper the TUI's command line and env with the role's [launch]", () =>
    Effect.gen(function* () {
      const {
        fake,
        wrapperFor,
        world: { layout, verbs, drain },
      } = yield* setupAttach({
        projectToml: `[roles.launcher.launch]\nargs = ["--thinking", "high"]\nenv = { ROLE_VAR = "yes" }\n`,
      });
      const thread = (yield* verbs.human.create({ where: { project: "alpha" }, role: "launcher" }))
        .thread;
      yield* verbs.human.send({ to: { ref: thread.id }, body: "First task." });
      yield* drain();
      const process = fake.latest;
      expect(process.spec.threadId).toBe(thread.id);
      yield* process.startTurn;
      yield* process.endTurn("completed", "Did it.");
      yield* process.handled;

      yield* verbs.human.attach({ thread: { ref: thread.id } });
      yield* process.stopRequest;
      yield* process.exit(0);
      yield* layout.opened(1);
      const wrapper = wrapperFor(layout.opens[0]!.request);
      expect(yield* wrapper.ready()).toEqual({
        command: tuiCommand("pi"),
        args: [
          "--session",
          process.sessionRef,
          "--model",
          process.spec.model,
          "--thinking",
          "high",
        ],
        cwd: expect.any(String),
      });
      // The environment its headless process got, from the daemon, never the pane's (#497).
      // The daemon's PATH, each entry once.
      expect(wrapper.threadEnv).toMatchObject({
        ROLE_VAR: "yes",
        PATH: mergePathEntries(daemonPath),
      });
      expect(wrapper.threadEnv).toEqual(
        Object.fromEntries(
          Object.entries(process.spec.env).filter(([name]) => !LAUNCH_VARIABLES.includes(name)),
        ),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("gives an attached Claude TUI the Thread's effort over the role's env (#808)", () =>
    Effect.gen(function* () {
      const {
        wrapperFor,
        world: { layout, verbs },
      } = yield* setupAttach({
        harness: "claude",
        projectToml: `[roles.launcher.launch]\nenv = { CLAUDE_CODE_EFFORT_LEVEL = "low", ROLE_VAR = "yes" }\n`,
      });
      // Attached before its first turn, so the TUI is the Thread's first launch.
      const attachedEnv = (effort: string | undefined) =>
        Effect.gen(function* () {
          const thread = (yield* verbs.human.create({
            where: { project: "alpha" },
            role: "launcher",
            overrides: { effort },
          })).thread;
          yield* verbs.human.attach({ thread: { ref: thread.id } });
          yield* layout.opened(layout.opens.length + 1);
          const wrapper = wrapperFor(layout.opens.at(-1)!.request);
          yield* wrapper.ready();
          return wrapper.threadEnv;
        });
      expect(yield* attachedEnv("high")).toMatchObject({
        CLAUDE_CODE_EFFORT_LEVEL: "high",
        ROLE_VAR: "yes",
      });
      // With no effort, the role's env reaches the TUI as it is.
      expect(yield* attachedEnv(undefined)).toMatchObject({
        CLAUDE_CODE_EFFORT_LEVEL: "low",
        ROLE_VAR: "yes",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("interrupts a mid-turn Thread at its next tool boundary and continues in the TUI", () =>
    Effect.gen(function* () {
      // As pi's abort does, the interrupt resolves once the turn has ended.
      const {
        fake,
        attachRunning,
        world: { layout, regent, verbs, drain },
      } = yield* setupAttach({
        driver: {
          holdInterrupts: true,
        },
      });
      const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Long task." });
      yield* drain();
      expect(fake.processes).toHaveLength(1);
      const process = fake.latest;
      expect(process.prompts).toHaveLength(1);
      yield* process.startTurn;
      yield* process.handled;
      expect((yield* regent.show(thread.id)).turnState).toBe("working");

      const boundary = yield* awaitingToolBoundary(regent.peek(thread.id));
      const fiber = yield* attachRunning(thread.id).pipe(Effect.forkScoped);
      // The attach waits for the turn's next tool boundary, and its layout opens meanwhile (#501).
      yield* boundary;
      yield* layout.opened(1);
      expect(process.interrupts).toBe(0);

      yield* process.activity({ kind: "tool-ended", tool: "bash", isError: false });
      yield* process.interrupted(1);
      yield* process.endTurn("interrupted", "Halfway through.");
      yield* process.ackInterrupt;
      const { pi } = yield* Fiber.join(fiber);

      // The extension delivers a continuation saying where the turn stopped.
      yield* pi.received(1);
      expect(pi.sent[0]!.content).toMatch(/The human attached to this session/);
      expect(pi.sent[0]!.content).toMatch(/Halfway through\./);
      expect(pi.sent[0]!.content).toMatch(/Continue where you left off/);
      yield* pi.runsDelivery(pi.sent[0]!.deliveryId);
      yield* drain();
      const detail = yield* regent.show(thread.id);
      expect(detail.recentTurns).toHaveLength(2);
      expect(detail.recentTurns[0]).toMatchObject({ origin: "continuation", status: "open" });
      expect(detail.recentTurns[1]).toMatchObject({ status: "interrupted" });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "leaves a delivery sent before the attach to the process that has it, so it runs once (#379)",
    () =>
      Effect.gen(function* () {
        const {
          fake,
          attachRunning,
          world: { verbs, drain },
        } = yield* setupAttach({
          driver: {
            holdStops: true,
          },
        });
        const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
        // The process has the prompt, and the delivery's effect has not returned yet.
        fake.holdNextWrites(1, "after-send");
        yield* verbs.human.send({ to: { ref: thread.id }, body: "Only once." });
        yield* fake.writeHeld;
        const process = fake.latest;
        expect(process.prompts).toHaveLength(1);

        const attaching = yield* attachRunning(thread.id).pipe(Effect.forkScoped);
        yield* process.stopRequest;
        // The harness reads the prompt before it exits.
        yield* process.startTurn;
        yield* process.endTurn("completed", "Did it once.");
        yield* process.handled;
        yield* process.exit(0);
        const { wrapper, pi } = yield* Fiber.join(attaching);
        yield* drain();
        yield* wrapper.exited(0);
        yield* drain();

        const reached = [...fake.prompts, ...pi.sent.map((sent) => String(sent.content))].filter(
          (text) => text.includes("Only once."),
        );
        expect(reached).toHaveLength(1);
      }).pipe(Effect.scoped),
  );

  it.effect("focuses the TUI of an already attached Thread", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        attachRunning,
        world: { layout, verbs, drain },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      yield* attachRunning(thread.id);
      expect(
        (yield* verbs.human.attach({ thread: { ref: thread.id }, origin: "block:tree" })).attached,
      ).toMatchObject({ outcome: "focused" });
      yield* drain();
      expect(layout.focuses).toEqual(["block:test"]);
      // The origin says which Rex apps show the block.
      expect(layout.focusOrigins).toEqual(["block:tree"]);
      expect(layout.opens).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses to archive an attached Thread", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        attachRunning,
        world: { regent },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      yield* attachRunning(thread.id);
      expect(yield* rejected(regent.archive(thread.id))).toMatchObject({
        error: { code: "rejected", message: expect.stringMatching(/is attached/) },
      });
    }).pipe(Effect.scoped),
  );

  /**
   * #122: a pi Thread's process crashes mid-turn while its attach yields it. Its TUI gets one
   * continuation for the cut turn, the crash's, and no headless process starts.
   */
  const crashDuringHandoff = (
    crash: (process: FakeProcess) => Effect.Effect<void>,
    options: { readonly holdInterrupts?: boolean } = {},
  ) =>
    Effect.gen(function* () {
      const {
        fake,
        wrapperFor,
        loadExtension,
        world: { layout, regent, verbs, drain },
      } = yield* setupAttach({ driver: options });
      const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Long task." });
      yield* drain();
      expect(fake.processes).toHaveLength(1);
      const process = fake.latest;
      expect(process.prompts).toHaveLength(1);
      yield* process.startTurn;
      yield* process.handled;
      expect((yield* regent.show(thread.id)).turnState).toBe("working");
      const boundary = yield* awaitingToolBoundary(regent.peek(thread.id));
      yield* verbs.human.attach({ thread: { ref: thread.id } });
      yield* boundary;

      yield* crash(process);
      yield* process.released;
      // The continuation waits for the TUI.
      const crashed = yield* regent.messages(thread.id);
      expect(crashed).toHaveLength(2);
      expect(crashed[1]).toEqual([
        expect.stringMatching(/headless process exited unexpectedly/),
        "queued",
        "pending",
      ]);
      // The handoff's wait for the interrupt's answer runs out on the clock: with no advance,
      // a handoff that waits out a timeout never opens the layout. Its timer is set by the time
      // the crash is recorded.
      if (options.holdInterrupts === true) yield* TestClock.adjust("15 seconds");
      yield* layout.opened(1);
      const wrapper = wrapperFor(layout.opens[0]!.request);
      const tui = yield* wrapper.ready();
      yield* wrapper.started;
      const pi = loadExtension(wrapper.env, tui.args[1]!);
      yield* pi.emit("session_start", { reason: "startup" });

      yield* pi.received(1);
      expect(pi.sent[0]!.content).toMatch(/headless process exited unexpectedly/);
      yield* pi.runsDelivery(pi.sent[0]!.deliveryId);
      yield* pi.settles();
      yield* drain();
      expect((yield* regent.show(thread.id)).turnState).toBe("idle");
      // Nothing regent sent is left to go out later.
      expect(pi.sent).toHaveLength(1);
      expect((yield* regent.messages(thread.id)).map((message) => message[2])).toEqual([
        "delivered",
        "delivered",
      ]);
      expect(fake.processes).toHaveLength(1);
    }).pipe(Effect.scoped);

  it.effect("hands the TUI the continuation of a crash before the tool boundary", () =>
    crashDuringHandoff((process) => process.exit(1)),
  );

  it.effect("hands the TUI the continuation of a crash before the interrupt is answered", () =>
    crashDuringHandoff(
      (process) =>
        Effect.gen(function* () {
          yield* process.activity({ kind: "tool-ended", tool: "bash", isError: false });
          yield* process.interrupted(1);
          yield* process.exit(1);
        }),
      // The interrupt is never answered: the handoff goes on once its wait times out.
      { holdInterrupts: true },
    ),
  );

  it.effect("gives up an attach whose TUI never starts, and the Thread stays headless", () =>
    Effect.gen(function* () {
      const {
        fake,
        idleThread,
        world: { layout, regent, verbs, drain },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      // The layout returns at once, and no wrapper ever reports.
      yield* verbs.human.attach({ thread: { ref: thread.id } });
      yield* layout.opened(1);
      yield* verbs.human.send({ to: { ref: thread.id }, body: "While it opens." });
      yield* drain();
      const opened = yield* Clock.currentTimeMillis;
      expect(fake.processes).toHaveLength(1);
      // Detach delivers what waited, headless, once the open times out.
      yield* drain({ advance: true });
      expect(fake.processes).toHaveLength(2);
      expect(fake.latest.startedAt).toBe(opened + 60_000);
      const detail = yield* regent.show(thread.id);
      expect(detail.mode).toBe("headless");
      expect(detail.attach).toBeNull();
      expect(fake.latest.prompts).toEqual(["While it opens."]);
    }).pipe(Effect.scoped),
  );
});

describe("Messages to an attached pi Thread", () => {
  it.effect("go through the extension, and a turn the user typed counts as theirs", () =>
    Effect.gen(function* () {
      const {
        fake,
        idleThread,
        attachRunning,
        world: { regent, verbs, drain },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      const { pi } = yield* attachRunning(thread.id);

      expect(
        (yield* verbs.human.send({ to: { ref: thread.id }, body: "Hello TUI." })).sent.outcome,
      ).toBe("woke");
      yield* pi.received(1);
      expect(pi.sent[0]).toMatchObject({ content: "Hello TUI.", deliverAs: "followUp" });
      yield* pi.runsDelivery(pi.sent[0]!.deliveryId);
      yield* drain();
      expect(yield* regent.messages(thread.id)).toContainEqual([
        "Hello TUI.",
        expect.any(String),
        "delivered",
      ]);
      yield* pi.settles();
      yield* drain();
      expect((yield* regent.show(thread.id)).turnState).toBe("idle");

      yield* pi.humanTypes;
      yield* drain();
      const detail = yield* regent.show(thread.id);
      expect(detail.recentTurns[0]?.origin).toBe("human");
      expect(detail.recentTurns[1]).toMatchObject({ origin: "regent", status: "completed" });
      expect(fake.processes).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("steer into the running turn, and count as steered once pi reads them", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        attachRunning,
        world: { regent, verbs, drain },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      const { pi } = yield* attachRunning(thread.id);
      yield* pi.humanTypes;
      yield* drain();
      expect((yield* regent.show(thread.id)).turnState).toBe("working");

      expect(
        (yield* verbs.human.send({ to: { ref: thread.id }, body: "Also this.", mode: "steer" }))
          .sent.outcome,
      ).toBe("steer-requested");
      yield* pi.received(1);
      expect(pi.sent[0]).toMatchObject({ deliverAs: "steer" });
      yield* pi.reads(pi.sent[0]!.deliveryId);
      yield* drain();
      expect(yield* regent.messages(thread.id)).toContainEqual([
        "Also this.",
        "steered",
        "delivered",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("lose no delivery to an adapter that stops reading and falls behind", () =>
    Effect.gen(function* () {
      // Every stream the engine bounds holds 5 events here, so 40 overflow it.
      const {
        idleThread,
        attachRunning,
        world: { regent, verbs, stateDir, drain },
      } = yield* setupAttach({
        streamBuffer: 5,
      });
      const { thread } = yield* idleThread;
      const { pi, wrapper, tui } = yield* attachRunning(thread.id);
      yield* pi.humanTypes;
      yield* drain();
      expect((yield* regent.show(thread.id)).turnState).toBe("working");

      // A second adapter for the Thread takes over, as after a pi session switch. Its process
      // then stops reading, so the daemon's writes back up behind it.
      const adapter = yield* rawAdapter(wrapper.env.REGENT_SOCKET, {
        threadId: thread.id,
        token: wrapper.env.REGENT_TOKEN,
        session: tui.args[1]!,
      });
      yield* verbs.human.send({ to: { ref: thread.id }, body: "First.", mode: "steer" });
      yield* adapter.received(1);
      adapter.socket.pause();

      // Each steer is too big for the socket's buffers to hide.
      const count = 40;
      const padding = "x".repeat(20_000);
      for (let i = 1; i <= count; i++) {
        yield* verbs.human.send({
          to: { ref: thread.id },
          body: `Steer ${i}. ${padding}`,
          mode: "steer",
        });
      }
      // Every steer is pushed before the adapter reads again.
      yield* drain();
      expect(deliveries(stateDir, thread.id).scheduled).toBe(0);
      const pushed = deliveries(stateDir, thread.id).sent;
      expect(pushed).toBeGreaterThan(5);
      adapter.socket.resume();
      yield* adapter.received(pushed);
      // Nothing more was pushed after the drain, so nothing more can arrive.
      expect(deliveries(stateDir, thread.id).sent).toBe(pushed);
      expect(adapter.events.filter((event) => event.type !== "deliver")).toEqual([]);
      expect(adapter.events).toHaveLength(pushed);
      const prompts = adapter.events.map((event) => event.prompt ?? "").join("\n");
      for (let i = 1; i <= count; i++) expect(prompts).toContain(`Steer ${i}. `);
    }).pipe(Effect.scoped),
  );

  it.effect("reach a TUI's adapter with their skills asked for as text, whole and in order", () =>
    Effect.gen(function* () {
      const { world, idleThread, attachRunning } = yield* setupAttach();
      const { thread } = yield* idleThread;
      const { wrapper, tui } = yield* attachRunning(thread.id);
      const adapter = yield* rawAdapter(wrapper.env.REGENT_SOCKET, {
        threadId: thread.id,
        token: wrapper.env.REGENT_TOKEN,
        session: tui.args[1]!,
      });
      const skill = (target: string, start: number) => ({
        kind: "skill" as const,
        target,
        start,
        end: start + target.length + 1,
      });
      yield* world.client.dispatch(
        MessageSend,
        { body: "@review it, then @tdd the fix", mentions: [skill("review", 0), skill("tdd", 17)] },
        { threadId: thread.id },
      );
      yield* world.drain();
      yield* adapter.received(1);
      expect(adapter.events[0]?.prompt).toMatch(
        /^`review` it, then `tdd` the fix\n\n\[regent: `review`, `tdd` above are skills .* Load each one/,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("interrupt the running turn through the extension, then deliver", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        attachRunning,
        world: { regent, verbs, drain },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      const { pi } = yield* attachRunning(thread.id);
      yield* pi.humanTypes;
      yield* drain();
      expect((yield* regent.show(thread.id)).turnState).toBe("working");

      expect(
        (yield* verbs.human.send({ to: { ref: thread.id }, body: "Stop now.", mode: "interrupt" }))
          .sent.outcome,
      ).toBe("interrupt-requested");
      yield* pi.aborted(1);
      yield* pi.settles(true);
      yield* pi.received(1);
      expect(pi.sent[0]).toMatchObject({ content: "Stop now.", deliverAs: "followUp" });
    }).pipe(Effect.scoped),
  );

  it.effect("go back to the inbox when pi drops a steer it never read", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        attachRunning,
        world: { regent, verbs, drain },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      const { pi } = yield* attachRunning(thread.id);
      yield* pi.humanTypes;
      yield* drain();
      expect((yield* regent.show(thread.id)).turnState).toBe("working");
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Steer me.", mode: "steer" });
      yield* pi.received(1);
      // The user's Esc drops the unread steer, and holds the inbox until they speak again.
      yield* pi.settles(true);
      yield* drain();
      // Still pending once the daemon is idle: nothing pushed it again.
      expect(yield* regent.messages(thread.id)).toContainEqual(["Steer me.", "queued", "pending"]);
      expect(pi.sent).toHaveLength(1);
      yield* pi.humanTypes;
      yield* pi.settles();
      yield* pi.received(2);
      expect(pi.sent[1]!.content).toBe("Steer me.");
    }).pipe(Effect.scoped),
  );

  // #114: pi reports what the user types as `input`, which may start no turn (pi queues input behind
  // a running one). This test sends `input` alone, so only the ledger's `human-spoke` can release.
  it.effect("input the user types releases what the Thread's child held, and delivers it", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach({ config: "wake_budget = 1\n" });
      const {
        fake,
        world: { regent, drain },
      } = fixture;
      const { thread, process } = yield* fixture.idleThread;
      const link = yield* fixture.world.linkOf(process);
      yield* link.create({ task: "Work.", name: "kid" });
      const kid = yield* regent.show("kid");
      const kidProcess = yield* fixture.world.processOf(fake, kid.id);
      yield* drain();
      expect(kidProcess.prompts).toHaveLength(1);
      // The Request spent kid's one wake. It holds the parent's next plain Message.
      yield* kidProcess.startTurn;
      yield* kidProcess.endTurn("interrupted", "half");
      yield* kidProcess.handled;
      expect((yield* link.send({ to: "kid", body: "Also this." })).text).toMatch(/^Held:/);
      const { pi } = yield* fixture.attachRunning(thread.id);

      yield* pi.emit("input", { source: "interactive", text: "Carry on." });
      yield* drain();
      expect(kidProcess.prompts).toHaveLength(2);
      expect(kidProcess.prompts[1]).toContain("Also this.");
      expect(yield* regent.show(kid.id)).toMatchObject({ wakeBudgetLeft: 1, heldCount: 0 });
    }).pipe(Effect.scoped),
  );
});

describe("the pi extension", () => {
  it.effect("counts a turn whose answer finished before an abort landed as completed", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        attachRunning,
        world: { regent, verbs, drain },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      const { pi } = yield* attachRunning(thread.id);
      yield* pi.humanTypes;
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Later." });
      // `/quit` during pi's settle: the answer is whole, but pi reports the run aborted.
      yield* pi.emit("message_end", {
        message: { role: "assistant", content: "All done.", stopReason: "stop" },
      });
      yield* pi.emit("agent_settled", { aborted: true });
      yield* drain();
      const detail = yield* regent.show(thread.id);
      expect(detail.recentTurns[0]).toMatchObject({ status: "completed", finalText: "All done." });
      // Not the user's stop, so the inbox is not held.
      yield* pi.received(1);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "holds the inbox after the user's Esc even when pi leaves out agent_settled.aborted",
    () =>
      Effect.gen(function* () {
        const {
          idleThread,
          attachRunning,
          world: { regent, verbs, drain },
        } = yield* setupAttach();
        const { thread } = yield* idleThread;
        const { pi } = yield* attachRunning(thread.id);
        yield* pi.humanTypes;
        yield* verbs.human.send({ to: { ref: thread.id }, body: "Wait for the user." });
        yield* pi.emit("message_end", {
          message: { role: "assistant", content: "", stopReason: "aborted" },
        });
        yield* pi.emit("turn_end", { outcome: "aborted" });
        yield* pi.emit("agent_settled", {});
        yield* drain();
        const detail = yield* regent.show(thread.id);
        expect(detail.recentTurns[0]).toMatchObject({ status: "interrupted" });
        // Still pending once the daemon is idle: nothing pushed it.
        expect(yield* regent.messages(thread.id)).toContainEqual([
          "Wait for the user.",
          "queued",
          "pending",
        ]);
        expect(pi.sent).toHaveLength(0);
      }).pipe(Effect.scoped),
  );

  it.effect("follows a session switch in the attached TUI", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        attachRunning,
        loadExtension,
        world: { regent, verbs, drain },
      } = yield* setupAttach();
      const { thread, process } = yield* idleThread;
      const { pi, wrapper } = yield* attachRunning(thread.id);
      // `/new`: pi shuts the old extension down and loads it again for the new session.
      yield* pi.emit("session_shutdown", { reason: "new" });
      const next = loadExtension(wrapper.env, "/fake/sessions/new.jsonl");
      yield* next.emit("session_start", {
        reason: "new",
        previousSessionFile: process.sessionRef,
      });
      const detail = yield* readOutsideDaemon(
        "the new pi extension's adapter registers with the daemon over its own socket",
        regent.show(thread.id),
        (detail) =>
          detail.session.current === "/fake/sessions/new.jsonl" && detail.attach?.adapter === true,
      );
      yield* drain();
      expect(detail.session.superseded).toContain(process.sessionRef);
      expect(
        (yield* verbs.human.send({ to: { ref: thread.id }, body: "In the new session." })).sent
          .outcome,
      ).toBe("woke");
      yield* next.received(1);
      expect(pi.sent).toHaveLength(0);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "delivers what waits to an adapter that takes over mid-turn, though a steer is still unread",
    () =>
      Effect.gen(function* () {
        const {
          idleThread,
          attachRunning,
          loadExtension,
          world: { regent, verbs, drain },
        } = yield* setupAttach();
        const { thread, process } = yield* idleThread;
        const { pi, wrapper } = yield* attachRunning(thread.id);
        yield* pi.humanTypes;
        yield* drain();
        expect((yield* regent.show(thread.id)).turnState).toBe("working");
        // pi is steered while attached, so this delivery is under way until pi reads it.
        yield* verbs.human.send({ to: { ref: thread.id }, body: "Steer me.", mode: "steer" });
        yield* pi.received(1);
        yield* verbs.human.send({ to: { ref: thread.id }, body: "Queued.", mode: "queue" });
        yield* drain();
        expect(yield* regent.messages(thread.id)).toContainEqual([
          "Queued.",
          expect.any(String),
          "pending",
        ]);

        // A session switch: a second adapter takes over the running attach.
        yield* pi.emit("session_shutdown", { reason: "new" });
        const next = loadExtension(wrapper.env, "/fake/sessions/new.jsonl");
        yield* next.emit("session_start", {
          reason: "new",
          previousSessionFile: process.sessionRef,
        });

        // What waited goes to it at once, though the steer is still under way: the adapter's
        // delivery does not wait for other deliveries to finish (#283).
        yield* next.received(1);
        expect(next.sent[0]).toMatchObject({ content: "Queued.", deliverAs: "followUp" });
        expect(pi.sent).toHaveLength(1);
        expect(yield* regent.messages(thread.id)).toContainEqual([
          "Steer me.",
          "steer-requested",
          "delivering",
        ]);
      }).pipe(Effect.scoped),
  );
});

describe("Detach", () => {
  it.effect("resumes a Thread whose TUI closed mid-turn headless, with a continuation", () =>
    Effect.gen(function* () {
      const {
        fake,
        idleThread,
        attachRunning,
        world: { regent, drain },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      const { pi, wrapper } = yield* attachRunning(thread.id);
      yield* pi.humanTypes;
      yield* drain();
      expect((yield* regent.show(thread.id)).turnState).toBe("working");

      // The block closed: pi went down with no agent_settled, and the wrapper reports the exit.
      yield* wrapper.exited(129);
      yield* drain();
      expect(fake.processes).toHaveLength(2);
      expect(fake.latest.prompts).toHaveLength(1);
      expect(fake.latest.prompts[0]).toMatch(/TUI the human had open on this session closed/);
      expect(fake.latest.prompts[0]).toMatch(/Continue where you left off/);
      const detail = yield* regent.show(thread.id);
      expect(detail.mode).toBe("headless");
      expect(detail.recentTurns.find((turn) => turn.origin === "human")).toMatchObject({
        status: "interrupted",
      });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "leaves a Thread idle after the user stopped its turn, and holds its inbox until they speak",
    () =>
      Effect.gen(function* () {
        const {
          fake,
          idleThread,
          attachRunning,
          world: { regent, verbs, drain },
        } = yield* setupAttach();
        const { thread } = yield* idleThread;
        const { pi, wrapper } = yield* attachRunning(thread.id);
        yield* pi.humanTypes;
        yield* drain();
        expect((yield* regent.show(thread.id)).turnState).toBe("working");
        expect(
          (yield* verbs.human.send({ to: { ref: thread.id }, body: "Queued for later." })).sent
            .outcome,
        ).toBe("queued");

        yield* pi.settles(true);
        yield* drain();
        expect((yield* regent.show(thread.id)).recentTurns[0]?.status).toBe("interrupted");
        yield* wrapper.exited(0);
        yield* drain();
        expect((yield* regent.show(thread.id)).mode).toBe("headless");
        expect(fake.processes).toHaveLength(1);
        expect(pi.sent).toHaveLength(0);

        // The user speaking releases them.
        expect(
          (yield* verbs.human.send({ to: { ref: thread.id }, body: "Now go." })).sent.outcome,
        ).toBe("woke");
        yield* drain();
        expect(fake.processes).toHaveLength(2);
        expect(fake.latest.prompts).toHaveLength(1);
        expect(fake.latest.prompts[0]).toMatch(/Queued for later\.[\s\S]*Now go\./);
      }).pipe(Effect.scoped),
  );

  it.effect("leaves an idle Thread idle, and delivers what queued while it was attached", () =>
    Effect.gen(function* () {
      const {
        fake,
        idleThread,
        wrapperFor,
        world: { layout, verbs, drain },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      yield* verbs.human.attach({ thread: { ref: thread.id } });
      yield* layout.opened(1);
      const wrapper = wrapperFor(layout.opens[0]!.request);
      yield* wrapper.ready();
      yield* wrapper.started;
      // The TUI's adapter never connected, so the Message waited.
      expect(
        (yield* verbs.human.send({ to: { ref: thread.id }, body: "Waited for you." })).sent.outcome,
      ).toBe("queued");
      yield* wrapper.exited(0);
      yield* drain();
      expect(fake.processes).toHaveLength(2);
      expect(fake.latest.prompts).toEqual(["Waited for you."]);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a second wrapper for the same attach", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        wrapperFor,
        here,
        world: { layout, verbs, dispatch },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      yield* verbs.human.attach({ thread: { ref: thread.id } });
      yield* layout.opened(1);
      const wrapper = wrapperFor(layout.opens[0]!.request);
      yield* wrapper.ready();
      // A second `--here` finds the attach taken.
      expect(yield* here(thread.id).claim).toMatchObject({
        _tag: "Elsewhere",
        attach: { outcome: "pending" },
      });
      // A wrapper report without the first wrapper's token is refused.
      const forged = dispatch(
        "attach.wrapper-ready",
        { attachId: wrapper.attachId, token: "forged", pid: 1, processStart: "", block: "block:x" },
        thread.id,
      );
      expect(yield* rejected(forged)).toMatchObject({ error: { code: "rejected" } });
    }).pipe(Effect.scoped),
  );

  it.effect("Detaches a Thread whose TUI is gone when its wrapper never reports the exit", () =>
    Effect.gen(function* () {
      const {
        fake,
        idleThread,
        wrapperFor,
        world: { layout, regent, verbs, drain },
      } = yield* setupAttach();
      const { thread } = yield* idleThread;
      yield* verbs.human.attach({ thread: { ref: thread.id } });
      yield* layout.opened(1);
      const wrapper = wrapperFor(layout.opens[0]!.request);
      yield* wrapper.ready();
      // A pid no process has: the TUI and its wrapper were killed with the Rex block.
      yield* wrapper.startedAs(2_147_483_000, "never");
      yield* verbs.human.send({ to: { ref: thread.id }, body: "After the TUI." });
      yield* drain();
      const started = yield* Clock.currentTimeMillis;
      expect(fake.processes).toHaveLength(1);
      // The pid watch sees it gone on its first run, 2 s on, and detaches it on its second, when
      // detach delivers what waited, headless.
      yield* drain({ advance: true });
      expect(fake.processes).toHaveLength(2);
      expect(fake.latest.startedAt).toBe(started + 4_000);
      expect(fake.latest.prompts).toEqual(["After the TUI."]);
      expect((yield* regent.show(thread.id)).mode).toBe("headless");
    }).pipe(Effect.scoped),
  );
});

/**
 * Subscribes to the Thread's peek, and once it is live returns what resolves when the peek shows
 * an attach waiting for the turn's next tool boundary. The peek reaches the test over the socket,
 * so `drain` does not cover it.
 */
const awaitingToolBoundary = <E>(peek: Stream.Stream<PeekEvent, E>) =>
  Effect.gen(function* () {
    const live = yield* Deferred.make<void>();
    const fiber = yield* peek.pipe(
      Stream.tap(() => Deferred.succeed(live, undefined)),
      Stream.filter((event) => "kind" in event && event.kind === "awaiting-tool-boundary"),
      Stream.runHead,
      Effect.forkScoped,
    );
    yield* Deferred.await(live);
    return Fiber.join(fiber).pipe(Effect.asVoid);
  });

/** How many of the Thread's deliveries wait to be pushed, and how many went out. */
const deliveries = (stateDir: string, threadId: string) => {
  const db = new NodeSqlite.DatabaseSync(statePaths(stateDir).database, { readOnly: true });
  try {
    return db
      .prepare(
        `SELECT count(*) FILTER (WHERE status = 'scheduled') AS scheduled,
                count(*) FILTER (WHERE status = 'sent') AS sent
         FROM deliveries WHERE thread_id = ?`,
      )
      .get(threadId) as { readonly scheduled: number; readonly sent: number };
  } finally {
    db.close();
  }
};

/**
 * An adapter on a raw socket, so the test can stop it reading: the daemon client drains its
 * socket whatever its reader does.
 */
const rawAdapter = (
  socketPath: string,
  from: { readonly threadId: string; readonly token: string; readonly session: string },
) =>
  Effect.gen(function* () {
    const events: Array<{ readonly type: string; readonly prompt?: string }> = [];
    const arrived = yield* Queue.unbounded<void, Cause.Done>();
    const socket = yield* Effect.acquireRelease(
      Effect.sync(() => NodeNet.createConnection(socketPath)),
      (socket) => Effect.sync(() => socket.destroy()),
    );
    socket.setEncoding("utf8");
    socket.on(
      "data",
      makeLineSplitter((line) => {
        const frame = JSON.parse(line) as { readonly id?: string; readonly event?: never };
        if (frame.id === "deliveries" && frame.event !== undefined) {
          events.push(frame.event);
          Queue.offerUnsafe(arrived, undefined);
        }
      }),
    );
    const send = (frame: unknown) => socket.write(`${JSON.stringify(frame)}\n`);
    send({
      type: "hello",
      protocol: PROTOCOL_VERSION,
      build: BUILD_VERSION,
      client: "adapter",
      adapter: { ...from, harness: "pi" },
    });
    send({
      id: "deliveries",
      call: { type: "subscribe", name: ADAPTER_DELIVERIES, input: { from } },
    });
    let taken = 0;
    return {
      socket,
      events,
      /** Resolves once the socket has read `count` frames in all. */
      received: (count: number) =>
        Effect.gen(function* () {
          for (; taken < count; taken++) yield* Queue.take(arrived);
        }),
    };
  });

describe("Detach settles what the TUI's adapter was handed (#414)", () => {
  /** An attached pi Thread whose TUI was pushed `body`, which the session never shows read. */
  const handed = (body: string) =>
    Effect.gen(function* () {
      const setup = yield* setupAttach();
      const { thread } = yield* setup.idleThread;
      const { pi, wrapper } = yield* setup.attachRunning(thread.id);
      yield* setup.world.verbs.human.send({ to: { ref: thread.id }, body });
      yield* pi.received(1);
      yield* setup.world.drain();
      const asked: Array<string> = [];
      return { ...setup, thread, pi, wrapper, asked };
    });

  it.effect("delivers once, headless, a Message the TUI was handed and never showed", () =>
    Effect.gen(function* () {
      const {
        fake,
        thread,
        pi,
        wrapper,
        asked,
        world: { regent, settleWith, drain },
      } = yield* handed("Not shown yet.");
      settleWith((delivery) => {
        asked.push(delivery.text);
        return "unread";
      });

      expect(yield* wrapper.exited(0)).toMatchObject({ result: { outcome: "settling" } });
      yield* drain();
      expect(asked).toEqual(["Not shown yet."]);
      expect(fake.processes).toHaveLength(2);
      expect(fake.latest.prompts).toEqual(["Not shown yet."]);
      expect(pi.sent).toHaveLength(1);
      expect((yield* regent.show(thread.id)).mode).toBe("headless");
    }).pipe(Effect.scoped),
  );

  it.effect("does not deliver again a Message the TUI read, and continues the turn it began", () =>
    Effect.gen(function* () {
      const {
        fake,
        thread,
        wrapper,
        world: { regent, settleWith, drain },
      } = yield* handed("Read it.");
      // pi wrote the delivery's row, but its report of the turn was lost with the TUI.
      settleWith(() => "read");

      yield* wrapper.exited(129);
      yield* drain();
      expect(fake.prompts.filter((prompt) => prompt.includes("Read it."))).toEqual([]);
      expect(fake.latest.prompts).toHaveLength(1);
      expect(fake.latest.prompts[0]).toMatch(/TUI the human had open on this session closed/);
      expect(yield* regent.messages(thread.id)).toContainEqual([
        "Read it.",
        expect.any(String),
        "delivered",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("delivers nothing new to the Thread until the verdict, then all in arrival order", () =>
    Effect.gen(function* () {
      const {
        fake,
        thread,
        wrapper,
        world: { verbs, settleWith, drain },
      } = yield* handed("First, unread.");
      const asked = yield* Deferred.make<void>();
      const verdict = yield* Deferred.make<void>();
      settleWith(() =>
        Deferred.succeed(asked, undefined).pipe(
          Effect.andThen(Deferred.await(verdict)),
          Effect.as("unread" as const),
        ),
      );

      yield* wrapper.exited(0);
      yield* Deferred.await(asked);
      expect(
        (yield* verbs.human.send({ to: { ref: thread.id }, body: "Second." })).sent.outcome,
      ).toBe("queued");
      expect(fake.processes).toHaveLength(1);
      yield* Deferred.succeed(verdict, undefined);
      yield* drain();
      expect(fake.processes).toHaveLength(2);
      expect(fake.latest.prompts).toHaveLength(1);
      expect(fake.latest.prompts[0]).toMatch(/First, unread\.[\s\S]*Second\./);
    }).pipe(Effect.scoped),
  );
});
