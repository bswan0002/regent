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
import { setupAttach } from "./attachFixture.ts";
import { claudeSession, startChannel } from "./claudeSession.ts";
import { tempStateDir } from "./harness.ts";
import { eventually, settle, waitFor } from "./probe.ts";

const setupClaude = (options: Parameters<typeof setupAttach>[0] = {}) =>
  Effect.gen(function* () {
    const fixture = yield* setupAttach({ harness: "claude", ...options });
    const { fake, regent, layout, wrapperFor } = fixture;
    const transcripts = yield* tempStateDir;

    /** The Headless process's Claude session, seen through its hooks. */
    const headlessSession = (process: (typeof fake.processes)[number]) =>
      claudeSession({ env: process.spec.env, sessionId: process.sessionRef, dir: transcripts });

    /** A Thread whose Headless process ran one turn and is idle. */
    const idleThread = Effect.gen(function* () {
      const thread = yield* regent.create();
      yield* regent.send(thread.id, "First task.");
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
      yield* eventually(regent.show(thread.id), (detail) => detail.turnState === "idle");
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
        yield* regent.attach(threadId);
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
      const { fake, regent, layout, idleThread, attachRunning } = yield* setupClaude();
      const { thread, process } = yield* idleThread;

      const { tui, channel, session } = yield* attachRunning(thread.id);
      expect(layout.opens[0]!.request.harness).toBe("claude");
      expect(tui).toMatchObject({
        command: "claude",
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

      expect(yield* regent.send(thread.id, "Hello, TUI.")).toMatchObject({ outcome: "woke" });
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
        const { fake, layout, regent, headlessSession, attachRunning } = yield* setupClaude();
        const thread = yield* regent.create();
        yield* regent.send(thread.id, "Long task.");
        yield* waitFor(() => fake.processes.length === 1 && fake.latest.prompts.length === 1);
        const process = fake.latest;
        yield* process.startTurn;
        yield* headlessSession(process).prompt("p1", "[regent: from ben]\nLong task.", undefined);
        yield* eventually(regent.show(thread.id), (detail) => detail.turnState === "working");

        const seen: Array<any> = [];
        yield* regent.peek(thread.id).pipe(
          Stream.runForEach((event) => Effect.sync(() => seen.push(event))),
          Effect.forkScoped,
        );
        yield* waitFor(() => seen.length > 0);
        const fiber = yield* attachRunning(thread.id).pipe(Effect.forkScoped);
        yield* waitFor(() => seen.some((event) => event.kind === "awaiting-tool-boundary"));
        expect(process.interrupts).toBe(0);
        expect(layout.opens).toHaveLength(0);

        // The SDK reports the tool's end; the interrupt fires, and the process is stopped. Its
        // hooks report nothing more: the turn is cut when the process is gone.
        yield* process.activity({ kind: "tool-ended", tool: "Bash", isError: false });
        yield* waitFor(() => process.interrupts === 1);
        const { channel, session } = yield* Fiber.join(fiber);

        yield* waitFor(() => channel.pushes.length === 1);
        const push = channel.pushes[0]!;
        expect(push.content).toMatch(/Ben attached to this session/);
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

  it.effect("queues steer and interrupt Messages, and says why", () =>
    Effect.gen(function* () {
      const { regent, idleThread, attachRunning } = yield* setupClaude();
      const { thread } = yield* idleThread;
      const { channel, session } = yield* attachRunning(thread.id);
      yield* session.prompt("p2", "Work on it.");
      yield* eventually(regent.show(thread.id), (detail) => detail.turnState === "working");

      for (const mode of ["steer", "interrupt"]) {
        expect(yield* regent.send(thread.id, `By ${mode}.`, mode)).toMatchObject({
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
      expect(fake.latest.prompts[0]).toMatch(/The TUI Ben had open on this session closed/);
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
