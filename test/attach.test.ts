/**
 * Attach and Detach for pi (ticket #9), driven over the Daemon socket as the CLI, the
 * attached-run wrapper, and the pi extension drive it, with a fake Driver, a fake Layout, and a
 * fake pi that regent's real extension loads into.
 */
// @effect-diagnostics nodeBuiltinImport:off -- A raw socket plays an Adapter that stops reading, and the database shows what was pushed to it.
import * as NodeNet from "node:net";
import * as NodeSqlite from "node:sqlite";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { setupAttach, tuiCommand } from "./attachFixture.ts";
import type { FakeProcess } from "./fakeDriver.ts";
import { eventually, settle, waitFor } from "./probe.ts";
import { rejected } from "./harness.ts";
import type { PeekEvent } from "../src/headless/operations.ts";
import { ADAPTER_DELIVERIES } from "../src/attach/operations.ts";
import { statePaths } from "../src/paths.ts";
import { BUILD_VERSION, makeLineSplitter, PROTOCOL_VERSION } from "../src/protocol.ts";

/** The in-process Daemon's PATH, which a Headless launch gets. */
const daemonPath = process.env["PATH"];

describe("Attach", () => {
  it.effect("stops an idle Thread's process, waits for its exit, then opens the TUI", () =>
    Effect.gen(function* () {
      const { fake, layout, regent, verbs, idleThread, wrapperFor } = yield* setupAttach({
        holdStops: true,
      });
      const { thread, process } = yield* idleThread;
      let exitedAtOpen: boolean | undefined;
      layout.onOpen = () => {
        exitedAtOpen = process.exited;
      };

      expect((yield* verbs.ben.attach({ thread: { ref: thread.id } })).attached).toMatchObject({
        outcome: "attaching",
        midTurn: false,
        rexSession: "alpha-rex",
      });
      yield* waitFor(() => process.stopRequested);
      // The process has not exited yet, so the Layout must not open.
      yield* settle;
      expect(layout.opens).toHaveLength(0);
      expect((yield* regent.show(thread.id)).mode).toBe("attached");

      yield* process.exit(0);
      yield* waitFor(() => layout.opens.length === 1);
      expect(exitedAtOpen).toBe(true);
      const { request, layout: command } = layout.opens[0]!;
      expect(command).toBeUndefined();
      expect(request).toMatchObject({
        thread: { id: thread.id },
        project: { name: "alpha", rexSession: "alpha-rex" },
        harness: "pi",
      });

      const wrapper = wrapperFor(request);
      expect(yield* wrapper.ready()).toMatchObject({
        command: tuiCommand("pi"),
        args: ["--session", process.sessionRef, "--model", process.spec.model],
      });
      yield* wrapper.started;
      const detail = yield* regent.show(thread.id);
      expect(detail.lease).toMatchObject({ holder: "attached", pid: globalThis.process.pid });
      expect(detail.attach).toMatchObject({ status: "running", block: "block:test" });
      // No Headless process starts while the TUI holds the Lease.
      expect(fake.processes).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("births a Thread with no session yet in the TUI, on a session file regent names", () =>
    Effect.gen(function* () {
      // `regent new --attach`, or a pre-start Hook's Attach: the Thread has had no Message.
      const { fake, regent, verbs, attachRunning } = yield* setupAttach();
      const thread = (yield* verbs.ben.create({ where: { project: "alpha" } })).thread;
      const { wrapper, pi, tui } = yield* attachRunning(thread.id);
      const session = (yield* regent.show(thread.id)).session.current as string;
      // Where pi would put a new session for the Thread's cwd.
      expect(session).toMatch(
        /\/pi-agent\/sessions\/--[^/]*-alpha--\/\d{4}-\d\d-\d\dT[\d-]+Z_[0-9a-f-]{36}\.jsonl$/,
      );
      expect(tui.args.slice(0, 2)).toEqual(["--session", session]);

      // The first Message reaches the TUI through the extension.
      expect(
        (yield* verbs.ben.send({ to: { ref: thread.id }, body: "First task." })).sent,
      ).toMatchObject({ outcome: "woke" });
      yield* waitFor(() => pi.sent.length === 1);
      yield* pi.runsDelivery(pi.sent[0]!.deliveryId);
      yield* pi.settles();
      const detail = yield* eventually(
        regent.show(thread.id),
        (detail) => detail.recentTurns[0]?.status === "completed",
      );
      expect(detail.recentTurns).toEqual([expect.objectContaining({ origin: "regent" })]);

      // Detached, it resumes that session Headless.
      yield* wrapper.exited(0);
      yield* eventually(regent.show(thread.id), (detail) => detail.mode === "headless");
      yield* verbs.ben.send({ to: { ref: thread.id }, body: "Next." });
      yield* waitFor(() => fake.processes.length === 1);
      expect(fake.latest.spec).toMatchObject({ sessionRef: session, mustResume: true });
    }).pipe(Effect.scoped),
  );

  it.effect("gives the wrapper the TUI's command line and env with the Role's [launch]", () =>
    Effect.gen(function* () {
      const { fake, layout, verbs, wrapperFor } = yield* setupAttach({
        projectToml: `[roles.launcher.launch]\nargs = ["--thinking", "high"]\nenv = { ROLE_VAR = "yes" }\n`,
      });
      const thread = (yield* verbs.ben.create({ where: { project: "alpha" }, role: "launcher" }))
        .thread;
      yield* verbs.ben.send({ to: { ref: thread.id }, body: "First task." });
      yield* waitFor(() => fake.processes.some((p) => p.spec.threadId === thread.id));
      const process = fake.latest;
      yield* process.startTurn;
      yield* process.endTurn("completed", "Did it.");
      yield* process.handled;

      yield* verbs.ben.attach({ thread: { ref: thread.id } });
      yield* waitFor(() => process.stopRequested);
      yield* process.exit(0);
      yield* waitFor(() => layout.opens.length === 1);
      expect(yield* wrapperFor(layout.opens[0]!.request).ready()).toEqual({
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
        env: { ROLE_VAR: "yes" },
        // The PATH its Headless process gets, for the wrapper to add to the pane's (#220).
        path: daemonPath,
      });
    }).pipe(Effect.scoped),
  );

  it.effect("gives the wrapper a Role's [launch] PATH as the Headless PATH (#220)", () =>
    Effect.gen(function* () {
      const { layout, verbs, idleThread, wrapperFor } = yield* setupAttach({
        // The Thread starts from general.
        projectToml: `[roles.general.launch]\nenv = { PATH = "/role/bin:/bin" }\n`,
      });
      const { thread } = yield* idleThread;
      yield* verbs.ben.attach({ thread: { ref: thread.id } });
      yield* waitFor(() => layout.opens.length === 1);
      expect(yield* wrapperFor(layout.opens[0]!.request).ready()).toMatchObject({
        env: { PATH: "/role/bin:/bin" },
        path: "/role/bin:/bin",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("interrupts a mid-turn Thread at its next tool boundary and continues in the TUI", () =>
    Effect.gen(function* () {
      // As pi's abort does, the interrupt resolves once the turn has ended.
      const { fake, layout, regent, verbs, attachRunning } = yield* setupAttach({
        holdInterrupts: true,
      });
      const thread = (yield* verbs.ben.create({ where: { project: "alpha" } })).thread;
      yield* verbs.ben.send({ to: { ref: thread.id }, body: "Long task." });
      yield* waitFor(() => fake.processes.length === 1 && fake.latest.prompts.length === 1);
      const process = fake.latest;
      yield* process.startTurn;
      yield* eventually(regent.show(thread.id), (detail) => detail.turnState === "working");

      const seen: Array<PeekEvent> = [];
      yield* regent.peek(thread.id).pipe(
        Stream.runForEach((event) => Effect.sync(() => seen.push(event))),
        Effect.forkScoped,
      );
      yield* waitFor(() => seen.length > 0);
      const fiber = yield* attachRunning(thread.id).pipe(Effect.forkScoped);
      // The Attach waits for the turn's next tool boundary.
      yield* waitFor(() =>
        seen.some((event) => "kind" in event && event.kind === "awaiting-tool-boundary"),
      );
      expect(process.interrupts).toBe(0);
      expect(layout.opens).toHaveLength(0);

      yield* process.activity({ kind: "tool-ended", tool: "bash", isError: false });
      yield* waitFor(() => process.interrupts === 1);
      yield* process.endTurn("interrupted", "Halfway through.");
      yield* process.ackInterrupt;
      const { pi } = yield* Fiber.join(fiber);

      // The extension delivers a Continuation saying where the turn stopped.
      yield* waitFor(() => pi.sent.length === 1);
      expect(pi.sent[0]!.content).toMatch(/The human attached to this session/);
      expect(pi.sent[0]!.content).toMatch(/Halfway through\./);
      expect(pi.sent[0]!.content).toMatch(/Continue where you left off/);
      yield* pi.runsDelivery(pi.sent[0]!.deliveryId);
      const detail = yield* eventually(
        regent.show(thread.id),
        (detail) => detail.recentTurns.length === 2,
      );
      expect(detail.recentTurns[0]).toMatchObject({ origin: "continuation", status: "open" });
      expect(detail.recentTurns[1]).toMatchObject({ status: "interrupted" });
    }).pipe(Effect.scoped),
  );

  it.effect("focuses the TUI of an already Attached Thread", () =>
    Effect.gen(function* () {
      const { layout, verbs, idleThread, attachRunning } = yield* setupAttach();
      const { thread } = yield* idleThread;
      yield* attachRunning(thread.id);
      expect((yield* verbs.ben.attach({ thread: { ref: thread.id } })).attached).toMatchObject({
        outcome: "focused",
      });
      yield* waitFor(() => layout.focuses.length === 1);
      expect(layout.focuses).toEqual(["block:test"]);
      expect(layout.opens).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses to archive an Attached Thread", () =>
    Effect.gen(function* () {
      const { regent, idleThread, attachRunning } = yield* setupAttach();
      const { thread } = yield* idleThread;
      yield* attachRunning(thread.id);
      expect(yield* rejected(regent.archive(thread.id))).toMatchObject({
        error: { code: "rejected", message: expect.stringMatching(/is Attached/) },
      });
    }).pipe(Effect.scoped),
  );

  /**
   * #122: a pi Thread's process crashes mid-turn while its Attach yields it. Its TUI gets one
   * Continuation for the cut turn, the crash's, and no Headless process starts.
   */
  const crashDuringHandoff = (
    crash: (process: FakeProcess) => Effect.Effect<void>,
    options: { readonly holdInterrupts?: boolean } = {},
  ) =>
    Effect.gen(function* () {
      const { fake, layout, regent, verbs, wrapperFor, loadExtension } =
        yield* setupAttach(options);
      const thread = (yield* verbs.ben.create({ where: { project: "alpha" } })).thread;
      yield* verbs.ben.send({ to: { ref: thread.id }, body: "Long task." });
      yield* waitFor(() => fake.processes.length === 1 && fake.latest.prompts.length === 1);
      const process = fake.latest;
      yield* process.startTurn;
      yield* eventually(regent.show(thread.id), (detail) => detail.turnState === "working");
      const seen: Array<PeekEvent> = [];
      yield* regent.peek(thread.id).pipe(
        Stream.runForEach((event) => Effect.sync(() => seen.push(event))),
        Effect.forkScoped,
      );
      yield* verbs.ben.attach({ thread: { ref: thread.id } });
      yield* waitFor(() =>
        seen.some((event) => "kind" in event && event.kind === "awaiting-tool-boundary"),
      );

      yield* crash(process);
      // The Continuation waits for the TUI.
      const crashed = yield* eventually(
        regent.messages(thread.id),
        (messages) => messages.length === 2,
      );
      expect(crashed[1]).toEqual([
        expect.stringMatching(/Headless process exited unexpectedly/),
        "queued",
        "pending",
      ]);
      // With no clock advance, a handoff that waits out a timeout fails here.
      yield* waitFor(
        () => layout.opens.length === 1,
        options.holdInterrupts === true ? { advance: "5 seconds" } : {},
      );
      const wrapper = wrapperFor(layout.opens[0]!.request);
      const tui = yield* wrapper.ready();
      yield* wrapper.started;
      const pi = loadExtension(wrapper.env, tui.args[1]!);
      yield* pi.emit("session_start", { reason: "startup" });

      yield* waitFor(() => pi.sent.length === 1);
      expect(pi.sent[0]!.content).toMatch(/Headless process exited unexpectedly/);
      yield* pi.runsDelivery(pi.sent[0]!.deliveryId);
      yield* pi.settles();
      yield* eventually(regent.show(thread.id), (detail) => detail.turnState === "idle");
      yield* settle;
      // Nothing regent sent is left to go out later.
      expect(pi.sent).toHaveLength(1);
      expect((yield* regent.messages(thread.id)).map((message) => message[2])).toEqual([
        "delivered",
        "delivered",
      ]);
      expect(fake.processes).toHaveLength(1);
    }).pipe(Effect.scoped);

  it.effect("hands the TUI the Continuation of a crash before the tool boundary", () =>
    crashDuringHandoff((process) => process.exit(1)),
  );

  it.effect("hands the TUI the Continuation of a crash before the interrupt is answered", () =>
    crashDuringHandoff(
      (process) =>
        Effect.gen(function* () {
          yield* process.activity({ kind: "tool-ended", tool: "bash", isError: false });
          yield* waitFor(() => process.interrupts === 1);
          yield* process.exit(1);
        }),
      // The interrupt is never answered: the handoff goes on once its wait times out.
      { holdInterrupts: true },
    ),
  );

  it.effect("gives up an Attach whose TUI never starts, and the Thread stays Headless", () =>
    Effect.gen(function* () {
      const { fake, layout, regent, verbs, idleThread } = yield* setupAttach();
      const { thread } = yield* idleThread;
      yield* verbs.ben.attach({ thread: { ref: thread.id } });
      yield* waitFor(() => layout.opens.length === 1);
      yield* verbs.ben.send({ to: { ref: thread.id }, body: "While it opens." });
      // Detach delivers what waited, Headless, once the open times out.
      yield* waitFor(() => fake.processes.length === 2 && fake.latest.prompts.length === 1, {
        advance: "10 seconds",
      });
      const detail = yield* regent.show(thread.id);
      expect(detail.mode).toBe("headless");
      expect(detail.attach).toBeNull();
      expect(fake.latest.prompts).toEqual(["While it opens."]);
    }).pipe(Effect.scoped),
  );
});

describe("Messages to an Attached pi Thread", () => {
  it.effect("go through the extension, and a turn Ben typed counts as his", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs, idleThread, attachRunning } = yield* setupAttach();
      const { thread } = yield* idleThread;
      const { pi } = yield* attachRunning(thread.id);

      expect(
        (yield* verbs.ben.send({ to: { ref: thread.id }, body: "Hello TUI." })).sent.outcome,
      ).toBe("woke");
      yield* waitFor(() => pi.sent.length === 1);
      expect(pi.sent[0]).toMatchObject({ content: "Hello TUI.", deliverAs: "followUp" });
      yield* pi.runsDelivery(pi.sent[0]!.deliveryId);
      yield* eventually(regent.messages(thread.id), (messages) =>
        messages.some((m) => m[0] === "Hello TUI." && m[2] === "delivered"),
      );
      yield* pi.settles();
      yield* eventually(regent.show(thread.id), (detail) => detail.turnState === "idle");

      yield* pi.benTypes;
      const detail = yield* eventually(
        regent.show(thread.id),
        (detail) => detail.recentTurns[0]?.origin === "ben",
      );
      expect(detail.recentTurns[1]).toMatchObject({ origin: "regent", status: "completed" });
      expect(fake.processes).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("steer into the running turn, and count as steered once pi reads them", () =>
    Effect.gen(function* () {
      const { regent, verbs, idleThread, attachRunning } = yield* setupAttach();
      const { thread } = yield* idleThread;
      const { pi } = yield* attachRunning(thread.id);
      yield* pi.benTypes;
      yield* eventually(regent.show(thread.id), (detail) => detail.turnState === "working");

      expect(
        (yield* verbs.ben.send({ to: { ref: thread.id }, body: "Also this.", mode: "steer" })).sent
          .outcome,
      ).toBe("steer-requested");
      yield* waitFor(() => pi.sent.length === 1);
      expect(pi.sent[0]).toMatchObject({ deliverAs: "steer" });
      yield* pi.reads(pi.sent[0]!.deliveryId);
      yield* eventually(regent.messages(thread.id), (messages) =>
        messages.some((m) => m[0] === "Also this." && m[1] === "steered" && m[2] === "delivered"),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("lose no delivery to an Adapter that stops reading and falls behind", () =>
    Effect.gen(function* () {
      // Every stream the engine bounds holds 5 events here, so 40 overflow it.
      const { regent, verbs, idleThread, attachRunning, dirs } = yield* setupAttach({
        streamBuffer: 5,
      });
      const { thread } = yield* idleThread;
      const { pi, wrapper, tui } = yield* attachRunning(thread.id);
      yield* pi.benTypes;
      yield* eventually(regent.show(thread.id), (detail) => detail.turnState === "working");

      // A second Adapter for the Thread takes over, as after a pi session switch. Its process
      // then stops reading, so the Daemon's writes back up behind it.
      const adapter = yield* rawAdapter(wrapper.env.REGENT_SOCKET, {
        threadId: thread.id,
        token: wrapper.env.REGENT_TOKEN,
        session: tui.args[1]!,
      });
      yield* verbs.ben.send({ to: { ref: thread.id }, body: "First.", mode: "steer" });
      yield* waitFor(() => adapter.events.length === 1);
      adapter.socket.pause();

      // Each steer is too big for the socket's buffers to hide.
      const count = 40;
      const padding = "x".repeat(20_000);
      for (let i = 1; i <= count; i++) {
        yield* verbs.ben.send({
          to: { ref: thread.id },
          body: `Steer ${i}. ${padding}`,
          mode: "steer",
        });
      }
      // Every steer is pushed before the Adapter reads again.
      yield* waitFor(() => deliveries(dirs.stateDir, thread.id).scheduled === 0);
      const pushed = deliveries(dirs.stateDir, thread.id).sent;
      expect(pushed).toBeGreaterThan(5);
      adapter.socket.resume();
      yield* waitFor(() => adapter.events.length >= pushed);
      yield* settle;
      expect(adapter.events.filter((event) => event.type !== "deliver")).toEqual([]);
      expect(adapter.events).toHaveLength(pushed);
      const prompts = adapter.events.map((event) => event.prompt ?? "").join("\n");
      for (let i = 1; i <= count; i++) expect(prompts).toContain(`Steer ${i}. `);
    }).pipe(Effect.scoped),
  );

  it.effect("interrupt the running turn through the extension, then deliver", () =>
    Effect.gen(function* () {
      const { regent, verbs, idleThread, attachRunning } = yield* setupAttach();
      const { thread } = yield* idleThread;
      const { pi } = yield* attachRunning(thread.id);
      yield* pi.benTypes;
      yield* eventually(regent.show(thread.id), (detail) => detail.turnState === "working");

      expect(
        (yield* verbs.ben.send({ to: { ref: thread.id }, body: "Stop now.", mode: "interrupt" }))
          .sent.outcome,
      ).toBe("interrupt-requested");
      yield* waitFor(() => pi.aborts === 1);
      yield* pi.settles(true);
      yield* waitFor(() => pi.sent.length === 1);
      expect(pi.sent[0]).toMatchObject({ content: "Stop now.", deliverAs: "followUp" });
    }).pipe(Effect.scoped),
  );

  it.effect("go back to the Inbox when pi drops a steer it never read", () =>
    Effect.gen(function* () {
      const { regent, verbs, idleThread, attachRunning } = yield* setupAttach();
      const { thread } = yield* idleThread;
      const { pi } = yield* attachRunning(thread.id);
      yield* pi.benTypes;
      yield* eventually(regent.show(thread.id), (detail) => detail.turnState === "working");
      yield* verbs.ben.send({ to: { ref: thread.id }, body: "Steer me.", mode: "steer" });
      yield* waitFor(() => pi.sent.length === 1);
      // Ben's Esc drops the unread steer, and holds the Inbox until he speaks again.
      yield* pi.settles(true);
      yield* eventually(regent.messages(thread.id), (messages) =>
        messages.some((m) => m[0] === "Steer me." && m[1] === "queued" && m[2] === "pending"),
      );
      yield* settle;
      expect(pi.sent).toHaveLength(1);
      yield* pi.benTypes;
      yield* pi.settles();
      yield* waitFor(() => pi.sent.length === 2);
      expect(pi.sent[1]!.content).toBe("Steer me.");
    }).pipe(Effect.scoped),
  );

  // #114: pi reports what Ben types as `input`, which may start no turn (pi queues input behind
  // a running one). This test sends `input` alone, so only the ledger's `ben-spoke` can release.
  it.effect("input Ben types releases what the Thread's Child held, and delivers it", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach({ config: "wake_budget = 1\n" });
      const { fake, regent } = fixture;
      const { thread, process } = yield* fixture.idleThread;
      const link = yield* fixture.linkOf(process);
      yield* link.delegate({ task: "Work.", name: "kid" });
      const kid = yield* regent.show("kid");
      const kidProcess = yield* fixture.processOf(fake, kid.id);
      yield* waitFor(() => kidProcess.prompts.length === 1);
      // The Request spent kid's one Wake. It holds the Parent's next plain Message.
      yield* kidProcess.startTurn;
      yield* kidProcess.endTurn("interrupted", "half");
      yield* kidProcess.handled;
      expect((yield* link.send({ to: "kid", body: "Also this." })).text).toMatch(/^Held:/);
      const { pi } = yield* fixture.attachRunning(thread.id);

      yield* pi.emit("input", { source: "interactive", text: "Carry on." });
      yield* waitFor(() => kidProcess.prompts.length === 2);
      expect(kidProcess.prompts[1]).toContain("Also this.");
      expect(yield* regent.show(kid.id)).toMatchObject({ wakeBudgetLeft: 1, heldCount: 0 });
    }).pipe(Effect.scoped),
  );
});

describe("the pi extension", () => {
  it.effect("counts a turn whose answer finished before an abort landed as completed", () =>
    Effect.gen(function* () {
      const { regent, verbs, idleThread, attachRunning } = yield* setupAttach();
      const { thread } = yield* idleThread;
      const { pi } = yield* attachRunning(thread.id);
      yield* pi.benTypes;
      yield* verbs.ben.send({ to: { ref: thread.id }, body: "Later." });
      // `/quit` during pi's settle: the answer is whole, but pi reports the run aborted.
      yield* pi.emit("message_end", {
        message: { role: "assistant", content: "All done.", stopReason: "stop" },
      });
      yield* pi.emit("agent_settled", { aborted: true });
      const detail = yield* eventually(
        regent.show(thread.id),
        (detail) => detail.recentTurns[0]?.status !== "open",
      );
      expect(detail.recentTurns[0]).toMatchObject({ status: "completed", finalText: "All done." });
      // Not Ben's stop, so the Inbox is not held.
      yield* waitFor(() => pi.sent.length === 1);
    }).pipe(Effect.scoped),
  );

  it.effect("holds the Inbox after Ben's Esc even when pi leaves out agent_settled.aborted", () =>
    Effect.gen(function* () {
      const { regent, verbs, idleThread, attachRunning } = yield* setupAttach();
      const { thread } = yield* idleThread;
      const { pi } = yield* attachRunning(thread.id);
      yield* pi.benTypes;
      yield* verbs.ben.send({ to: { ref: thread.id }, body: "Wait for Ben." });
      yield* pi.emit("message_end", {
        message: { role: "assistant", content: "", stopReason: "aborted" },
      });
      yield* pi.emit("turn_end", { outcome: "aborted" });
      yield* pi.emit("agent_settled", {});
      const detail = yield* eventually(
        regent.show(thread.id),
        (detail) => detail.recentTurns[0]?.status !== "open",
      );
      expect(detail.recentTurns[0]).toMatchObject({ status: "interrupted" });
      yield* settle;
      expect(pi.sent).toHaveLength(0);
    }).pipe(Effect.scoped),
  );

  it.effect("follows a session switch in the Attached TUI", () =>
    Effect.gen(function* () {
      const { regent, verbs, idleThread, attachRunning, loadExtension } = yield* setupAttach();
      const { thread, process } = yield* idleThread;
      const { pi, wrapper } = yield* attachRunning(thread.id);
      // `/new`: pi shuts the old extension down and loads it again for the new session.
      yield* pi.emit("session_shutdown", { reason: "new" });
      const next = loadExtension(wrapper.env, "/fake/sessions/new.jsonl");
      yield* next.emit("session_start", {
        reason: "new",
        previousSessionFile: process.sessionRef,
      });
      const detail = yield* eventually(
        regent.show(thread.id),
        (detail) =>
          detail.session.current === "/fake/sessions/new.jsonl" && detail.attach?.adapter === true,
      );
      expect(detail.session.superseded).toContain(process.sessionRef);
      expect(
        (yield* verbs.ben.send({ to: { ref: thread.id }, body: "In the new session." })).sent
          .outcome,
      ).toBe("woke");
      yield* waitFor(() => next.sent.length === 1);
      expect(pi.sent).toHaveLength(0);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "delivers what waits to an Adapter that takes over mid-turn, though a steer is still unread",
    () =>
      Effect.gen(function* () {
        const { regent, verbs, idleThread, attachRunning, loadExtension } = yield* setupAttach();
        const { thread, process } = yield* idleThread;
        const { pi, wrapper } = yield* attachRunning(thread.id);
        yield* pi.benTypes;
        yield* eventually(regent.show(thread.id), (detail) => detail.turnState === "working");
        // pi is steered while Attached, so this delivery is under way until pi reads it.
        yield* verbs.ben.send({ to: { ref: thread.id }, body: "Steer me.", mode: "steer" });
        yield* waitFor(() => pi.sent.length === 1);
        yield* verbs.ben.send({ to: { ref: thread.id }, body: "Queued.", mode: "queue" });
        yield* eventually(regent.messages(thread.id), (messages) =>
          messages.some((m) => m[0] === "Queued." && m[2] === "pending"),
        );

        // A session switch: a second Adapter takes over the running Attach.
        yield* pi.emit("session_shutdown", { reason: "new" });
        const next = loadExtension(wrapper.env, "/fake/sessions/new.jsonl");
        yield* next.emit("session_start", {
          reason: "new",
          previousSessionFile: process.sessionRef,
        });

        // What waited goes to it at once, though the steer is still under way: the Adapter's
        // delivery does not wait for other deliveries to finish (#283).
        yield* waitFor(() => next.sent.length === 1);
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
  it.effect("resumes a Thread whose TUI closed mid-turn Headless, with a Continuation", () =>
    Effect.gen(function* () {
      const { fake, regent, idleThread, attachRunning } = yield* setupAttach();
      const { thread } = yield* idleThread;
      const { pi, wrapper } = yield* attachRunning(thread.id);
      yield* pi.benTypes;
      yield* eventually(regent.show(thread.id), (detail) => detail.turnState === "working");

      // The block closed: pi went down with no agent_settled, and the wrapper reports the exit.
      yield* wrapper.exited(129);
      yield* waitFor(() => fake.processes.length === 2 && fake.latest.prompts.length === 1);
      expect(fake.latest.prompts[0]).toMatch(/TUI the human had open on this session closed/);
      expect(fake.latest.prompts[0]).toMatch(/Continue where you left off/);
      const detail = yield* regent.show(thread.id);
      expect(detail.mode).toBe("headless");
      expect(detail.recentTurns.find((turn) => turn.origin === "ben")).toMatchObject({
        status: "interrupted",
      });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "leaves a Thread idle after Ben stopped its turn, and holds its Inbox until he speaks",
    () =>
      Effect.gen(function* () {
        const { fake, regent, verbs, idleThread, attachRunning } = yield* setupAttach();
        const { thread } = yield* idleThread;
        const { pi, wrapper } = yield* attachRunning(thread.id);
        yield* pi.benTypes;
        yield* eventually(regent.show(thread.id), (detail) => detail.turnState === "working");
        expect(
          (yield* verbs.ben.send({ to: { ref: thread.id }, body: "Queued for later." })).sent
            .outcome,
        ).toBe("queued");

        yield* pi.settles(true);
        yield* eventually(
          regent.show(thread.id),
          (detail) => detail.recentTurns[0]?.status === "interrupted",
        );
        yield* wrapper.exited(0);
        yield* eventually(regent.show(thread.id), (detail) => detail.mode === "headless");
        yield* settle;
        expect(fake.processes).toHaveLength(1);
        expect(pi.sent).toHaveLength(0);

        // Ben speaking releases them.
        expect(
          (yield* verbs.ben.send({ to: { ref: thread.id }, body: "Now go." })).sent.outcome,
        ).toBe("woke");
        yield* waitFor(() => fake.processes.length === 2 && fake.latest.prompts.length === 1);
        expect(fake.latest.prompts[0]).toMatch(/Queued for later\.[\s\S]*Now go\./);
      }).pipe(Effect.scoped),
  );

  it.effect("leaves an idle Thread idle, and delivers what queued while it was Attached", () =>
    Effect.gen(function* () {
      const { fake, layout, verbs, idleThread, wrapperFor } = yield* setupAttach();
      const { thread } = yield* idleThread;
      yield* verbs.ben.attach({ thread: { ref: thread.id } });
      yield* waitFor(() => layout.opens.length === 1);
      const wrapper = wrapperFor(layout.opens[0]!.request);
      yield* wrapper.ready();
      yield* wrapper.started;
      // The TUI's Adapter never connected, so the Message waited.
      expect(
        (yield* verbs.ben.send({ to: { ref: thread.id }, body: "Waited for you." })).sent.outcome,
      ).toBe("queued");
      yield* wrapper.exited(0);
      yield* waitFor(() => fake.processes.length === 2 && fake.latest.prompts.length === 1);
      expect(fake.latest.prompts).toEqual(["Waited for you."]);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a second wrapper for the same Attach", () =>
    Effect.gen(function* () {
      const { layout, verbs, idleThread, wrapperFor, here, dispatch } = yield* setupAttach();
      const { thread } = yield* idleThread;
      yield* verbs.ben.attach({ thread: { ref: thread.id } });
      yield* waitFor(() => layout.opens.length === 1);
      const wrapper = wrapperFor(layout.opens[0]!.request);
      yield* wrapper.ready();
      // A second `--here` finds the Attach taken.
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
      const { fake, layout, regent, verbs, idleThread, wrapperFor } = yield* setupAttach();
      const { thread } = yield* idleThread;
      yield* verbs.ben.attach({ thread: { ref: thread.id } });
      yield* waitFor(() => layout.opens.length === 1);
      const wrapper = wrapperFor(layout.opens[0]!.request);
      yield* wrapper.ready();
      // A pid no process has: the TUI and its wrapper were killed with the Rex block.
      yield* wrapper.startedAs(2_147_483_000, "never");
      yield* verbs.ben.send({ to: { ref: thread.id }, body: "After the TUI." });
      // The Daemon's pid watch sees it gone, and Detach delivers what waited, Headless.
      yield* waitFor(() => fake.processes.length === 2 && fake.latest.prompts.length === 1, {
        advance: "1 second",
      });
      expect(fake.latest.prompts).toEqual(["After the TUI."]);
      expect((yield* regent.show(thread.id)).mode).toBe("headless");
    }).pipe(Effect.scoped),
  );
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
 * An Adapter on a raw socket, so the test can stop it reading: the Daemon client drains its
 * socket whatever its reader does.
 */
const rawAdapter = (
  socketPath: string,
  from: { readonly threadId: string; readonly token: string; readonly session: string },
) =>
  Effect.gen(function* () {
    const events: Array<{ readonly type: string; readonly prompt?: string }> = [];
    const socket = yield* Effect.acquireRelease(
      Effect.sync(() => NodeNet.createConnection(socketPath)),
      (socket) => Effect.sync(() => socket.destroy()),
    );
    socket.setEncoding("utf8");
    socket.on(
      "data",
      makeLineSplitter((line) => {
        const frame = JSON.parse(line) as { readonly id?: string; readonly event?: never };
        if (frame.id === "deliveries" && frame.event !== undefined) events.push(frame.event);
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
    return { socket, events };
  });
