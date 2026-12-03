/**
 * Attach and Detach for Claude (ticket #10), driven over the Daemon socket as the CLI, the
 * attached-run wrapper, the Adapter plugin's hook script, and its channel server drive it. A
 * fake Driver plays the Headless process and a fake Layout the Rex side; the hooks and the
 * channel server are the real ones, run as Claude Code runs them.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { setupAttach, tuiCommand } from "./attachFixture.ts";
import { claudeSession, startChannel } from "./claudeSession.ts";
import { rejected, tempStateDir } from "./harness.ts";
import { eventually, settle, waitFor } from "./probe.ts";
import type { PeekEvent } from "../src/headless/operations.ts";

const setupClaude = (options: Parameters<typeof setupAttach>[0] = {}) =>
  Effect.gen(function* () {
    const fixture = yield* setupAttach({ harness: "claude", ...options });
    const { fake, regent, verbs, layout, wrapperFor } = fixture;
    const transcripts = yield* tempStateDir;

    /** The Headless process's Claude session, seen through its hooks. */
    const headlessSession = (process: (typeof fake.processes)[number]) =>
      claudeSession({ env: process.spec.env, sessionId: process.sessionRef, dir: transcripts });

    /** A Thread whose Headless process ran one turn and is idle. */
    const idleThread = Effect.gen(function* () {
      const thread = (yield* verbs.ben.create({ where: { project: "alpha" } })).thread;
      yield* verbs.ben.send({ to: { ref: thread.id }, body: "First task." });
      yield* waitFor(() => fake.processes.some((p) => p.spec.threadId === thread.id));
      const process = fake.latest;
      const session = headlessSession(process);
      yield* process.startTurn;
      yield* session.prompt("p1", "[regent: from ben]\nFirst task.", undefined);
      yield* session.stop("p1", "Did it.");
      yield* process.result({
        outcome: "completed",
        finalText: "Did it.",
        promptRefs: process.promptRefs,
      });
      // The hooks' reports are committed when the hook returns; the result's once handled.
      yield* process.handled;
      return { thread, process, session };
    });

    /** Plays the wrapper the Layout runs for the latest open, up to the TUI's start. */
    const runWrapper = Effect.gen(function* () {
      const wrapper = wrapperFor(layout.opens.at(-1)!.request);
      const tui = yield* wrapper.ready();
      yield* wrapper.started;
      return { wrapper, tui };
    });

    /**
     * Attaches the Thread and plays the wrapper and the TUI's Claude session, with its channel
     * server, until the Adapter is live.
     */
    const attachRunning = (threadId: string) =>
      Effect.gen(function* () {
        const before = layout.opens.length;
        yield* verbs.ben.attach({ thread: { ref: threadId } });
        yield* waitFor(() => layout.opens.length > before);
        const { wrapper, tui } = yield* runWrapper;
        const sessionId = (yield* regent.show(threadId)).session.current as string;
        const env = { ...wrapper.env, CLAUDE_CODE_SESSION_ID: sessionId };
        const channel = yield* startChannel(env);
        yield* eventually(regent.show(threadId), (detail) => detail.attach?.adapter === true);
        const session = claudeSession({ env, sessionId, dir: transcripts });
        return { wrapper, tui, channel, session, env };
      });

    return { ...fixture, transcripts, headlessSession, idleThread, runWrapper, attachRunning };
  });

/** The prompt Claude Code makes of a channel push. */
const channelPrompt = (push: { readonly content: string; readonly meta: Record<string, string> }) =>
  `<channel source="regent"${Object.entries(push.meta)
    .map(([key, value]) => ` ${key}="${value}"`)
    .join("")}>\n${push.content}\n</channel>`;

describe("Attach for Claude", () => {
  it.effect("opens claude --resume on the Thread's session, and the channel wakes the TUI", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs, layout, idleThread, attachRunning } = yield* setupClaude();
      const { thread, process } = yield* idleThread;

      const { tui, channel, session } = yield* attachRunning(thread.id);
      expect(layout.opens[0]!.request.harness).toBe("claude");
      expect(tui).toMatchObject({
        command: tuiCommand("claude"),
        args: [
          "--resume",
          process.sessionRef,
          "--model",
          process.spec.model,
          "--permission-mode",
          "auto",
          "--channels",
          "plugin:regent@regent",
        ],
      });
      expect(process.exited).toBe(true);

      expect(
        (yield* verbs.ben.send({ to: { ref: thread.id }, body: "Hello, TUI." })).sent,
      ).toMatchObject({ outcome: "woke" });
      yield* waitFor(() => channel.pushes.length === 1);
      const push = channel.pushes[0]!;
      expect(push.content).toContain("Hello, TUI.");
      // Claude Code starts a turn on the push, which the hooks report.
      yield* session.prompt("p2", channelPrompt(push), "peer");
      const detail = yield* eventually(
        regent.show(thread.id),
        (detail) => detail.turnState === "working",
      );
      expect(detail.recentTurns[0]).toMatchObject({ origin: "regent", status: "open" });
      expect(detail.recentMessages[0]).toMatchObject({ body: "Hello, TUI.", status: "delivered" });
      // No Headless process starts while the TUI holds the Lease.
      expect(fake.processes).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "interrupts a mid-turn Thread at its next tool boundary, and the channel continues it",
    () =>
      Effect.gen(function* () {
        const { fake, layout, regent, verbs, headlessSession, attachRunning } =
          yield* setupClaude();
        const thread = (yield* verbs.ben.create({ where: { project: "alpha" } })).thread;
        yield* verbs.ben.send({ to: { ref: thread.id }, body: "Long task." });
        yield* waitFor(() => fake.processes.length === 1 && fake.latest.prompts.length === 1);
        const process = fake.latest;
        yield* process.startTurn;
        yield* headlessSession(process).prompt("p1", "[regent: from ben]\nLong task.", undefined);
        yield* eventually(regent.show(thread.id), (detail) => detail.turnState === "working");

        const seen: Array<PeekEvent> = [];
        yield* regent.peek(thread.id).pipe(
          Stream.runForEach((event) => Effect.sync(() => seen.push(event))),
          Effect.forkScoped,
        );
        yield* waitFor(() => seen.length > 0);
        const fiber = yield* attachRunning(thread.id).pipe(Effect.forkScoped);
        yield* waitFor(() =>
          seen.some((event) => "kind" in event && event.kind === "awaiting-tool-boundary"),
        );
        expect(process.interrupts).toBe(0);
        expect(layout.opens).toHaveLength(0);

        // The SDK reports the tool's end; the interrupt fires, and the process is stopped. Its
        // hooks report nothing more: the turn is cut when the process is gone.
        yield* process.activity({ kind: "tool-ended", tool: "Bash", isError: false });
        yield* waitFor(() => process.interrupts === 1);
        const { channel, session } = yield* Fiber.join(fiber);

        yield* waitFor(() => channel.pushes.length === 1);
        const push = channel.pushes[0]!;
        expect(push.content).toMatch(/The human attached to this session/);
        expect(push.content).toMatch(/Continue where you left off/);
        yield* session.prompt("p2", channelPrompt(push), "peer");
        const detail = yield* eventually(
          regent.show(thread.id),
          (detail) => detail.recentTurns.length === 2,
        );
        expect(detail.recentTurns[0]).toMatchObject({ origin: "continuation", status: "open" });
        expect(detail.recentTurns[1]).toMatchObject({ status: "interrupted" });
      }).pipe(Effect.scoped),
  );

  it.effect("with an Approval pending, supersedes it and interrupts the call at once", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs, dispatch, headlessSession, attachRunning } =
        yield* setupClaude();
      const thread = (yield* verbs.ben.create({ where: { project: "alpha" } })).thread;
      yield* verbs.ben.send({ to: { ref: thread.id }, body: "Write the file." });
      yield* waitFor(() => fake.processes.length === 1 && fake.latest.prompts.length === 1);
      const process = fake.latest;
      yield* process.startTurn;
      yield* headlessSession(process).prompt(
        "p1",
        "[regent: from ben]\nWrite the file.",
        undefined,
      );
      yield* process.requestApproval({
        requestId: "toolu_1",
        tool: "Write",
        input: { file_path: "/tmp/out.txt", content: "hi" },
      });
      const asked = yield* eventually(
        regent.show(thread.id),
        (detail) => detail.approvals.length === 1,
      );
      const approvalId = asked.approvals[0]!.id;

      const fiber = yield* attachRunning(thread.id).pipe(Effect.forkScoped);
      // The call waits on Ben, so it reaches no tool boundary: the interrupt comes at once, and
      // withdraws the call, as Claude's SDK does.
      yield* waitFor(() => process.interrupts === 1);
      yield* process.withdrawApproval("toolu_1");
      const { channel } = yield* Fiber.join(fiber);

      const detail = yield* regent.show(thread.id);
      expect(detail.approvals).toEqual([]);
      expect(detail.mode).toBe("attached");
      expect(yield* regent.query("approval.get", { approvalId })).toMatchObject({
        status: "superseded",
      });
      // The call's withdrawal changes nothing: the Approval neither expires nor blocks.
      const attention = (yield* regent.query("attention.list", { all: false })).items;
      expect(
        attention.filter(
          (item) => item.kind === "approval-pending" || item.kind === "approval-expired",
        ),
      ).toEqual([]);
      expect(
        yield* rejected(dispatch("approval.answer", { approvalId, decision: "allow" }, thread.id)),
      ).toMatchObject({ error: { message: expect.stringContaining("superseded") } });
      // The TUI asks Ben natively now, and the cut turn is continued there.
      yield* waitFor(() => channel.pushes.length === 1);
      expect(channel.pushes[0]!.content).toMatch(/Continue where you left off/);
    }).pipe(Effect.scoped),
  );

  it.effect("births a Thread with no session yet in the TUI, with no Headless process", () =>
    Effect.gen(function* () {
      // `regent new --attach`: the Thread has had no Message.
      const { fake, regent, verbs, layout, transcripts, runWrapper } = yield* setupClaude();
      const thread = (yield* verbs.ben.create({ where: { project: "alpha" } })).thread;
      expect((yield* verbs.ben.attach({ thread: { ref: thread.id } })).attached).toMatchObject({
        outcome: "attaching",
      });
      yield* waitFor(() => layout.opens.length === 1);
      const { wrapper, tui } = yield* runWrapper;
      const sessionId = (yield* regent.show(thread.id)).session.current as string;
      expect(sessionId).toMatch(/^[0-9a-f-]{36}$/);
      expect(tui.args.slice(0, 2)).toEqual(["--session-id", sessionId]);

      // The first Message reaches the TUI through its channel.
      const env = { ...wrapper.env, CLAUDE_CODE_SESSION_ID: sessionId };
      const channel = yield* startChannel(env);
      yield* eventually(regent.show(thread.id), (detail) => detail.attach?.adapter === true);
      expect(
        (yield* verbs.ben.send({ to: { ref: thread.id }, body: "First task." })).sent,
      ).toMatchObject({ outcome: "woke" });
      yield* waitFor(() => channel.pushes.length === 1);
      const session = claudeSession({ env, sessionId, dir: transcripts });
      yield* session.fire("SessionStart", { source: "startup" });
      yield* session.prompt("p1", channelPrompt(channel.pushes[0]!), "peer");
      yield* session.stop("p1", "Done.");
      yield* eventually(regent.messages(thread.id), (messages) =>
        messages.some((m) => m[0] === "First task." && m[2] === "delivered"),
      );

      // Detached, it resumes that session Headless.
      yield* session.end("prompt_input_exit");
      yield* wrapper.exited(0);
      yield* verbs.ben.send({ to: { ref: thread.id }, body: "Next." });
      yield* waitFor(() => fake.processes.length === 1);
      expect(fake.latest.spec).toMatchObject({ sessionRef: sessionId, mustResume: true });
    }).pipe(Effect.scoped),
  );

  it.effect("queues steer and interrupt Messages, and says why", () =>
    Effect.gen(function* () {
      const { regent, verbs, idleThread, attachRunning } = yield* setupClaude();
      const { thread } = yield* idleThread;
      const { channel, session } = yield* attachRunning(thread.id);
      yield* session.prompt("p2", "Work on it.");
      yield* eventually(regent.show(thread.id), (detail) => detail.turnState === "working");

      for (const mode of ["steer", "interrupt"] as const) {
        expect(
          (yield* verbs.ben.send({ to: { ref: thread.id }, body: `By ${mode}.`, mode: mode })).sent,
        ).toMatchObject({
          outcome: "queued",
          fallback: `regent cannot ${mode} an Attached claude TUI`,
        });
      }
      yield* settle;
      expect(channel.pushes).toHaveLength(0);
      // The turn's end delivers both, together.
      yield* session.stop("p2", "Done.");
      yield* waitFor(() => channel.pushes.length === 1);
      expect(channel.pushes[0]!.content).toMatch(/By steer\.[\s\S]*By interrupt\./);
    }).pipe(Effect.scoped),
  );
});

describe("the Adapter of an Attached Claude TUI", () => {
  it.effect("is the newest authenticated connection for the Lease holder, and only that", () =>
    Effect.gen(function* () {
      const { verbs, idleThread, attachRunning } = yield* setupClaude();
      const { thread } = yield* idleThread;
      const first = yield* attachRunning(thread.id);
      // The channel server restarts (Claude Code reconnects it): the new one takes over.
      const second = yield* startChannel(first.env);
      yield* waitFor(() =>
        first.channel.stderr().includes("a newer Adapter for the Thread took over"),
      );
      // A nested claude from the agent's shell inherits the token, but runs its own session.
      const nested = yield* startChannel({
        ...first.env,
        CLAUDE_CODE_SESSION_ID: "33333333-3333-4333-8333-333333333333",
      });
      yield* settle;

      yield* verbs.ben.send({ to: { ref: thread.id }, body: "Who gets this?" });
      yield* waitFor(() => second.pushes.length === 1);
      yield* settle;
      expect(first.channel.pushes).toHaveLength(0);
      expect(nested.pushes).toHaveLength(0);
      expect(second.pushes[0]!.content).toContain("Who gets this?");
    }).pipe(Effect.scoped),
  );
});

describe("/clear in an Attached Claude TUI", () => {
  it.effect("moves the Thread to the new session, and the channel and tools keep working", () =>
    Effect.gen(function* () {
      const { fake, regent, verbs, idleThread, attachRunning } = yield* setupClaude();
      const { thread, process } = yield* idleThread;
      const { channel, session, wrapper } = yield* attachRunning(thread.id);
      const cleared = "44444444-4444-4444-8444-444444444444";

      yield* session.clear(cleared);
      const detail = yield* eventually(
        regent.show(thread.id),
        (detail) => detail.session.current === cleared,
      );
      expect(detail.session.superseded).toEqual([process.sessionRef]);

      // The channel server started before /clear, under the old session id.
      const listed = yield* Effect.promise(() =>
        channel.client.callTool({ name: "regent_threads", arguments: {} }),
      );
      expect(listed.isError).toBeUndefined();
      yield* verbs.ben.send({ to: { ref: thread.id }, body: "After the clear." });
      yield* waitFor(() => channel.pushes.length === 1);
      yield* session.prompt("p2", channelPrompt(channel.pushes[0]!), "peer");
      yield* eventually(regent.messages(thread.id), (messages) =>
        messages.some((m) => m[0] === "After the clear." && m[2] === "delivered"),
      );
      yield* session.stop("p2", "Done.");

      // Detached, the Thread resumes the new session Headless.
      yield* session.end("prompt_input_exit");
      yield* wrapper.exited(0);
      yield* verbs.ben.send({ to: { ref: thread.id }, body: "Headless again." });
      yield* waitFor(() => fake.processes.length === 2);
      expect(fake.latest.spec.sessionRef).toBe(cleared);
    }).pipe(Effect.scoped),
  );

  it.effect("creates a cleared session that never ran a turn when Attached again", () =>
    Effect.gen(function* () {
      const { regent, verbs, idleThread, attachRunning, layout, runWrapper } = yield* setupClaude();
      const { thread } = yield* idleThread;
      const { session, wrapper } = yield* attachRunning(thread.id);
      const cleared = "55555555-5555-4555-8555-555555555555";
      yield* session.clear(cleared);
      yield* eventually(regent.show(thread.id), (detail) => detail.session.current === cleared);
      // Closed with no prompt: Claude Code wrote no conversation for the cleared session.
      yield* session.end("prompt_input_exit");
      yield* wrapper.exited(0);

      yield* verbs.ben.attach({ thread: { ref: thread.id } });
      yield* waitFor(() => layout.opens.length === 2);
      const { tui } = yield* runWrapper;
      expect(tui.args.slice(0, 2)).toEqual(["--session-id", cleared]);
    }).pipe(Effect.scoped),
  );
});

describe("turns in an Attached Claude TUI", () => {
  /**
   * An idle Attached Thread whose mid-turn Attach's Continuation spent a Wake, so a reset shows.
   */
  const attachedAfterContinuation = Effect.gen(function* () {
    const { fake, regent, verbs, headlessSession, attachRunning } = yield* setupClaude();
    const thread = (yield* verbs.ben.create({ where: { project: "alpha" } })).thread;
    yield* verbs.ben.send({ to: { ref: thread.id }, body: "Long task." });
    yield* waitFor(() => fake.processes.length === 1 && fake.latest.prompts.length === 1);
    const process = fake.latest;
    yield* process.startTurn;
    yield* headlessSession(process).prompt("p1", "[regent: from ben]\nLong task.", undefined);
    yield* eventually(regent.show(thread.id), (detail) => detail.turnState === "working");
    const seen: Array<PeekEvent> = [];
    yield* regent.peek(thread.id).pipe(
      Stream.runForEach((event) => Effect.sync(() => seen.push(event))),
      Effect.forkScoped,
    );
    yield* waitFor(() => seen.length > 0);
    const fiber = yield* attachRunning(thread.id).pipe(Effect.forkScoped);
    yield* waitFor(() =>
      seen.some((event) => "kind" in event && event.kind === "awaiting-tool-boundary"),
    );
    yield* process.activity({ kind: "tool-ended", tool: "Bash", isError: false });
    const { channel, session } = yield* Fiber.join(fiber);
    yield* waitFor(() => channel.pushes.length === 1);
    yield* session.prompt("p2", channelPrompt(channel.pushes[0]!), "peer");
    yield* session.stop("p2", "Picked it back up.");
    const continued = yield* eventually(
      regent.show(thread.id),
      (detail) => detail.turnState === "idle",
    );
    expect(continued.wakeBudgetLeft).toBe(continued.wakeBudget - 1);
    return { regent, thread, session };
  });

  it.effect("count as Ben's when typed, resetting the Wake budget, but not when scheduled", () =>
    Effect.gen(function* () {
      const { regent, thread, session } = yield* attachedAfterContinuation;

      // A scheduled wakeup's prompt reads like a typed one; its transcript row says otherwise.
      yield* session.prompt("p3", "Check the build again.", "scheduled");
      yield* session.stop("p3", "Still green.");
      const scheduled = yield* eventually(
        regent.show(thread.id),
        (detail) => detail.recentTurns[0]?.status === "completed",
      );
      expect(scheduled.recentTurns[0]).toMatchObject({ origin: "harness" });
      expect(scheduled.wakeBudgetLeft).toBe(scheduled.wakeBudget - 1);

      yield* session.prompt("p4", "Now add tests.", "human");
      yield* session.stop("p4", "Added.");
      const typed = yield* eventually(
        regent.show(thread.id),
        (detail) =>
          detail.recentTurns[0]?.status === "completed" && detail.recentTurns.length === 4,
      );
      expect(typed.recentTurns[0]).toMatchObject({ origin: "ben" });
      expect(typed.wakeBudgetLeft).toBe(typed.wakeBudget);
    }).pipe(Effect.scoped),
  );

  it.effect("count as Ben's when typed while Stop hooks ran, with no UserPromptSubmit (#58)", () =>
    Effect.gen(function* () {
      const { regent, thread, session } = yield* attachedAfterContinuation;

      // A scheduled wakeup queued the same way stays the Harness's.
      yield* session.queued("p3", "Check the build again.", "scheduled");
      yield* session.stop("p3", "Still green.");
      const scheduled = yield* eventually(
        regent.show(thread.id),
        (detail) => detail.recentTurns.length === 3,
      );
      expect(scheduled.recentTurns[0]).toMatchObject({ origin: "harness", status: "completed" });
      expect(scheduled.wakeBudgetLeft).toBe(scheduled.wakeBudget - 1);

      // Ben typed while p3's Stop hooks ran: only the Stop fires, and the row says human.
      yield* session.queued("p4", "Now add tests.");
      yield* session.stop("p4", "Added.");
      const typed = yield* eventually(
        regent.show(thread.id),
        (detail) => detail.recentTurns.length === 4,
      );
      expect(typed.recentTurns[0]).toMatchObject({ origin: "ben", status: "completed" });
      expect(typed.wakeBudgetLeft).toBe(typed.wakeBudget);
    }).pipe(Effect.scoped),
  );

  // #114: a typed turn counts as Ben's only once its transcript row confirms it, at its end
  // (`confirmBen`), so that is where what a Child held goes free.
  it.effect("a turn Ben types releases what the Thread's Child held, and delivers it", () =>
    Effect.gen(function* () {
      const fixture = yield* setupClaude({ config: "wake_budget = 1\n" });
      const { fake, regent } = fixture;
      const { thread, process } = yield* fixture.idleThread;
      const link = yield* fixture.linkOf(process, { harness: "claude" });
      yield* link.delegate({ task: "Work.", name: "kid" });
      const kid = yield* regent.show("kid");
      const kidProcess = yield* fixture.processOf(fake, kid.id);
      yield* waitFor(() => kidProcess.prompts.length === 1);
      // The Request spent kid's one Wake. It holds the Parent's next plain Message.
      yield* kidProcess.startTurn;
      yield* fixture.headlessSession(kidProcess).prompt("k1", kidProcess.prompts[0]!, undefined);
      yield* kidProcess.result({ outcome: "interrupted" });
      yield* kidProcess.handled;
      expect((yield* link.send({ to: "kid", body: "Also this." })).text).toMatch(/^Held:/);
      const { session } = yield* fixture.attachRunning(thread.id);

      yield* session.prompt("p2", "Carry on.", "human");
      yield* session.stop("p2", "Carried on.");
      yield* waitFor(() => kidProcess.prompts.length === 2);
      expect(kidProcess.prompts[1]).toContain("Also this.");
      expect(yield* regent.show(kid.id)).toMatchObject({ wakeBudgetLeft: 1, heldCount: 0 });
    }).pipe(Effect.scoped),
  );
});

describe("Detach for Claude", () => {
  /** An Attached Thread whose TUI is running a turn Ben typed. */
  const attachedMidTurn = Effect.gen(function* () {
    const fixture = yield* setupClaude();
    const { thread } = yield* fixture.idleThread;
    const attached = yield* fixture.attachRunning(thread.id);
    yield* attached.session.prompt("p2", "Refactor the parser.");
    yield* eventually(fixture.regent.show(thread.id), (detail) => detail.turnState === "working");
    return { ...fixture, ...attached, thread };
  });

  it.effect("resumes Headless with a Continuation when the TUI closed mid-turn", () =>
    Effect.gen(function* () {
      const { fake, regent, thread, session, wrapper } = yield* attachedMidTurn;
      // The Rex tab closes: SessionEnd carries the running prompt, and no marker was written.
      yield* session.end("other", "p2");
      expect(yield* wrapper.exited(129)).toMatchObject({ result: { outcome: "continued" } });

      yield* waitFor(() => fake.processes.length === 2 && fake.latest.prompts.length === 1);
      expect(fake.latest.prompts[0]).toMatch(/The TUI the human had open on this session closed/);
      expect(fake.latest.prompts[0]).toMatch(/Continue where you left off/);
      const detail = yield* regent.show(thread.id);
      expect(detail.mode).toBe("headless");
      expect(detail.recentTurns[0]).toMatchObject({ origin: "ben", status: "interrupted" });
    }).pipe(Effect.scoped),
  );

  it.effect("leaves the Thread idle, its Inbox held, when Ben pressed Esc before closing", () =>
    Effect.gen(function* () {
      const { fake, regent, thread, session, wrapper } = yield* attachedMidTurn;
      yield* session.escape("p2");
      yield* session.end("other", "p2");
      expect(yield* wrapper.exited(0)).toMatchObject({ result: { outcome: "held" } });

      const detail = yield* regent.show(thread.id);
      expect(detail.mode).toBe("headless");
      expect(detail.recentTurns[0]).toMatchObject({ origin: "ben", status: "interrupted" });
      // Ben stopped it, so a Message waits until he next speaks to the Thread (amendment 11).
      yield* settle;
      expect(fake.processes).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the Inbox held when Ben stops a turn again before closing", () =>
    Effect.gen(function* () {
      const { regent, thread, session, wrapper, attachRunning } = yield* attachedMidTurn;
      yield* session.escape("p2");
      yield* session.end("other", "p2");
      expect(yield* wrapper.exited(0)).toMatchObject({ result: { outcome: "held" } });

      // Attached again, Ben types, stops that turn too, and closes the TUI.
      const again = yield* attachRunning(thread.id);
      yield* again.session.prompt("p3", "Try another way.");
      yield* eventually(regent.show(thread.id), (detail) => detail.turnState === "working");
      yield* again.session.escape("p3");
      yield* again.session.end("other", "p3");
      expect(yield* again.wrapper.exited(0)).toMatchObject({ result: { outcome: "held" } });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "releases the held Inbox when Ben's queued turn fails, with no UserPromptSubmit (#58)",
    () =>
      Effect.gen(function* () {
        const { fake, regent, verbs, thread, session, wrapper, attachRunning } =
          yield* attachedMidTurn;
        // A peer Thread, running Headless, whose channel server sends as it.
        const peer = (yield* verbs.ben.create({ where: { project: "alpha" }, name: "peer" }))
          .thread;
        yield* verbs.ben.send({ to: { ref: peer.id }, body: "Stand by." });
        yield* waitFor(() => fake.processes.some((p) => p.spec.threadId === peer.id));
        const peerProcess = fake.processes.find((p) => p.spec.threadId === peer.id)!;
        const peerChannel = yield* startChannel({
          ...peerProcess.spec.env,
          CLAUDE_CODE_SESSION_ID: peerProcess.sessionRef,
        });
        yield* session.escape("p2");
        yield* session.end("other", "p2");
        expect(yield* wrapper.exited(0)).toMatchObject({ result: { outcome: "held" } });
        // Not Ben's Message, so it waits behind his stop.
        const sent = yield* Effect.promise(() =>
          peerChannel.client.callTool({
            name: "regent_send",
            arguments: { to: thread.id, body: "Waiting note." },
          }),
        );
        expect(sent.isError).toBeUndefined();

        const again = yield* attachRunning(thread.id);
        yield* settle;
        expect(again.channel.pushes).toHaveLength(0);
        // Ben typed while Stop hooks ran: only the turn's end fires, and the row says human.
        yield* again.session.queued("p3", "Try another way.");
        yield* again.session.fire("StopFailure", { prompt_id: "p3", error: "rate_limit" });
        yield* waitFor(() => again.channel.pushes.length === 1);
        expect(again.channel.pushes[0]!.content).toContain("Waiting note.");
        const detail = yield* regent.show(thread.id);
        expect(detail.recentTurns[0]).toMatchObject({ origin: "ben", status: "failed" });
      }).pipe(Effect.scoped),
  );

  it.effect("leaves the Thread idle when the TUI closed between turns", () =>
    Effect.gen(function* () {
      const { fake, regent, thread, session, wrapper } = yield* attachedMidTurn;
      yield* session.stop("p2", "Refactored.");
      yield* session.end("prompt_input_exit");
      expect(yield* wrapper.exited(0)).toMatchObject({ result: { outcome: "idle" } });
      expect((yield* regent.show(thread.id)).turnState).toBe("idle");
      yield* settle;
      expect(fake.processes).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "known limitation: Esc while Claude was thinking leaves no marker, so a close then continues the turn",
    () =>
      Effect.gen(function* () {
        // Claude writes nothing for an Esc before any output (turn spike 3b), so regent cannot
        // tell it from a TUI closed mid-turn, and treats it as died mid-turn (#1).
        const { fake, session, wrapper } = yield* attachedMidTurn;
        yield* session.end("other", "p2");
        expect(yield* wrapper.exited(0)).toMatchObject({ result: { outcome: "continued" } });
        yield* waitFor(() => fake.processes.length === 2 && fake.latest.prompts.length === 1);
        expect(fake.latest.prompts[0]).toMatch(/Continue where you left off/);
      }).pipe(Effect.scoped),
  );
});
