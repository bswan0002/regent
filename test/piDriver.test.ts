/**
 * What only the pi driver does, against a scripted pi connection (`scriptedPi.ts`). The lifecycle
 * every driver shares is in the driver contract table (`driverContract.test.ts`). The transport
 * tests at the end spawn `fixtures/fake-pi.ts`, for JSONL framing, stop, and exit. The
 * watchdog is `watchedProcess.test.ts`'s.
 */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Sessions are real files, and the fake pi writes a log.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import type { DriverEvent, StartSpec } from "../src/headless/Driver.ts";
import { PI_HARNESS } from "../src/pi/harness.ts";
import { PI_ADAPTER_EXTENSION } from "../src/pi/launch.ts";
import { makePiDriver } from "../src/pi/PiDriver.ts";
import { delivering, watchEvents } from "./driverContract.ts";
import { tempStateDir } from "./harness.ts";
import { type PiState, replyEnded, retried, scriptPiWith, settled } from "./scriptedPi.ts";

const start = (spec: Partial<StartSpec> = {}, initial: Partial<PiState> = {}) =>
  Effect.gen(function* () {
    const scripted = yield* scriptPiWith(initial);
    const process = yield* scripted.start(spec);
    const events = yield* watchEvents(process);
    return { scripted, pi: scripted.pi, process, events };
  });

const turnEvents = (events: ReadonlyArray<DriverEvent>) =>
  events.filter((event) => event.type === "turn-started" || event.type === "turn-ended");

describe("the pi driver", () => {
  it.effect("launches pi in RPC mode: regent's flags, then the role's args, then its adapter", () =>
    Effect.gen(function* () {
      const { scripted, pi } = yield* start({
        model: "openai-codex/gpt-6.2-sol",
        launchArgs: ["--thinking", "high"],
      });
      expect(pi.launch).toMatchObject({
        command: "pi",
        args: [
          "--mode",
          "rpc",
          "--model",
          "openai-codex/gpt-6.2-sol",
          "--thinking",
          "high",
          // Every session loads regent's pi adapter from the repo.
          "-e",
          PI_ADAPTER_EXTENSION,
        ],
        cwd: scripted.dir,
        env: { REGENT_THREAD: "thread-1" },
      });

      yield* scripted.seedSession(scripted.sessionRef);
      yield* scripted.start({ sessionRef: scripted.sessionRef, model: undefined });
      expect(scripted.pi.launch.args).toEqual([
        "--mode",
        "rpc",
        "--session",
        scripted.sessionRef,
        "-e",
        PI_ADAPTER_EXTENSION,
      ]);

      // Attached, pi takes the same flags in the same order.
      const attach = PI_HARNESS.attach!.command({
        cwd: "/w",
        model: "m",
        permissionMode: "auto",
        sessionRef: "/s.jsonl",
        launchArgs: ["--thinking", "high"],
      });
      expect(attach.args).toEqual([
        "--session",
        "/s.jsonl",
        "--model",
        "m",
        "--thinking",
        "high",
        "-e",
        PI_ADAPTER_EXTENSION,
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("passes the Thread's effort as --thinking, headless and attached (#808)", () =>
    Effect.gen(function* () {
      const { pi } = yield* start({ model: "anthropic/claude-opus-5-5:low", effort: "xhigh" });
      expect(pi.launch.args).toEqual([
        "--mode",
        "rpc",
        "--model",
        // pi's `--thinking` beats the model's own `:level`, which regent leaves alone.
        "anthropic/claude-opus-5-5:low",
        "--thinking",
        "xhigh",
        "-e",
        PI_ADAPTER_EXTENSION,
      ]);
      const attach = PI_HARNESS.attach!.command({
        cwd: "/w",
        model: "m",
        effort: "minimal",
        permissionMode: "auto",
        sessionRef: "/s.jsonl",
        launchArgs: [],
      });
      expect(attach.args).toEqual([
        "--session",
        "/s.jsonl",
        "--model",
        "m",
        "--thinking",
        "minimal",
        "-e",
        PI_ADAPTER_EXTENSION,
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("sets a new effort live with set_thinking_level, and restarts for a new model", () =>
    Effect.gen(function* () {
      const { process, pi } = yield* start({ effort: "low" });
      yield* process.applySettings!({ effort: "high" });
      expect(pi.commands.filter((command) => command["type"] === "set_thinking_level")).toEqual([
        { type: "set_thinking_level", level: "high" },
      ]);
      const model = yield* Effect.flip(process.applySettings!({ model: "openai/gpt-6" }));
      expect(model.detail).toBe("model takes a new launch");
    }).pipe(Effect.scoped),
  );

  // A resume without `--thinking` keeps the session's level, so a clear sets pi's default live.
  it.effect("clears an effort to the level pi gives a new session on the running model", () =>
    Effect.gen(function* () {
      const scripted = yield* scriptPiWith({});
      const agentDir = NodePath.join(scripted.dir, "agent");
      const projectDir = NodePath.join(scripted.dir, ".pi");
      const write = (dir: string, settings: object) =>
        Effect.sync(() => {
          NodeFS.mkdirSync(dir, { recursive: true });
          NodeFS.writeFileSync(NodePath.join(dir, "settings.json"), JSON.stringify(settings));
        });
      const process = yield* scripted.start({
        effort: "xhigh",
        env: { REGENT_THREAD: "thread-1", PI_CODING_AGENT_DIR: agentDir },
      });
      const clearTo = Effect.gen(function* () {
        yield* process.applySettings!({ effort: null });
        return scripted.pi.commands
          .filter((command) => command["type"] === "set_thinking_level")
          .at(-1)?.["level"];
      });

      expect(yield* clearTo).toBe("medium");
      yield* write(agentDir, {
        defaultThinkingLevel: "low",
        modelThinkingLevels: { "fake/model-1": "high" },
      });
      expect(yield* clearTo).toBe("high");
      yield* write(projectDir, { modelThinkingLevels: { "fake/model-1": "minimal" } });
      expect(yield* clearTo).toBe("minimal");
      yield* write(projectDir, {});
      yield* write(agentDir, { defaultThinkingLevel: "low" });
      expect(yield* clearTo).toBe("low");
    }).pipe(Effect.scoped),
  );

  it.effect("sends a prompt to follow the running run, and a steer into it", () =>
    Effect.gen(function* () {
      const { scripted, process, pi } = yield* start();
      yield* process.prompt(delivering("Work."));
      yield* scripted.harness.beginTurn;
      yield* process.steer(delivering("Change course."));
      expect(pi.commands.filter((command) => command["type"] === "prompt")).toEqual([
        { type: "prompt", message: "Work.", streamingBehavior: "followUp" },
        { type: "prompt", message: "Change course.", streamingBehavior: "steer" },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("reports pi's tool calls and text as activity, and its last text as the result", () =>
    Effect.gen(function* () {
      const { scripted, process, pi, events } = yield* start();
      const hello = delivering("hello");
      yield* process.prompt(hello);
      yield* scripted.harness.beginTurn;
      pi.state.isStreaming = false;
      yield* pi.write(
        {
          type: "tool_execution_start",
          toolCallId: "c1",
          toolName: "bash",
          args: { command: "echo hi" },
        },
        { type: "tool_execution_end", toolCallId: "c1", toolName: "bash", isError: false },
        { type: "message_end", message: { role: "assistant", content: "thinking aloud" } },
        ...settled("echo: hello"),
      );
      yield* events.next("turn-ended");
      yield* process.stop;
      expect((yield* events.all).filter((event) => event.type !== "model-reported")).toEqual([
        { type: "turn-started" },
        { type: "input-evidence", deliveryId: hello.deliveryId, inputId: "pi:0" },
        {
          type: "activity",
          activity: {
            kind: "tool-started",
            toolId: "c1",
            tool: "bash",
            summary: '{"command":"echo hi"}',
          },
        },
        {
          type: "activity",
          activity: { kind: "tool-ended", toolId: "c1", tool: "bash", isError: false },
        },
        { type: "activity", activity: { kind: "text", text: "thinking aloud" } },
        { type: "activity", activity: { kind: "text", text: "echo: hello" } },
        { type: "turn-ended", outcome: "completed", finalText: "echo: hello" },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("streams only text and pairs all blocks of a message with one full snapshot", () =>
    Effect.gen(function* () {
      const { scripted, process, pi, events } = yield* start();
      const update = (type: string, delta: string, contentIndex = 0) => ({
        type: "message_update",
        assistantMessageEvent: { type, contentIndex, delta },
      });
      yield* pi.write(update("text_delta", "idle"));
      yield* process.prompt(delivering("Check."));
      yield* scripted.harness.beginTurn;
      yield* pi.write(
        { type: "message_start", message: { role: "assistant", content: [] } },
        { ...update("text_delta", "private"), message: { role: "user" } },
        update("thinking_delta", "private"),
        update("toolcall_delta", "private"),
        update("text_delta", "Hello", 1),
      );
      expect(yield* events.next("text-delta")).toEqual({
        type: "text-delta",
        textId: "pi:1",
        text: "Hello",
      });
      pi.state.isStreaming = false;
      yield* pi.write(
        update("text_delta", " ", 1),
        update("text_delta", "東京", 2),
        {
          type: "message_end",
          message: {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "private" },
              { type: "text", text: "Hello " },
              { type: "text", text: "東京!" },
            ],
          },
        },
        update("text_delta", "Next"),
        ...settled("Next."),
      );
      expect(yield* events.next("turn-ended")).toMatchObject({ finalText: "Next." });
      yield* process.stop;
      expect(
        (yield* events.all).filter((e) => e.type === "text-delta" || e.type === "activity"),
      ).toEqual([
        { type: "text-delta", textId: "pi:1", text: "Hello" },
        { type: "text-delta", textId: "pi:1", text: " " },
        { type: "text-delta", textId: "pi:1", text: "東京" },
        { type: "activity", activity: { kind: "text", textId: "pi:1", text: "Hello 東京!" } },
        { type: "text-delta", textId: "pi:2", text: "Next" },
        { type: "activity", activity: { kind: "text", textId: "pi:2", text: "Next." } },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the turn open across a settle that leaves work pending", () =>
    Effect.gen(function* () {
      const { scripted, process, pi, events } = yield* start();
      yield* process.prompt(delivering("follow-up"));
      yield* scripted.harness.beginTurn;
      // agent_settled means "won't continue on its own", not idle: pi still holds a message.
      pi.state.isStreaming = false;
      pi.state.pendingMessageCount = 1;
      yield* pi.write(...settled("first"));
      yield* pi.next("get_state");
      pi.state.pendingMessageCount = 0;
      yield* pi.write({ type: "agent_start" }, ...settled("second"));
      expect(yield* events.next("turn-ended")).toMatchObject({ finalText: "second" });
      yield* process.stop;
      expect(turnEvents(yield* events.all)).toEqual([
        { type: "turn-started" },
        { type: "turn-ended", outcome: "completed", finalText: "second" },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { stopReason: "aborted", outcome: "interrupted" },
    { stopReason: "error", outcome: "failed" },
  ])("reads the turn's outcome from the assistant's stop reason $stopReason", (row) =>
    Effect.gen(function* () {
      const { scripted, process, pi, events } = yield* start();
      yield* process.prompt(delivering("Work."));
      yield* scripted.harness.beginTurn;
      pi.state.isStreaming = false;
      // pi sometimes omits agent_settled's `aborted`.
      yield* pi.write(...settled("", { stopReason: row.stopReason }));
      expect(yield* events.next("turn-ended")).toMatchObject({ outcome: row.outcome });
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    {
      errorMessage: "You have hit your ChatGPT usage limit (plus plan). Try again in ~118 min.",
      class: "usage-limit",
    },
    {
      errorMessage: "429 You exceeded your current quota (insufficient_quota)",
      class: "billing",
    },
    { errorMessage: "400 model not supported", class: "unknown" },
  ])("ends a turn pi will not retry failed, its message classed $class", (row) =>
    Effect.gen(function* () {
      const { scripted, process, pi, events } = yield* start();
      yield* process.prompt(delivering("Work."));
      yield* scripted.harness.beginTurn;
      pi.state.isStreaming = false;
      yield* pi.write(
        ...settled("", { stopReason: "error", errorMessage: row.errorMessage, willRetry: false }),
      );
      expect(yield* events.next("turn-ended")).toEqual({
        type: "turn-ended",
        outcome: "failed",
        finalText: undefined,
        // pi gives no reset time: the label is its message.
        failure: { class: row.class, label: row.errorMessage },
      });
    }).pipe(Effect.scoped),
  );

  it.effect("ends a turn failed with pi's final error after its retries run out", () =>
    Effect.gen(function* () {
      const { scripted, process, pi, events } = yield* start();
      yield* process.prompt(delivering("Work."));
      yield* scripted.harness.beginTurn;
      pi.state.isStreaming = false;
      const final = settled("", {
        stopReason: "error",
        errorMessage: "Monthly usage limit reached",
        willRetry: false,
      });
      // pi reports the retries over once the run's last reply failed, just before it settles.
      yield* pi.write(
        ...retried("503 overloaded"),
        { type: "agent_start" },
        ...final.slice(0, -1),
        {
          type: "auto_retry_end",
          success: false,
          attempt: 1,
          finalError: "Monthly usage limit reached",
        },
        ...final.slice(-1),
      );
      expect(yield* events.next("turn-ended")).toMatchObject({
        outcome: "failed",
        failure: { class: "usage-limit" },
      });
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    {
      why: "an error pi retries",
      records: retried('429 {"error":{"type":"rate_limit"}}'),
      probed: false,
    },
    {
      why: "a full context pi compacts and retries",
      // The driver probes pi after any compaction, and finds it still streaming.
      probed: true,
      records: [
        ...retried("prompt is too long", { willRetry: false }).slice(0, -1),
        { type: "compaction_start", reason: "overflow" },
        { type: "compaction_end", reason: "overflow", aborted: false, willRetry: true },
      ],
    },
    {
      // pi goes on to a follow-up it holds after a reply it will not retry, within the run.
      why: "a usage limit, when a follow-up in the same run",
      records: replyEnded("", {
        stopReason: "error",
        errorMessage: "Monthly usage limit reached",
        willRetry: false,
      }),
      probed: false,
    },
  ])("leaves a turn completed after $why, then succeeds", (row) =>
    Effect.gen(function* () {
      const { scripted, process, pi, events } = yield* start();
      yield* process.prompt(delivering("Work."));
      yield* scripted.harness.beginTurn;
      // pi is busy until the run settles: a probe on the way would find it streaming.
      yield* pi.write(...row.records, { type: "agent_start" });
      if (row.probed) yield* pi.next("get_state");
      pi.state.isStreaming = false;
      yield* pi.write(...settled("Done."));
      yield* process.stop;
      expect(turnEvents(yield* events.all)).toEqual([
        { type: "turn-started" },
        { type: "turn-ended", outcome: "completed", finalText: "Done." },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "interrupts with clear_queue before abort, drops the unread steer, and ends the turn interrupted",
    () =>
      Effect.gen(function* () {
        const { scripted, process, pi, events } = yield* start();
        yield* process.prompt(delivering("hang"));
        yield* scripted.harness.beginTurn;
        yield* events.next("turn-started");
        const steered = yield* process.steer(delivering("Never read."));
        // The abort's own tool_execution_end, and an agent_settled with no `aborted`: the
        // abort regent sent decides the outcome.
        pi.state.abortedRun = [
          { type: "tool_execution_end", toolCallId: "c1", toolName: "bash", isError: true },
          ...settled(""),
        ];
        yield* process.interrupt;
        expect(
          pi.commands
            .map((command) => command["type"])
            .filter((type) => type === "clear_queue" || type === "abort"),
        ).toEqual(["clear_queue", "abort"]);
        expect(yield* events.next("input-dropped")).toEqual({
          type: "input-dropped",
          ref: steered.ref,
        });
        expect(yield* events.next("turn-ended")).toEqual({
          type: "turn-ended",
          outcome: "interrupted",
          finalText: undefined,
        });

        // The process is kept, and its next turn is not taken for an aborted one.
        yield* process.prompt(delivering("after"));
        yield* scripted.harness.beginTurn;
        yield* scripted.harness.endTurn("Done.");
        expect(yield* events.next("turn-ended")).toMatchObject({ outcome: "completed" });
      }).pipe(Effect.scoped),
  );

  it.effect("answers an extension dialog as cancelled so headless pi never hangs", () =>
    Effect.gen(function* () {
      const { pi, events } = yield* start();
      yield* pi.write({
        type: "extension_ui_request",
        id: "d1",
        method: "confirm",
        title: "Sure?",
      });
      expect(yield* pi.next("extension_ui_response")).toEqual({
        type: "extension_ui_response",
        id: "d1",
        cancelled: true,
      });
      expect(yield* events.next("dialog-cancelled")).toEqual({
        type: "dialog-cancelled",
        method: "confirm",
        title: "Sure?",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("follows a session switch pi reports at settle", () =>
    Effect.gen(function* () {
      const { scripted, process, pi, events } = yield* start();
      expect(process.sessionRef).toBe(pi.state.sessionFile);
      yield* process.prompt(delivering("/new"));
      yield* scripted.harness.beginTurn;
      pi.state.sessionFile = NodePath.join(scripted.dir, "sessions", "switched.jsonl");
      yield* scripted.harness.endTurn("Switched.");
      expect(yield* events.next("session-changed")).toEqual({
        type: "session-changed",
        sessionRef: pi.state.sessionFile,
      });
      expect(process.sessionRef).toBe(pi.state.sessionFile);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses to run pi with no session file, and stops it", () =>
    Effect.gen(function* () {
      const scripted = yield* scriptPiWith({ sessionFile: undefined });
      expect(yield* Effect.flip(scripted.start())).toMatchObject({
        _tag: "DriverError",
        detail: expect.stringContaining("--no-session"),
      });
      expect(scripted.pi.stopped).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a session with turns whose file is empty, naming when it changed (#14)", () =>
    Effect.gen(function* () {
      const scripted = yield* scriptPiWith();
      NodeFS.writeFileSync(scripted.sessionRef, "");
      expect(
        yield* Effect.flip(scripted.start({ sessionRef: scripted.sessionRef, mustResume: true })),
      ).toMatchObject({
        _tag: "SessionLost",
        sessionRef: scripted.sessionRef,
        detail: "its session file is empty",
        modifiedAt: expect.any(Number),
      });
    }).pipe(Effect.scoped),
  );
});

const FAKE_PI = NodePath.join(import.meta.dirname, "fixtures", "fake-pi.ts");

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** A line of fake-pi's log: its launch, or a command it was sent. */
interface FakePiLogEntry {
  readonly argv?: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly command?: { readonly type: string } & Record<string, unknown>;
}

/** The real transport: fake-pi spawned under the watchdog, with its log of what it was sent. */
const spawnFakePi = Effect.gen(function* () {
  const dir = yield* tempStateDir;
  const logFile = NodePath.join(dir, "pi.log");
  const piProcess = yield* makePiDriver({ command: FAKE_PI }).start({
    threadId: "thread-1",
    cwd: dir,
    model: "openai-codex/gpt-6.2-sol",
    permissionMode: "auto",
    sessionRef: undefined,
    mustResume: false,
    launchArgs: [],
    env: { ...(process.env as Record<string, string>), FAKE_PI_LOG: logFile },
  });
  const logged = () =>
    NodeFS.readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as FakePiLogEntry);
  return { process: piProcess, events: yield* watchEvents(piProcess), logged, dir };
});

describe("the pi RPC transport, against fake-pi", () => {
  it.live("frames a turn's JSONL both ways, and stops pi, resolving once it has exited", () =>
    Effect.gen(function* () {
      const { process: pi, events, logged, dir } = yield* spawnFakePi;
      expect(pi.sessionRef).toBe(`/fake-pi/sessions/${pi.pid}.jsonl`);
      expect(logged()[0]).toMatchObject({
        argv: ["--mode", "rpc", "--model", "openai-codex/gpt-6.2-sol", "-e", PI_ADAPTER_EXTENSION],
        cwd: NodeFS.realpathSync(dir),
      });
      expect(yield* events.next("model-reported")).toMatchObject({
        model: "openai-codex/gpt-6.2-sol",
      });

      expect(yield* pi.prompt(delivering("hello"))).toMatchObject({ disposition: "started" });
      expect(yield* events.next("turn-ended")).toEqual({
        type: "turn-ended",
        outcome: "completed",
        finalText: "echo: hello",
      });
      expect(logged().find((entry) => entry.command?.type === "prompt")?.command).toMatchObject({
        message: "hello",
        streamingBehavior: "followUp",
      });

      const exit = yield* pi.stop;
      expect(isAlive(pi.pid)).toBe(false);
      expect(exit.detail).toMatch(/exit/);
      // The event stream ends with the process.
      yield* events.all;
    }).pipe(Effect.scoped),
  );

  it.live("reports a process that exits by itself", () =>
    Effect.gen(function* () {
      const { process: pi } = yield* spawnFakePi;
      process.kill(pi.pid, "SIGKILL");
      expect((yield* pi.exited).detail).toBeTypeOf("string");
    }).pipe(Effect.scoped),
  );
});
