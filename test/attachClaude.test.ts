/**
 * Attach and detach for Claude (ticket #10), driven over the daemon socket as the CLI, the
 * attached-run wrapper, the adapter plugin's hook script, and its channel server drive it. A
 * fake driver plays the headless process and a fake layout the Rex side; the hooks and the
 * channel server are the real ones, run as Claude Code runs them.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { LEAD_BLOCK, LEAD_ROLE, roleBlocksIn, setupAttach, tuiCommand } from "./attachFixture.ts";
import { type ChannelPush, channelPrompt, claudeSession, startChannel } from "./claudeSession.ts";
import { failingSends } from "./failingSends.ts";
import { hooksOf } from "./createFixture.ts";
import { rejected, tempStateDir } from "./harness.ts";
import { readOutsideDaemon, waitOutsideDaemon } from "./realWait.ts";
import { socketProxy } from "./socketProxy.ts";
import { deliveriesCheck } from "../src/doctor/doctor.ts";
import type { PeekEvent } from "../src/headless/operations.ts";

const setupClaude = (
  options: Parameters<typeof setupAttach>[0] & {
    /** The daemon reads the transcripts the test writes, as it reads Claude Code's. */
    readonly readsTranscripts?: boolean;
  } = {},
) =>
  Effect.gen(function* () {
    const { readsTranscripts, ...attachOptions } = options;
    const transcripts = yield* tempStateDir;
    const fixture = yield* setupAttach({
      harness: "claude",
      ...(readsTranscripts === true
        ? {
            transcriptOf: (sessionRef: string) =>
              claudeSession({ env: {}, sessionId: sessionRef, dir: transcripts }).transcriptPath(),
          }
        : {}),
      ...attachOptions,
    });
    const {
      fake,
      wrapperFor,
      world: { regent, verbs, layout, drain },
    } = fixture;

    /** The headless process's Claude session, seen through its hooks. */
    const headlessSession = (process: (typeof fake.processes)[number]) =>
      claudeSession({ env: process.spec.env, sessionId: process.sessionRef, dir: transcripts });

    /** A Thread whose headless process ran one turn and is idle. */
    const idleThread = Effect.gen(function* () {
      const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
      yield* verbs.human.send({ to: { ref: thread.id }, body: "First task." });
      yield* drain();
      const process = fake.latest;
      expect(process.spec.threadId).toBe(thread.id);
      const session = headlessSession(process);
      yield* process.startTurn;
      yield* session.prompt("p1", "[regent: from human]\nFirst task.", undefined);
      yield* session.stop("p1", "Did it.");
      yield* process.result({
        outcome: "completed",
        finalText: "Did it.",
        promptRefs: process.promptRefs,
      });
      // The hooks' reports are committed when the hook returns; the result's once handled.
      yield* process.handled;
      yield* drain();
      return { thread, process, session };
    });

    /**
     * Waits until the channel server has pushed Claude Code one delivery: the daemon's part ends
     * when it hands the frame to the channel server's stream, a subprocess's.
     */
    const pushed = (channel: { readonly pushes: ReadonlyArray<ChannelPush> }) =>
      Effect.gen(function* () {
        yield* drain();
        yield* waitOutsideDaemon(
          "the channel server pushes the delivery to Claude Code",
          () => channel.pushes.length > 0,
        );
        expect(channel.pushes).toHaveLength(1);
      });

    /** Plays the wrapper the layout runs for the latest open, up to the TUI's start. */
    const runWrapper = Effect.gen(function* () {
      const wrapper = wrapperFor(layout.opens.at(-1)!.request);
      const tui = yield* wrapper.ready();
      yield* wrapper.started;
      return { wrapper, tui };
    });

    /** Starts the TUI's channel server, and waits until it is the Thread's live adapter. */
    const startAdapter = (threadId: string, env: Readonly<Record<string, string>>) =>
      Effect.gen(function* () {
        const channel = yield* startChannel(env);
        yield* readOutsideDaemon(
          "the channel server registers as the Thread's adapter",
          regent.show(threadId),
          (detail) => detail.attach?.adapter === true,
        );
        yield* drain();
        return channel;
      });

    /**
     * Plays the wrapper and the TUI's Claude session, with its channel server, for the layout open
     * an attach made, until the adapter is live.
     */
    const playTui = (threadId: string) =>
      Effect.gen(function* () {
        const { wrapper, tui } = yield* runWrapper;
        const sessionId = (yield* regent.show(threadId)).session.current as string;
        const env = { ...wrapper.env, CLAUDE_CODE_SESSION_ID: sessionId };
        const channel = yield* startAdapter(threadId, env);
        const session = claudeSession({ env, sessionId, dir: transcripts });
        return { wrapper, tui, channel, session, env };
      });

    /**
     * Attaches the Thread and plays its TUI (`playTui`). The open effect runs until the wrapper
     * reports the TUI started, so the layout's open is awaited, not drained.
     */
    const attachRunning = (threadId: string) =>
      Effect.gen(function* () {
        const before = layout.opens.length;
        yield* verbs.human.attach({ thread: { ref: threadId } });
        yield* layout.opened(before + 1);
        return yield* playTui(threadId);
      });

    /** Records the Thread's peek events from now on, once the subscription is live. */
    const peekQueue = (threadId: string) =>
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<PeekEvent>();
        yield* regent.peek(threadId).pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        // The stream's first event says the subscription is live.
        yield* Queue.take(events);
        return events;
      });

    return {
      ...fixture,
      transcripts,
      headlessSession,
      idleThread,
      pushed,
      runWrapper,
      startAdapter,
      playTui,
      attachRunning,
      peekQueue,
    };
  });

/** Takes peek events until the daemon says it waits for the running call's tool boundary. */
const awaitingToolBoundary = (events: Queue.Queue<PeekEvent>) =>
  Effect.gen(function* () {
    while (true) {
      const event = yield* Queue.take(events);
      if ("kind" in event && event.kind === "awaiting-tool-boundary") return;
    }
  });

describe("Attach for Claude", () => {
  it.effect("opens claude --resume on the Thread's session, and the channel wakes the TUI", () =>
    Effect.gen(function* () {
      const {
        pushed,
        fake,
        idleThread,
        attachRunning,
        world: { regent, verbs, layout, drain },
      } = yield* setupClaude();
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
        (yield* verbs.human.send({ to: { ref: thread.id }, body: "Hello, TUI." })).sent,
      ).toMatchObject({ outcome: "woke" });
      yield* pushed(channel);
      const push = channel.pushes[0]!;
      expect(push.content).toContain("Hello, TUI.");
      // Claude Code starts a turn on the push, which the hooks report.
      yield* session.prompt("p2", channelPrompt(push), "peer");
      yield* drain();
      const detail = yield* regent.show(thread.id);
      expect(detail.turnState).toBe("working");
      expect(detail.recentTurns[0]).toMatchObject({ origin: "regent", status: "open" });
      expect(detail.recentMessages[0]).toMatchObject({ body: "Hello, TUI.", status: "delivered" });
      // No headless process starts while the TUI holds the lease.
      expect(fake.processes).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("holds what waits from an adapter live at the start, while the user's turn runs", () =>
    Effect.gen(function* () {
      const {
        transcripts,
        idleThread,
        startAdapter,
        wrapperFor,
        world: { regent, verbs, layout, drain },
      } = yield* setupClaude();
      const { thread } = yield* idleThread;
      yield* verbs.human.attach({ thread: { ref: thread.id } });
      yield* layout.opened(1);
      const wrapper = wrapperFor(layout.opens[0]!.request);
      yield* wrapper.ready();
      const sessionId = (yield* regent.show(thread.id)).session.current as string;
      const env = { ...wrapper.env, CLAUDE_CODE_SESSION_ID: sessionId };
      // The channel server registers, and the user types, before the wrapper reports the start.
      const channel = yield* startAdapter(thread.id, env);
      const session = claudeSession({ env, sessionId, dir: transcripts });
      yield* session.prompt("p2", "Look at the logs first.");
      yield* drain();
      expect(
        (yield* verbs.human.send({ to: { ref: thread.id }, body: "For the TUI." })).sent.outcome,
      ).toBe("queued");

      // Claude Code would take a push into the user's turn: what waits goes at its end (#553).
      yield* wrapper.started;
      yield* drain();
      expect((yield* regent.show(thread.id)).turnState).toBe("working");
      expect(channel.pushes).toEqual([]);

      yield* session.stop("p2", "The logs are clean.");
      yield* drain();
      yield* waitOutsideDaemon(
        "the channel server pushes what waited once the user's turn ends",
        () => channel.pushes.length === 1,
      );
      expect(channel.pushes[0]!.content).toContain("For the TUI.");
    }).pipe(Effect.scoped),
  );

  it.effect("never raises turn-silent for a turn in the TUI, which no driver reports (#385)", () =>
    Effect.gen(function* () {
      const {
        pushed,
        idleThread,
        attachRunning,
        world: { regent, verbs, drain },
      } = yield* setupClaude();
      const { thread } = yield* idleThread;
      const { channel, session } = yield* attachRunning(thread.id);
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Work in the TUI." });
      yield* pushed(channel);
      yield* session.prompt("p2", channelPrompt(channel.pushes[0]!), "peer");
      yield* drain();
      expect((yield* regent.show(thread.id)).turnState).toBe("working");

      yield* TestClock.adjust("30 minutes");
      yield* drain({ advance: true });
      expect((yield* regent.attention()).filter((item) => item.kind === "turn-silent")).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "interrupts a mid-turn Thread at its next tool boundary, and the channel continues it",
    () =>
      Effect.gen(function* () {
        const {
          pushed,
          fake,
          headlessSession,
          playTui,
          peekQueue,
          world: { layout, regent, verbs, drain },
        } = yield* setupClaude();
        const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
        yield* verbs.human.send({ to: { ref: thread.id }, body: "Long task." });
        yield* drain();
        expect(fake.processes).toHaveLength(1);
        const process = fake.latest;
        expect(process.prompts).toHaveLength(1);
        yield* process.startTurn;
        yield* headlessSession(process).prompt("p1", "[regent: from human]\nLong task.", undefined);
        yield* process.handled;
        yield* drain();
        expect((yield* regent.show(thread.id)).turnState).toBe("working");

        const peeked = yield* peekQueue(thread.id);
        yield* verbs.human.attach({ thread: { ref: thread.id } });
        yield* awaitingToolBoundary(peeked);
        expect(process.interrupts).toBe(0);
        // The layout ran before the yield began to wait (#501).
        expect(layout.opens).toHaveLength(1);

        // The SDK reports the tool's end; the interrupt fires, and the process is stopped. Its
        // hooks report nothing more: the turn is cut when the process is gone.
        yield* process.activity({ kind: "tool-ended", tool: "Bash", isError: false });
        yield* process.interrupted(1);
        const { channel, session } = yield* playTui(thread.id);

        yield* pushed(channel);
        const push = channel.pushes[0]!;
        expect(push.content).toMatch(/The human attached to this session/);
        expect(push.content).toMatch(/Continue where you left off/);
        yield* session.prompt("p2", channelPrompt(push), "peer");
        yield* drain();
        const detail = yield* regent.show(thread.id);
        expect(detail.recentTurns).toHaveLength(2);
        expect(detail.recentTurns[0]).toMatchObject({ origin: "continuation", status: "open" });
        expect(detail.recentTurns[1]).toMatchObject({ status: "interrupted" });
      }).pipe(Effect.scoped),
  );

  it.effect("with an approval pending, supersedes it and interrupts the call at once", () =>
    Effect.gen(function* () {
      const {
        pushed,
        fake,
        headlessSession,
        playTui,
        world: { regent, verbs, layout, drain, dispatch, query },
      } = yield* setupClaude();
      const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Write the file." });
      yield* drain();
      expect(fake.processes).toHaveLength(1);
      const process = fake.latest;
      expect(process.prompts).toHaveLength(1);
      yield* process.startTurn;
      yield* headlessSession(process).prompt(
        "p1",
        "[regent: from human]\nWrite the file.",
        undefined,
      );
      yield* process.requestApproval({
        requestId: "toolu_1",
        tool: "Write",
        input: { file_path: "/tmp/out.txt", content: "hi" },
      });
      yield* process.handled;
      yield* drain();
      const asked = yield* regent.show(thread.id);
      expect(asked.approvals).toHaveLength(1);
      const approvalId = asked.approvals[0]!.id;

      yield* verbs.human.attach({ thread: { ref: thread.id } });
      // The call waits on the user, so it reaches no tool boundary: the interrupt comes at once, and
      // withdraws the call, as Claude's SDK does.
      yield* process.interrupted(1);
      yield* process.withdrawApproval("toolu_1");
      yield* layout.opened(1);
      expect(process.interrupts).toBe(1);
      const { channel } = yield* playTui(thread.id);

      const detail = yield* regent.show(thread.id);
      expect(detail.approvals).toEqual([]);
      expect(detail.mode).toBe("attached");
      expect(yield* query("approval.get", { approvalId })).toMatchObject({
        status: "superseded",
      });
      // The call's withdrawal changes nothing: the approval neither expires nor blocks.
      const attention = (yield* query("attention.list", { all: false })).items;
      expect(
        attention.filter(
          (item) => item.kind === "approval-pending" || item.kind === "approval-expired",
        ),
      ).toEqual([]);
      expect(
        yield* rejected(dispatch("approval.answer", { approvalId, decision: "allow" }, thread.id)),
      ).toMatchObject({ error: { message: expect.stringContaining("superseded") } });
      // The TUI asks the user natively now, and the cut turn is continued there.
      yield* pushed(channel);
      expect(channel.pushes[0]!.content).toMatch(/Continue where you left off/);
    }).pipe(Effect.scoped),
  );

  it.effect("births a Thread with no session yet in the TUI, with no headless process", () =>
    Effect.gen(function* () {
      // `regent create --attach`: the Thread has had no Message.
      const {
        pushed,
        fake,
        transcripts,
        runWrapper,
        startAdapter,
        world: { regent, verbs, layout, drain },
      } = yield* setupClaude({ readsTranscripts: true });
      const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
      expect((yield* verbs.human.attach({ thread: { ref: thread.id } })).attached).toMatchObject({
        outcome: "attaching",
      });
      yield* layout.opened(1);
      const { wrapper, tui } = yield* runWrapper;
      const sessionId = (yield* regent.show(thread.id)).session.current as string;
      expect(sessionId).toMatch(/^[0-9a-f-]{36}$/);
      expect(tui.args.slice(0, 2)).toEqual(["--session-id", sessionId]);

      // The first Message reaches the TUI through its channel.
      const env = { ...wrapper.env, CLAUDE_CODE_SESSION_ID: sessionId };
      const channel = yield* startAdapter(thread.id, env);
      expect(
        (yield* verbs.human.send({ to: { ref: thread.id }, body: "First task." })).sent,
      ).toMatchObject({ outcome: "woke" });
      yield* pushed(channel);
      const session = claudeSession({ env, sessionId, dir: transcripts });
      yield* session.fire("SessionStart", { source: "startup" });
      yield* session.prompt("p1", channelPrompt(channel.pushes[0]!), "peer");
      yield* session.stop("p1", "Done.");
      yield* drain();
      expect(yield* regent.messages(thread.id)).toContainEqual([
        "First task.",
        expect.anything(),
        "delivered",
      ]);

      // Detached, it resumes that session headless.
      yield* session.end("prompt_input_exit");
      yield* wrapper.exited(0);
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Next." });
      yield* drain();
      expect(fake.processes).toHaveLength(1);
      expect(fake.latest.spec).toMatchObject({ sessionRef: sessionId, mustResume: true });
    }).pipe(Effect.scoped),
  );

  it.effect("queues steer and interrupt Messages, and says why", () =>
    Effect.gen(function* () {
      const {
        pushed,
        idleThread,
        attachRunning,
        world: { regent, verbs, drain },
      } = yield* setupClaude();
      const { thread } = yield* idleThread;
      const { channel, session } = yield* attachRunning(thread.id);
      yield* session.prompt("p2", "Work on it.");
      yield* drain();
      expect((yield* regent.show(thread.id)).turnState).toBe("working");

      for (const mode of ["steer", "interrupt"] as const) {
        expect(
          (yield* verbs.human.send({ to: { ref: thread.id }, body: `By ${mode}.`, mode: mode }))
            .sent,
        ).toMatchObject({
          outcome: "queued",
          fallback: `Regent cannot ${mode} an attached claude TUI`,
        });
      }
      yield* drain();
      // The daemon sent the channel server nothing: both wait in the inbox.
      expect((yield* regent.messages(thread.id)).slice(-2)).toEqual([
        ["By steer.", "queued", "pending"],
        ["By interrupt.", "queued", "pending"],
      ]);
      expect(channel.pushes).toHaveLength(0);
      // The turn's end delivers both, together.
      yield* session.stop("p2", "Done.");
      yield* pushed(channel);
      expect(channel.pushes[0]!.content).toMatch(/By steer\.[\s\S]*By interrupt\./);
    }).pipe(Effect.scoped),
  );
});

describe("the adapter of an attached Claude TUI", () => {
  it.effect("is the newest authenticated connection for the lease holder, and only that", () =>
    Effect.gen(function* () {
      const {
        pushed,
        idleThread,
        attachRunning,
        world: { verbs, subscribe },
      } = yield* setupClaude();
      const { thread } = yield* idleThread;
      const first = yield* attachRunning(thread.id);
      // The channel server restarts (Claude Code reconnects it): the new one takes over, and the
      // first one's stream ends.
      const second = yield* startChannel(first.env);
      yield* waitOutsideDaemon("the first channel server hears that a newer one took over", () =>
        first.channel.stderr().includes("a newer adapter for the Thread took over"),
      );
      // A nested claude from the agent's shell inherits the token, but runs its own session. No
      // signal marks its channel server's attempts to register, so the test makes one with the
      // same credentials, and the daemon refuses it.
      const nestedSession = "33333333-3333-4333-8333-333333333333";
      const nested = yield* startChannel({ ...first.env, CLAUDE_CODE_SESSION_ID: nestedSession });
      const from = { threadId: thread.id, token: first.env.REGENT_TOKEN, session: nestedSession };
      const registered = yield* Effect.exit(
        subscribe("adapter.deliveries", { from }).pipe(Stream.runDrain),
      );
      expect(registered).toMatchObject({ _tag: "Failure" });
      expect(String(registered)).toMatch(/is not Thread .*'s session/);

      yield* verbs.human.send({ to: { ref: thread.id }, body: "Who gets this?" });
      yield* pushed(second);
      expect(first.channel.pushes).toHaveLength(0);
      expect(nested.pushes).toHaveLength(0);
      expect(second.pushes[0]!.content).toContain("Who gets this?");
    }).pipe(Effect.scoped),
  );
});

describe("/clear in an attached Claude TUI", () => {
  it.effect("moves the Thread to the new session, and the channel and tools keep working", () =>
    Effect.gen(function* () {
      const {
        pushed,
        fake,
        idleThread,
        attachRunning,
        world: { regent, verbs, drain },
      } = yield* setupClaude();
      const { thread, process } = yield* idleThread;
      const { channel, session, wrapper } = yield* attachRunning(thread.id);
      const cleared = "44444444-4444-4444-8444-444444444444";

      yield* session.clear(cleared);
      yield* drain();
      const detail = yield* regent.show(thread.id);
      expect(detail.session.current).toBe(cleared);
      expect(detail.session.superseded).toEqual([process.sessionRef]);

      // The channel server started before /clear, under the old session id.
      const listed = yield* Effect.promise(() =>
        channel.client.callTool({ name: "regent_threads", arguments: {} }),
      );
      expect(listed.isError).toBeUndefined();
      yield* verbs.human.send({ to: { ref: thread.id }, body: "After the clear." });
      yield* pushed(channel);
      yield* session.prompt("p2", channelPrompt(channel.pushes[0]!), "peer");
      yield* drain();
      expect(yield* regent.messages(thread.id)).toContainEqual([
        "After the clear.",
        expect.anything(),
        "delivered",
      ]);
      yield* session.stop("p2", "Done.");

      // Detached, the Thread resumes the new session headless.
      yield* session.end("prompt_input_exit");
      yield* wrapper.exited(0);
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Headless again." });
      yield* drain();
      expect(fake.processes).toHaveLength(2);
      expect(fake.latest.spec.sessionRef).toBe(cleared);
    }).pipe(Effect.scoped),
  );

  it.effect("resumes a cleared session that never ran a turn when attached again (#744)", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        attachRunning,
        runWrapper,
        world: { regent, verbs, drain, layout },
      } = yield* setupClaude({ readsTranscripts: true });
      const { thread } = yield* idleThread;
      const { session, wrapper } = yield* attachRunning(thread.id);
      const cleared = "55555555-5555-4555-8555-555555555555";
      yield* session.clear(cleared);
      yield* drain();
      expect((yield* regent.show(thread.id)).session.current).toBe(cleared);
      // Closed with no prompt: the cleared session has no turn, but its transcript exists, and
      // Claude Code refuses `--session-id` on it.
      yield* session.end("prompt_input_exit");
      yield* wrapper.exited(0);

      yield* verbs.human.attach({ thread: { ref: thread.id } });
      yield* layout.opened(2);
      const { tui } = yield* runWrapper;
      expect(tui.args.slice(0, 2)).toEqual(["--resume", cleared]);
    }).pipe(Effect.scoped),
  );
});

describe("turns in an attached Claude TUI", () => {
  /**
   * An idle attached Thread whose mid-turn attach's continuation spent a wake, so a reset shows.
   */
  const attachedAfterContinuation = Effect.gen(function* () {
    const {
      pushed,
      fake,
      headlessSession,
      playTui,
      peekQueue,
      world: { regent, verbs, layout, drain },
    } = yield* setupClaude();
    const thread = (yield* verbs.human.create({ where: { project: "alpha" } })).thread;
    yield* verbs.human.send({ to: { ref: thread.id }, body: "Long task." });
    yield* drain();
    const process = fake.latest;
    expect(process.prompts).toHaveLength(1);
    yield* process.startTurn;
    yield* headlessSession(process).prompt("p1", "[regent: from human]\nLong task.", undefined);
    yield* process.handled;
    yield* drain();
    expect((yield* regent.show(thread.id)).turnState).toBe("working");
    const peeked = yield* peekQueue(thread.id);
    yield* verbs.human.attach({ thread: { ref: thread.id } });
    yield* awaitingToolBoundary(peeked);
    yield* process.activity({ kind: "tool-ended", tool: "Bash", isError: false });
    yield* layout.opened(1);
    const { channel, session } = yield* playTui(thread.id);
    yield* pushed(channel);
    yield* session.prompt("p2", channelPrompt(channel.pushes[0]!), "peer");
    yield* session.stop("p2", "Picked it back up.");
    yield* drain();
    const continued = yield* regent.show(thread.id);
    expect(continued.turnState).toBe("idle");
    expect(continued.wakeBudgetLeft).toBe(continued.wakeBudget - 1);
    return { regent, drain, thread, session };
  });

  it.effect(
    "count as the user's when typed, resetting the Wake budget, but not when scheduled",
    () =>
      Effect.gen(function* () {
        const { regent, drain, thread, session } = yield* attachedAfterContinuation;

        // A scheduled wakeup's prompt reads like a typed one; its transcript row says otherwise.
        yield* session.prompt("p3", "Check the build again.", "scheduled");
        yield* session.stop("p3", "Still green.");
        yield* drain();
        const scheduled = yield* regent.show(thread.id);
        expect(scheduled.recentTurns[0]).toMatchObject({ origin: "harness", status: "completed" });
        expect(scheduled.wakeBudgetLeft).toBe(scheduled.wakeBudget - 1);

        yield* session.prompt("p4", "Now add tests.", "human");
        yield* session.stop("p4", "Added.");
        yield* drain();
        const typed = yield* regent.show(thread.id);
        expect(typed.recentTurns).toHaveLength(4);
        expect(typed.recentTurns[0]).toMatchObject({ origin: "human", status: "completed" });
        expect(typed.wakeBudgetLeft).toBe(typed.wakeBudget);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "count as the user's when typed while Stop hooks ran, with no UserPromptSubmit (#58)",
    () =>
      Effect.gen(function* () {
        const { regent, drain, thread, session } = yield* attachedAfterContinuation;

        // A scheduled wakeup queued the same way stays the harness's.
        yield* session.queued("p3", "Check the build again.", "scheduled");
        yield* session.stop("p3", "Still green.");
        yield* drain();
        const scheduled = yield* regent.show(thread.id);
        expect(scheduled.recentTurns).toHaveLength(3);
        expect(scheduled.recentTurns[0]).toMatchObject({ origin: "harness", status: "completed" });
        expect(scheduled.wakeBudgetLeft).toBe(scheduled.wakeBudget - 1);

        // The user typed while p3's Stop hooks ran: only the Stop fires, and the row says human.
        yield* session.queued("p4", "Now add tests.");
        yield* session.stop("p4", "Added.");
        yield* drain();
        const typed = yield* regent.show(thread.id);
        expect(typed.recentTurns).toHaveLength(4);
        expect(typed.recentTurns[0]).toMatchObject({ origin: "human", status: "completed" });
        expect(typed.wakeBudgetLeft).toBe(typed.wakeBudget);
      }).pipe(Effect.scoped),
  );

  // #114: a typed turn counts as the user's only once its transcript row confirms it, at its end
  // (`confirmHuman`), so that is where what a child held goes free.
  it.effect("a turn the user types releases what the Thread's child held, and delivers it", () =>
    Effect.gen(function* () {
      const fixture = yield* setupClaude({ config: "wake_budget = 1\n" });
      const {
        fake,
        world: { regent, drain },
      } = fixture;
      const { thread, process } = yield* fixture.idleThread;
      const link = yield* fixture.world.linkOf(process, { harness: "claude" });
      yield* link.create({ task: "Work.", name: "kid" });
      yield* drain();
      const kid = yield* regent.show("kid");
      const kidProcess = yield* fixture.world.processOf(fake, kid.id);
      expect(kidProcess.prompts).toHaveLength(1);
      // The Request spent kid's one wake. It holds the parent's next plain Message.
      yield* kidProcess.startTurn;
      yield* fixture.headlessSession(kidProcess).prompt("k1", kidProcess.prompts[0]!, undefined);
      yield* kidProcess.result({ outcome: "interrupted" });
      yield* kidProcess.handled;
      expect((yield* link.send({ to: "kid", body: "Also this." })).text).toMatch(/^Held:/);
      const { session } = yield* fixture.attachRunning(thread.id);

      yield* session.prompt("p2", "Carry on.", "human");
      yield* session.stop("p2", "Carried on.");
      yield* drain();
      expect(kidProcess.prompts).toHaveLength(2);
      expect(kidProcess.prompts[1]).toContain("Also this.");
      expect(yield* regent.show(kid.id)).toMatchObject({ wakeBudgetLeft: 1, heldCount: 0 });
    }).pipe(Effect.scoped),
  );
});

// #494: Claude Code 2.1.335 fires `Interrupt` when an interrupt ends the main turn, so an
// interrupted turn ends then, and what waited for it is delivered as to an idle Thread.
describe("an interrupted turn in an attached Claude TUI", () => {
  /**
   * An attached Thread whose child is working on its Request, and whose TUI runs a turn the user
   * typed when the child's Reply arrives, so the Reply waits.
   */
  const replyWaiting = Effect.gen(function* () {
    const fixture = yield* setupClaude();
    const {
      fake,
      world: { regent, drain },
    } = fixture;
    const { thread, process } = yield* fixture.idleThread;
    const link = yield* fixture.world.linkOf(process, { harness: "claude" });
    yield* link.create({ task: "Look it up.", name: "kid" });
    yield* drain();
    const kidProcess = yield* fixture.world.processOf(fake, (yield* regent.show("kid")).id);
    const attached = yield* fixture.attachRunning(thread.id);
    yield* attached.session.prompt("p2", "Meanwhile, tidy the README.", "human");
    yield* drain();

    yield* kidProcess.startTurn;
    const kidSession = fixture.headlessSession(kidProcess);
    yield* kidSession.prompt("k1", kidProcess.prompts[0]!, undefined);
    yield* kidSession.stop("k1", "Found it.");
    yield* kidProcess.result({
      outcome: "completed",
      finalText: "Found it.",
      promptRefs: kidProcess.promptRefs,
    });
    yield* kidProcess.handled;
    yield* drain();
    const working = yield* regent.show(thread.id);
    expect(working.turnState).toBe("working");
    expect(working.recentMessages[0]).toMatchObject({ status: "pending" });
    expect(attached.channel.pushes).toHaveLength(0);
    return { ...fixture, ...attached, thread };
  });

  it.effect("ends at the interrupt, and the waiting Reply wakes the Thread", () =>
    Effect.gen(function* () {
      const {
        pushed,
        thread,
        session,
        channel,
        world: { regent, drain },
      } = yield* replyWaiting;
      yield* session.interrupt("p2");
      yield* pushed(channel);
      // Under a headline, since Claude Code shows it as `← regent: <its first line>` (#504).
      const [headline, blank, note] = channel.pushes[0]!.content.split("\n");
      expect(headline).toBe("kid replied: Found it.");
      expect(blank).toBe("");
      expect(note).toMatch(
        /^\[regent: Thread "kid" replied to your Request \S+ \("Look it up\."\)/,
      );
      expect(channel.pushes[0]!.content).toContain("Found it.");
      const stopped = yield* regent.show(thread.id);
      expect(stopped.recentTurns[0]).toMatchObject({ origin: "human", status: "interrupted" });

      // The Reply's prompt starts the next turn, which cuts nothing: p2 ended once, at the interrupt.
      yield* session.prompt("p3", channelPrompt(channel.pushes[0]!), "peer");
      yield* drain();
      const woken = yield* regent.show(thread.id);
      expect(woken.turnState).toBe("working");
      expect(woken.recentTurns.map((turn) => turn.status)).toEqual([
        "open",
        "interrupted",
        "completed",
      ]);
      expect(woken.recentMessages[0]).toMatchObject({ status: "delivered" });

      // A repeated or late Interrupt for p2 leaves the running turn be.
      yield* session.interrupt("p2");
      yield* drain();
      expect((yield* regent.show(thread.id)).recentTurns[0]).toMatchObject({ status: "open" });
    }).pipe(Effect.scoped),
  );

  it.effect("ends at a declined permission prompt as at Esc", () =>
    Effect.gen(function* () {
      const {
        pushed,
        thread,
        session,
        channel,
        world: { regent },
      } = yield* replyWaiting;
      yield* session.interrupt("p2", "permission_denied");
      yield* pushed(channel);
      const stopped = yield* regent.show(thread.id);
      expect(stopped.recentTurns[0]).toMatchObject({ status: "interrupted" });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "stays open without the hook, until the next prompt cuts it (Claude before 2.1.335)",
    () =>
      Effect.gen(function* () {
        const {
          thread,
          session,
          channel,
          world: { regent, drain },
        } = yield* replyWaiting;
        yield* session.escape("p2");
        yield* drain();
        expect((yield* regent.show(thread.id)).turnState).toBe("working");
        expect(channel.pushes).toHaveLength(0);

        yield* session.prompt("p3", "Never mind.", "human");
        yield* drain();
        const cut = yield* regent.show(thread.id);
        expect(cut.recentTurns.map((turn) => turn.status)).toEqual([
          "open",
          "interrupted",
          "completed",
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect("is the SDK result's to report in a headless process, not the hook's", () =>
    Effect.gen(function* () {
      const {
        idleThread,
        world: { regent, verbs, drain },
      } = yield* setupClaude();
      const { thread, process, session } = yield* idleThread;
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Second task." });
      yield* drain();
      yield* process.startTurn;
      yield* session.prompt("p2", process.prompts.at(-1)!, undefined);
      yield* session.interrupt("p2");
      yield* drain();
      expect((yield* regent.show(thread.id)).recentTurns[0]).toMatchObject({ status: "open" });

      yield* process.result({ outcome: "interrupted", promptRefs: process.promptRefs });
      yield* process.handled;
      yield* drain();
      expect((yield* regent.show(thread.id)).recentTurns[0]).toMatchObject({
        status: "interrupted",
      });
    }).pipe(Effect.scoped),
  );
});

// #383 (#411): a turn is matched to its delivery by the text the send stored, so what the prompt
// was rendered from may change between the send and the hook.
describe("a delivery's turn in an attached Claude TUI", () => {
  it.effect("is matched after its sender is renamed, and reads the delivery when it starts", () =>
    Effect.gen(function* () {
      const {
        pushed,
        idleThread,
        attachRunning,
        world: { regent, verbs, drain, linkOf },
      } = yield* setupClaude();
      const sender = yield* idleThread;
      const { thread } = yield* idleThread;
      const { channel, session } = yield* attachRunning(thread.id);
      const link = yield* linkOf(sender.process, { harness: "claude" });

      yield* link.send({ to: thread.id, body: "Check the build." });
      yield* pushed(channel);
      expect(channel.pushes[0]!.content).toContain(`"${sender.thread.name}"`);
      yield* verbs.human.rename({ thread: { ref: sender.thread.id }, name: "renamed" });
      const before = yield* regent.show(thread.id);
      expect(before.recentMessages[0]).toMatchObject({
        body: "Check the build.",
        status: "delivering",
      });

      yield* session.prompt("p2", channelPrompt(channel.pushes[0]!), "peer");
      yield* drain();
      const detail = yield* regent.show(thread.id);
      expect(detail.recentTurns[0]).toMatchObject({ origin: "regent", status: "open" });
      expect(detail.recentMessages[0]).toMatchObject({
        body: "Check the build.",
        status: "delivered",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("is matched after the question it carries ends", () =>
    Effect.gen(function* () {
      const {
        pushed,
        fake,
        idleThread,
        attachRunning,
        world: { regent, verbs, drain, linkOf, processOf, query },
      } = yield* setupClaude();
      const { thread, process } = yield* idleThread;
      const parentLink = yield* linkOf(process, { harness: "claude" });
      yield* parentLink.create({ task: "Work.", name: "kid" });
      const kid = yield* regent.show("kid");
      const kidProcess = yield* processOf(fake, kid.id);
      yield* kidProcess.startTurn;
      const { channel, session } = yield* attachRunning(thread.id);
      const kidLink = yield* linkOf(kidProcess, { harness: "claude" });

      // The child's question goes to the attached parent, and the child is archived, which
      // cancels the question, before the parent's TUI starts its turn.
      const asked = yield* kidLink.ask({ question: "Which branch?" });
      const questionId = /^question_id: (.+)$/m.exec(asked.text)![1]!;
      yield* pushed(channel);
      const question = channel.pushes[0]!;
      expect(question.content).toContain("Which branch?");
      yield* verbs.human.archive({ thread: { ref: kid.id } });
      yield* drain();
      expect(yield* query("request.get", { requestId: questionId })).toMatchObject({
        state: "cancelled",
      });

      yield* session.prompt("p2", channelPrompt(question), "peer");
      yield* drain();
      const detail = yield* regent.show(thread.id);
      expect(detail.recentTurns[0]).toMatchObject({ origin: "regent", status: "open" });
      expect(detail.recentMessages.find((m) => m.body === "Which branch?")).toMatchObject({
        status: "delivered",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("is matched by its channel's delivery_id when the text no longer matches", () =>
    Effect.gen(function* () {
      const {
        pushed,
        idleThread,
        attachRunning,
        world: { regent, verbs, drain },
      } = yield* setupClaude();
      const { thread } = yield* idleThread;
      const { channel, session } = yield* attachRunning(thread.id);
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Check the build." });
      yield* pushed(channel);
      const push = channel.pushes[0]!;
      expect((yield* regent.show(thread.id)).recentMessages[0]).toMatchObject({
        status: "delivering",
      });

      yield* session.prompt("p2", channelPrompt({ ...push, content: "Reworded." }), "peer");
      yield* drain();
      const detail = yield* regent.show(thread.id);
      expect(detail.recentTurns[0]).toMatchObject({ origin: "regent", status: "open" });
      expect(detail.recentMessages[0]).toMatchObject({
        body: "Check the build.",
        status: "delivered",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("is matched by a delivery_id Claude Code escaped as an XML attribute", () =>
    Effect.gen(function* () {
      const {
        pushed,
        idleThread,
        attachRunning,
        world: { regent, drain, linkOf },
      } = yield* setupClaude();
      const sender = yield* idleThread;
      const { thread } = yield* idleThread;
      const { channel, session } = yield* attachRunning(thread.id);
      const link = yield* linkOf(sender.process, { harness: "claude" });
      yield* link.send({ to: thread.id, body: "Check the build.", client_request_id: 'r&"1' });
      yield* pushed(channel);
      const push = channel.pushes[0]!;
      const escaped = push.meta.delivery_id!.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
      expect(escaped).not.toBe(push.meta.delivery_id);

      const prompt = channelPrompt({ meta: { delivery_id: escaped }, content: "Reworded." });
      yield* session.prompt("p2", prompt, "peer");
      yield* drain();
      expect((yield* regent.show(thread.id)).recentTurns[0]).toMatchObject({ origin: "regent" });
    }).pipe(Effect.scoped),
  );

  it.effect("is not matched by a prompt the user types while it waits", () =>
    Effect.gen(function* () {
      const {
        pushed,
        idleThread,
        attachRunning,
        world: { regent, verbs, drain },
      } = yield* setupClaude();
      const { thread } = yield* idleThread;
      const { channel, session } = yield* attachRunning(thread.id);
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Check the build." });
      yield* pushed(channel);

      yield* session.prompt("p2", "Hold on, fix the lint first.", "human");
      yield* drain();
      const detail = yield* regent.show(thread.id);
      expect(detail.recentTurns[0]).toMatchObject({ origin: "human", status: "open" });
      expect(detail.recentMessages[0]).toMatchObject({ status: "delivering" });
    }).pipe(Effect.scoped),
  );

  it.effect("is not matched by a delivery_id naming another Thread's delivery", () =>
    Effect.gen(function* () {
      const {
        pushed,
        idleThread,
        attachRunning,
        world: { regent, verbs, drain },
      } = yield* setupClaude();
      const other = yield* idleThread;
      const { thread } = yield* idleThread;
      const elsewhere = yield* attachRunning(other.thread.id);
      const { session } = yield* attachRunning(thread.id);
      yield* verbs.human.send({ to: { ref: other.thread.id }, body: "Not yours." });
      yield* pushed(elsewhere.channel);

      const push = elsewhere.channel.pushes[0]!;
      yield* session.prompt("p2", channelPrompt({ ...push, content: "Reworded." }), "peer");
      yield* drain();
      expect((yield* regent.show(thread.id)).recentTurns[0]).toMatchObject({
        origin: "human",
        status: "open",
      });
      expect((yield* regent.show(other.thread.id)).recentMessages[0]).toMatchObject({
        body: "Not yours.",
        status: "delivering",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("is not matched by a delivery_id naming a finished delivery", () =>
    Effect.gen(function* () {
      const {
        pushed,
        idleThread,
        attachRunning,
        world: { regent, verbs, drain },
      } = yield* setupClaude();
      const { thread } = yield* idleThread;
      const { channel, session } = yield* attachRunning(thread.id);
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Check the build." });
      yield* pushed(channel);
      const push = channel.pushes[0]!;
      yield* session.prompt("p2", channelPrompt(push), "peer");
      yield* session.stop("p2", "Green.");
      yield* drain();
      expect((yield* regent.show(thread.id)).recentTurns[0]).toMatchObject({
        origin: "regent",
        status: "completed",
      });

      yield* session.prompt("p3", channelPrompt({ ...push, content: "Reworded." }), "peer");
      yield* drain();
      expect((yield* regent.show(thread.id)).recentTurns[0]).toMatchObject({
        origin: "human",
        status: "open",
      });
    }).pipe(Effect.scoped),
  );
});

// #553: Claude Code shows a channel push that arrives mid-turn at the turn's next tool boundary,
// inside that turn, and fires no UserPromptSubmit for it.
describe("a delivery an attached Claude TUI takes into a running turn", () => {
  it.effect("is read when that turn ends, and the next Message goes out then", () =>
    Effect.gen(function* () {
      const {
        pushed,
        idleThread,
        attachRunning,
        world: { regent, verbs, drain },
      } = yield* setupClaude();
      const { thread } = yield* idleThread;
      const { channel, session } = yield* attachRunning(thread.id);
      const message = (body: string) =>
        regent
          .show(thread.id)
          .pipe(
            Effect.map((detail) =>
              detail.recentMessages.find((candidate) => candidate.body === body),
            ),
          );

      // The push reaches the idle TUI just as the user starts a turn of their own.
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Check the build." });
      yield* pushed(channel);
      yield* session.prompt("p2", "Refactor the parser.", "human");
      yield* session.absorbed(channelPrompt(channel.pushes[0]!));
      yield* drain();
      const second = yield* verbs.human.send({ to: { ref: thread.id }, body: "Then the docs." });
      expect(second.sent).toMatchObject({ outcome: "queued" });
      yield* drain();
      expect(channel.pushes).toHaveLength(1);

      yield* session.stop("p2", "Refactored, and the build is green.");
      yield* drain();
      expect(yield* message("Check the build.")).toMatchObject({ status: "delivered" });
      yield* waitOutsideDaemon(
        "the channel server pushes the next Message to Claude Code",
        () => channel.pushes.length === 2,
      );
      expect(channel.pushes[1]!.content).toContain("Then the docs.");
      yield* session.prompt("p3", channelPrompt(channel.pushes[1]!), "peer");
      yield* drain();
      expect(yield* message("Then the docs.")).toMatchObject({ status: "delivered" });
      expect((yield* regent.show(thread.id)).recentTurns[0]).toMatchObject({
        origin: "regent",
        status: "open",
      });
    }).pipe(Effect.scoped),
  );
});

// #560: a delivery stuck as sent held every later Message until a detach, which closed the TUI.
describe("regent doctor, for a delivery an attached Claude TUI was handed and no turn took", () => {
  it.effect("finds it, and --fix settles it from the transcript and sends it again", () =>
    Effect.gen(function* () {
      const sends = failingSends();
      const {
        idleThread,
        attachRunning,
        world: { regent, verbs, drain, socketPath },
      } = yield* setupClaude({
        readsTranscripts: true,
        settle: () => undefined,
        instrument: sends.instrument,
      });
      const { thread } = yield* idleThread;
      const { channel, session } = yield* attachRunning(thread.id);
      const status = (body: string) =>
        regent
          .show(thread.id)
          .pipe(
            Effect.map(
              (detail) =>
                detail.recentMessages.find((candidate) => candidate.body === body)?.status,
            ),
          );

      // The send is recorded, and its push never happens.
      sends.failNext();
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Check the build." });
      yield* drain();
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Then the docs." });
      yield* drain();
      expect(channel.pushes).toEqual([]);
      expect(yield* status("Then the docs.")).toBe("pending");
      // A TUI starts a turn for a push within seconds, so doctor waits a minute to call it stuck.
      expect(yield* deliveriesCheck(socketPath, false)).toEqual([
        { id: "deliveries", status: "ok", summary: "No attached Thread has a delivery stuck." },
      ]);
      yield* TestClock.adjust("2 minutes");

      const [found] = yield* deliveriesCheck(socketPath, false);
      expect(found).toMatchObject({
        id: "deliveries",
        status: "fail",
        summary: expect.stringMatching(
          /^Each of alpha:.+ \(delivery \S+; 1 Message, sent .+\) holds/,
        ),
        fix: expect.stringMatching(/^regent doctor --fix/),
      });

      const [fixed] = yield* deliveriesCheck(socketPath, true);
      expect(fixed).toMatchObject({ status: "ok", summary: expect.stringMatching(/^Settling/) });
      yield* drain();
      yield* waitOutsideDaemon(
        "the channel server pushes the settled Message to Claude Code",
        () => channel.pushes.length === 1,
      );
      // The transcript showed no turn took it, so it goes again, with what waited behind it.
      expect(channel.pushes[0]!.content).toContain("Check the build.");
      expect(channel.pushes[0]!.content).toContain("Then the docs.");
      yield* session.prompt("p2", channelPrompt(channel.pushes[0]!), "peer");
      yield* drain();
      expect(yield* status("Check the build.")).toBe("delivered");
      expect(yield* status("Then the docs.")).toBe("delivered");
      expect((yield* regent.show(thread.id)).attach).toMatchObject({ status: "running" });
      expect((yield* deliveriesCheck(socketPath, false))[0]).toMatchObject({ status: "ok" });
    }).pipe(Effect.scoped),
  );
});

// #650: an adapter that reconnected without a restart left what waited behind a delivery its
// dropped connection may have lost, until `regent doctor --fix`.
describe("A Claude channel server that reconnects without a daemon restart", () => {
  /**
   * An attached Thread whose idle TUI's channel server reaches the daemon through a proxy that
   * can cut its connection. Its hooks reach the daemon directly.
   */
  const attachedThroughProxy = Effect.gen(function* () {
    const fixture = yield* setupClaude();
    const {
      idleThread,
      runWrapper,
      startAdapter,
      transcripts,
      world: { regent, verbs, layout, socketPath },
    } = fixture;
    const { thread } = yield* idleThread;
    const before = layout.opens.length;
    yield* verbs.human.attach({ thread: { ref: thread.id } });
    yield* layout.opened(before + 1);
    const { wrapper } = yield* runWrapper;
    const sessionId = (yield* regent.show(thread.id)).session.current as string;
    const env = { ...wrapper.env, CLAUDE_CODE_SESSION_ID: sessionId };
    const proxy = yield* socketProxy(socketPath);
    const channel = yield* startAdapter(thread.id, { ...env, REGENT_SOCKET: proxy.path });
    const session = claudeSession({ env, sessionId, dir: transcripts });
    const message = (body: string) =>
      regent
        .show(thread.id)
        .pipe(
          Effect.map(
            (detail) => detail.recentMessages.find((candidate) => candidate.body === body)?.status,
          ),
        );

    /**
     * Sends A, whose frame the connection is cut at, and then B, once the daemon has seen the
     * adapter go; then lets the channel server reconnect.
     */
    const cutAtA = (forward: boolean) =>
      Effect.gen(function* () {
        proxy.cutAtNext({ forward });
        yield* verbs.human.send({ to: { ref: thread.id }, body: "Check the build." });
        yield* fixture.world.drain();
        yield* waitOutsideDaemon("the proxy cuts the channel server's connection at A", proxy.cut);
        if (forward) {
          yield* waitOutsideDaemon(
            "the channel server pushes A to Claude Code",
            () => channel.pushes.length === 1,
          );
        }
        yield* readOutsideDaemon(
          "the daemon sees the channel server's connection close",
          regent.show(thread.id),
          (detail) => detail.attach?.adapter === false,
        );
        expect(yield* message("Check the build.")).toBe("delivering");
        const queued = yield* verbs.human.send({ to: { ref: thread.id }, body: "Then the docs." });
        expect(queued.sent).toMatchObject({ outcome: "queued" });
        yield* fixture.world.drain();
        // Nothing reaches Claude Code while the channel server is away, A's push aside.
        expect(channel.pushes).toHaveLength(forward ? 1 : 0);
        proxy.release();
        yield* readOutsideDaemon(
          "the channel server reconnects, after its real-time backoff",
          regent.show(thread.id),
          (detail) => detail.attach?.adapter === true,
        );
        yield* fixture.world.drain();
      });

    return { ...fixture, thread, channel, session, message, cutAtA };
  });

  it.effect("sends A again, then B, when the dropped connection lost A", () =>
    Effect.gen(function* () {
      const {
        channel,
        session,
        message,
        cutAtA,
        world: { drain },
      } = yield* attachedThroughProxy;
      yield* cutAtA(false);
      yield* waitOutsideDaemon(
        "the channel server pushes A again, and B, to Claude Code",
        () => channel.pushes.length === 1,
      );
      expect(channel.pushes[0]!.content).toMatch(/Check the build\.[\s\S]*Then the docs\./);
      yield* session.prompt("p2", channelPrompt(channel.pushes[0]!), "peer");
      yield* drain();
      expect(yield* message("Check the build.")).toBe("delivered");
      expect(yield* message("Then the docs.")).toBe("delivered");
      expect(channel.pushes).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("holds B behind A, and sends nothing again, when Claude Code got A", () =>
    Effect.gen(function* () {
      const {
        channel,
        session,
        message,
        cutAtA,
        world: { drain },
      } = yield* attachedThroughProxy;
      yield* cutAtA(true);
      expect(channel.pushes).toHaveLength(1);
      expect(channel.pushes[0]!.content).toContain("Check the build.");
      expect(yield* message("Then the docs.")).toBe("pending");

      // Claude Code's turn takes A, and its end sends B.
      yield* session.prompt("p2", channelPrompt(channel.pushes[0]!), "peer");
      yield* drain();
      expect(yield* message("Check the build.")).toBe("delivered");
      expect(channel.pushes).toHaveLength(1);
      yield* session.stop("p2", "The build is green.");
      yield* drain();
      yield* waitOutsideDaemon(
        "the channel server pushes B to Claude Code",
        () => channel.pushes.length === 2,
      );
      expect(channel.pushes[1]!.content).toContain("Then the docs.");
      expect(channel.pushes[1]!.content).not.toContain("Check the build.");
    }).pipe(Effect.scoped),
  );
});

describe("Detach for Claude", () => {
  /** An attached Thread whose TUI is running a turn the user typed. */
  const attachedMidTurn = Effect.gen(function* () {
    const fixture = yield* setupClaude();
    const { thread } = yield* fixture.idleThread;
    const attached = yield* fixture.attachRunning(thread.id);
    yield* attached.session.prompt("p2", "Refactor the parser.");
    yield* fixture.world.drain();
    expect((yield* fixture.world.regent.show(thread.id)).turnState).toBe("working");
    return { ...fixture, ...attached, thread };
  });

  it.effect("resumes headless with a continuation when the TUI closed mid-turn", () =>
    Effect.gen(function* () {
      const {
        fake,
        thread,
        session,
        wrapper,
        world: { regent, drain },
      } = yield* attachedMidTurn;
      // The Rex tab closes: SessionEnd carries the running prompt, and no marker was written.
      yield* session.end("other", "p2");
      expect(yield* wrapper.exited(129)).toMatchObject({ result: { outcome: "continued" } });

      yield* drain();
      expect(fake.processes).toHaveLength(2);
      expect(fake.latest.prompts).toHaveLength(1);
      expect(fake.latest.prompts[0]).toMatch(/The TUI the human had open on this session closed/);
      expect(fake.latest.prompts[0]).toMatch(/Continue where you left off/);
      const detail = yield* regent.show(thread.id);
      expect(detail.mode).toBe("headless");
      expect(detail.recentTurns[0]).toMatchObject({ origin: "human", status: "interrupted" });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "leaves the Thread idle, its inbox held, when the user pressed Esc before closing",
    () =>
      Effect.gen(function* () {
        const {
          fake,
          thread,
          session,
          wrapper,
          world: { regent, drain },
        } = yield* attachedMidTurn;
        yield* session.escape("p2");
        yield* session.end("other", "p2");
        expect(yield* wrapper.exited(0)).toMatchObject({ result: { outcome: "held" } });

        const detail = yield* regent.show(thread.id);
        expect(detail.mode).toBe("headless");
        expect(detail.recentTurns[0]).toMatchObject({ origin: "human", status: "interrupted" });
        // The user stopped it, so a Message waits until they next speak to the Thread (amendment 11).
        yield* drain({ advance: true });
        expect(fake.processes).toHaveLength(1);
      }).pipe(Effect.scoped),
  );

  it.effect("keeps the inbox held when the user stops a turn again before closing", () =>
    Effect.gen(function* () {
      const {
        thread,
        session,
        wrapper,
        attachRunning,
        world: { regent, drain },
      } = yield* attachedMidTurn;
      yield* session.escape("p2");
      yield* session.end("other", "p2");
      expect(yield* wrapper.exited(0)).toMatchObject({ result: { outcome: "held" } });

      // Attached again, the user types, stops that turn too, and closes the TUI.
      const again = yield* attachRunning(thread.id);
      yield* again.session.prompt("p3", "Try another way.");
      yield* drain();
      expect((yield* regent.show(thread.id)).turnState).toBe("working");
      yield* again.session.escape("p3");
      yield* again.session.end("other", "p3");
      expect(yield* again.wrapper.exited(0)).toMatchObject({ result: { outcome: "held" } });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "releases the held inbox when the user's queued turn fails, with no UserPromptSubmit (#58)",
    () =>
      Effect.gen(function* () {
        const {
          pushed,
          fake,
          thread,
          session,
          wrapper,
          attachRunning,
          world: { regent, verbs, drain },
        } = yield* attachedMidTurn;
        // A peer Thread, running headless, whose channel server sends as it.
        const peer = (yield* verbs.human.create({ where: { project: "alpha" }, name: "peer" }))
          .thread;
        yield* verbs.human.send({ to: { ref: peer.id }, body: "Stand by." });
        yield* drain();
        expect(fake.latest.spec.threadId).toBe(peer.id);
        const peerProcess = fake.latest;
        const peerChannel = yield* startChannel({
          ...peerProcess.spec.env,
          CLAUDE_CODE_SESSION_ID: peerProcess.sessionRef,
        });
        yield* session.escape("p2");
        yield* session.end("other", "p2");
        expect(yield* wrapper.exited(0)).toMatchObject({ result: { outcome: "held" } });
        // Not the user's Message, so it waits behind their stop.
        const sent = yield* Effect.promise(() =>
          peerChannel.client.callTool({
            name: "regent_send",
            arguments: { to: thread.id, body: "Waiting note." },
          }),
        );
        expect(sent.isError).toBeUndefined();

        const again = yield* attachRunning(thread.id);
        // The daemon sent the channel server nothing: the note is held.
        expect((yield* regent.messages(thread.id)).at(-1)).toEqual([
          "Waiting note.",
          "queued",
          "pending",
        ]);
        expect(again.channel.pushes).toHaveLength(0);
        // The user typed while Stop hooks ran: only the turn's end fires, and the row says human.
        yield* again.session.queued("p3", "Try another way.");
        yield* again.session.fire("StopFailure", { prompt_id: "p3", error: "server_error" });
        yield* pushed(again.channel);
        expect(again.channel.pushes[0]!.content).toContain("Waiting note.");
        const detail = yield* regent.show(thread.id);
        expect(detail.recentTurns[0]).toMatchObject({ origin: "human", status: "failed" });
      }).pipe(Effect.scoped),
  );

  it.effect("keeps the class of a StopFailure's error, with no reset time (#420)", () =>
    Effect.gen(function* () {
      const {
        thread,
        session,
        world: { regent, drain },
      } = yield* attachedMidTurn;
      yield* session.fire("StopFailure", { prompt_id: "p2", error: "rate_limit" });
      yield* session.prompt("p3", "Try again.");
      yield* session.fire("StopFailure", { prompt_id: "p3", error: "billing_error" });
      yield* drain();
      const turns = (yield* regent.show(thread.id)).recentTurns;
      expect(turns.slice(0, 2)).toMatchObject([
        { status: "failed", failure: { class: "billing", resetsAt: null, label: "billing_error" } },
        {
          status: "failed",
          failure: { class: "usage-limit", resetsAt: null, label: "rate_limit" },
        },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "pauses the account for the fallback period at a StopFailure's usage limit, and types nothing into the TUI at the lift (#425)",
    () =>
      Effect.gen(function* () {
        const {
          fake,
          thread,
          session,
          channel,
          world: { regent, drain },
        } = yield* attachedMidTurn;
        const now = yield* Clock.currentTimeMillis;
        yield* session.fire("StopFailure", { prompt_id: "p2", error: "rate_limit" });
        yield* drain();
        const paused = (yield* regent.show(thread.id)).paused;
        expect(paused).toMatchObject({
          basis: "fallback",
          until: DateTime.formatIso(DateTime.makeUnsafe(now + 30 * 60_000)),
        });

        yield* drain({ advance: true });

        expect((yield* regent.show(thread.id)).paused).toBeUndefined();
        expect(channel.pushes).toHaveLength(0);
        expect(fake.processes).toHaveLength(1);
      }).pipe(Effect.scoped),
  );

  // #494: the Interrupt hook already ended the turn, so the close finds none open and holds nothing.
  it.effect("leaves the Thread idle, holding nothing, when an interrupt ended the turn", () =>
    Effect.gen(function* () {
      const {
        fake,
        thread,
        session,
        wrapper,
        world: { regent, verbs, drain },
      } = yield* attachedMidTurn;
      yield* session.interrupt("p2");
      yield* session.end("other", "p2");
      expect(yield* wrapper.exited(0)).toMatchObject({ result: { outcome: "idle" } });
      const detail = yield* regent.show(thread.id);
      expect(detail).toMatchObject({ mode: "headless", turnState: "cut-off", heldCount: 0 });
      expect(detail.recentTurns[0]).toMatchObject({ origin: "human", status: "interrupted" });

      // A Message wakes the Thread headless at once.
      yield* verbs.human.send({ to: { ref: thread.id }, body: "Next." });
      yield* drain();
      expect(fake.processes).toHaveLength(2);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves the Thread idle when the TUI closed between turns", () =>
    Effect.gen(function* () {
      const {
        fake,
        thread,
        session,
        wrapper,
        world: { regent, drain },
      } = yield* attachedMidTurn;
      yield* session.stop("p2", "Refactored.");
      yield* session.end("prompt_input_exit");
      expect(yield* wrapper.exited(0)).toMatchObject({ result: { outcome: "idle" } });
      expect((yield* regent.show(thread.id)).turnState).toBe("idle");
      yield* drain({ advance: true });
      expect(fake.processes).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "known limitation: Esc while Claude was thinking leaves no marker, so a close then continues the turn",
    () =>
      Effect.gen(function* () {
        // Claude writes nothing for an Esc before any output (turn spike 3b), so regent cannot
        // tell it from a TUI closed mid-turn, and treats it as died mid-turn (#1).
        const {
          fake,
          session,
          wrapper,
          world: { drain },
        } = yield* attachedMidTurn;
        yield* session.end("other", "p2");
        expect(yield* wrapper.exited(0)).toMatchObject({ result: { outcome: "continued" } });
        yield* drain();
        expect(fake.processes).toHaveLength(2);
        expect(fake.latest.prompts).toHaveLength(1);
        expect(fake.latest.prompts[0]).toMatch(/Continue where you left off/);
      }).pipe(Effect.scoped),
  );
});

describe("Detach of an attached Claude Thread settles what its channel pushed (#414)", () => {
  /**
   * An attached Claude Thread whose channel pushed Claude Code `body`. The daemon reads the
   * session's transcript for the verdict, with the real reader.
   */
  const pushedTo = (body: string) =>
    Effect.gen(function* () {
      const setup = yield* setupClaude({ readsTranscripts: true, settle: () => undefined });
      const { thread } = yield* setup.idleThread;
      const tui = yield* setup.attachRunning(thread.id);
      yield* setup.world.verbs.human.send({ to: { ref: thread.id }, body });
      yield* setup.pushed(tui.channel);
      return { ...setup, thread, ...tui };
    });

  it.effect("delivers once, headless, a Message no transcript row shows", () =>
    Effect.gen(function* () {
      const {
        fake,
        thread,
        wrapper,
        session,
        world: { regent, drain },
      } = yield* pushedTo("Pushed, never shown.");
      // The user typed while it waited; their rows say nothing of it.
      yield* session.queued("p2", "Something of my own.");

      yield* wrapper.exited(0);
      yield* drain();
      expect(fake.processes).toHaveLength(2);
      expect(
        fake.latest.prompts.filter((prompt) => prompt.includes("Pushed, never shown.")),
      ).toHaveLength(1);
      expect((yield* regent.show(thread.id)).mode).toBe("headless");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "does not deliver again a Message a transcript row shows, though its hook was lost",
    () =>
      Effect.gen(function* () {
        const {
          fake,
          thread,
          wrapper,
          channel,
          session,
          world: { regent, drain },
        } = yield* pushedTo("Shown in the TUI.");
        // Claude Code wrote the channel prompt's row, but the TUI closed before its hook reported.
        const push = channel.pushes[0]!;
        yield* session.queued(
          "p2",
          `<channel source="plugin:regent:regent" delivery_id="${push.meta["delivery_id"]}">\n${push.content}\n</channel>`,
          "peer",
        );

        yield* wrapper.exited(0);
        yield* drain();
        expect(fake.prompts.filter((prompt) => prompt.includes("Shown in the TUI."))).toEqual([]);
        expect(fake.latest.prompts).toHaveLength(1);
        expect(fake.latest.prompts[0]).toMatch(/TUI the human had open on this session closed/);
        expect(yield* regent.messages(thread.id)).toContainEqual([
          "Shown in the TUI.",
          expect.any(String),
          "delivered",
        ]);
      }).pipe(Effect.scoped),
  );
});

describe("an attached Claude Thread's role block, once per session (#847)", () => {
  const blocksIn = roleBlocksIn;

  /**
   * A lead born attached, its TUI and channel live, before any turn. Its hooks are the plugin's
   * real script, whose output the test reads.
   */
  const bornAttachedWith = (options: Parameters<typeof setupClaude>[0] = {}) =>
    Effect.gen(function* () {
      const fixture = yield* setupClaude({ roles: { lead: LEAD_ROLE }, ...options });
      const { verbs } = fixture.world;
      const { thread } = yield* verbs.human.create({ where: { project: "alpha" }, role: "lead" });
      const { channel, env, session, wrapper } = yield* fixture.attachRunning(thread.id);
      const hooksIn = (sessionRef: string) => {
        const hooks = hooksOf({ sessionRef, spec: { env } });
        /** The `additionalContext` the `UserPromptSubmit` hook printed, or "". */
        const prompt = (promptId: string, text: string) =>
          hooks
            .prompt(promptId, text)
            .pipe(
              Effect.map((stdout) =>
                stdout === ""
                  ? ""
                  : (JSON.parse(stdout) as { hookSpecificOutput: { additionalContext: string } })
                      .hookSpecificOutput.additionalContext,
              ),
            );
        return { ...hooks, prompt };
      };
      const send = (body: string) =>
        Effect.gen(function* () {
          yield* verbs.human.send({ to: { ref: thread.id }, body });
          yield* fixture.pushed(channel);
          return channel.pushes[0]!;
        });
      /** `/clear`: what the new session's `SessionStart` hook printed, and its hooks. */
      const clear = (hooks: ReturnType<typeof hooksIn>) =>
        Effect.gen(function* () {
          yield* hooks.fire("SessionEnd", { reason: "clear" });
          const printed = yield* hooks.sessionStart("clear", "cleared-session");
          return { printed, hooks: hooksIn("cleared-session") };
        });
      return {
        ...fixture,
        thread,
        session,
        wrapper,
        hooks: hooksIn(session.sessionId),
        send,
        clear,
      };
    });
  const bornAttached = bornAttachedWith();

  it.effect("a Message pushed first leaves them to the turn it starts", () =>
    Effect.gen(function* () {
      const { hooks, send } = yield* bornAttached;
      const push = yield* send("Take ticket 7.");
      expect(push.content).not.toContain("<regent-role");
      expect(yield* hooks.prompt("p1", channelPrompt(push))).toContain(LEAD_BLOCK);
      yield* hooks.stop("p1", "Taken.");
      expect(yield* hooks.prompt("p2", "Status?")).toBe("");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "a turn typed while a pushed Message is unread takes them, and the Message does not",
    () =>
      Effect.gen(function* () {
        const { hooks, send } = yield* bornAttached;
        const push = yield* send("Take ticket 7.");
        const typed = yield* hooks.prompt("p1", "What is your role?");
        expect(typed).toContain(LEAD_BLOCK);
        yield* hooks.stop("p1", "The lead.");
        const delivered = yield* hooks.prompt("p2", channelPrompt(push));
        expect(blocksIn([push.content, typed, delivered])).toBe(1);
      }).pipe(Effect.scoped),
  );

  it.effect("a typed first turn takes them, and the next Message does not repeat them", () =>
    Effect.gen(function* () {
      const { hooks, send } = yield* bornAttached;
      expect(yield* hooks.prompt("p1", "What is your role?")).toContain(LEAD_BLOCK);
      yield* hooks.stop("p1", "The lead.");
      const push = yield* send("Take ticket 7.");
      expect(push.content).not.toContain("<regent-role");
      expect(yield* hooks.prompt("p2", channelPrompt(push))).toBe("");
    }).pipe(Effect.scoped),
  );

  it.effect("/clear before the first turn leaves them to that turn", () =>
    Effect.gen(function* () {
      const { hooks, clear } = yield* bornAttached;
      const cleared = yield* clear(hooks);
      const typed = yield* cleared.hooks.prompt("p1", "What is your role?");
      expect(typed).toContain(LEAD_BLOCK);
      expect(blocksIn([cleared.printed, typed])).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.effect("/clear after the first turn puts them back once", () =>
    Effect.gen(function* () {
      const { hooks, clear } = yield* bornAttached;
      expect(yield* hooks.prompt("p1", "What is your role?")).toContain(LEAD_BLOCK);
      yield* hooks.stop("p1", "The lead.");
      const cleared = yield* clear(hooks);
      expect(cleared.printed).toContain(LEAD_BLOCK);
      expect(yield* cleared.hooks.prompt("p2", "And now?")).toBe("");
    }).pipe(Effect.scoped),
  );

  it.effect("a pushed Message whose turn's hook was lost leaves them due for the next prompt", () =>
    Effect.gen(function* () {
      const {
        fake,
        session,
        send,
        wrapper,
        world: { drain },
      } = yield* bornAttachedWith({ readsTranscripts: true, settle: () => undefined });
      const push = yield* send("Take ticket 7.");
      // Claude Code wrote the channel prompt's row, but its hook never reported.
      yield* session.queued("p1", channelPrompt(push), "peer");
      yield* wrapper.exited(0);
      yield* drain();
      expect(fake.latest.prompts).toHaveLength(1);
      expect(fake.latest.prompts[0]).toContain(LEAD_BLOCK);
    }).pipe(Effect.scoped),
  );
});
