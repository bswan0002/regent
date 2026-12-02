/**
 * The Claude Driver against a fake Agent SDK `query()`. The fake starts a real child through
 * the Driver's own spawn hook (so the pid, the watchdog, and exit are real), records the
 * options and prompts it gets, and lets the test play the SDK's message stream.
 */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Fixtures write real transcript files and spawn real children.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type {
  Options,
  query as sdkQuery,
  SDKUserMessage,
  SpawnedProcess,
} from "@anthropic-ai/claude-agent-sdk";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import {
  ASK_DENIED,
  makeClaudeDriver,
  PLAN_DENIED,
  permissionResult,
  readResult,
} from "../src/claude/ClaudeDriver.ts";
import { CLAUDE_HARNESS } from "../src/claude/harness.ts";
import { ADAPTER_PLUGIN_DIR } from "../src/claude/launch.ts";
import { claudeTranscriptPath } from "../src/claude/transcript.ts";
import {
  CONTINUATION_TEXT,
  claudeTurnOrigin,
  unstartedTurnOrigin,
} from "../src/claude/turnOrigin.ts";
import type { DriverEvent } from "../src/headless/Driver.ts";
import { processStart } from "../src/headless/processIdentity.ts";
import { tempStateDir } from "./harness.ts";
import { waitFor } from "./probe.ts";

const TEST_PATH = process.env["PATH"] ?? "";
/** A scheduled wakeup far in the future. */
const FAR_FUTURE = 4_102_444_800_000;

interface FakeQuery {
  options: Options | undefined;
  readonly received: Array<SDKUserMessage>;
  push: (message: unknown) => void;
  interrupts: number;
  closed: boolean;
  /** What `setModel` and `setPermissionMode` were called with, in order. */
  readonly settings: Array<string>;
  /**
   * How `interrupt()` ends the turn: the iterator throws (`throws`), or Claude reports an
   * aborted result and keeps reading input (`result`), as the CLI did in the #8 spike.
   */
  interruptStyle: "throws" | "result" | "ignored";
}

/** A stand-in for the SDK's `query()`: one per Driver start. */
const makeFakeQuery = () => {
  const fake: FakeQuery = {
    options: undefined,
    received: [],
    push: () => {},
    interrupts: 0,
    closed: false,
    settings: [],
    interruptStyle: "throws",
  };
  const query = ((params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
    fake.options = params.options;
    // The fake CLI reads stdin until it closes, as a streaming CLI does.
    const child: SpawnedProcess = params.options.spawnClaudeCodeProcess!({
      command: "/bin/sh",
      args: ["-c", "cat >/dev/null"],
      cwd: params.options.cwd!,
      env: params.options.env!,
      signal: new AbortController().signal,
    });
    void (async () => {
      for await (const message of params.prompt) fake.received.push(message);
      child.stdin.end();
    })();
    const buffered: Array<IteratorResult<unknown>> = [];
    const waiting: Array<{
      resolve: (result: IteratorResult<unknown>) => void;
      reject: (error: Error) => void;
    }> = [];
    let failure: Error | undefined;
    const deliver = (result: IteratorResult<unknown>) => {
      const next = waiting.shift();
      if (next === undefined) buffered.push(result);
      else next.resolve(result);
    };
    fake.push = (message) => deliver({ done: false, value: message });
    child.once("exit", () => deliver({ done: true, value: undefined }));
    return {
      next: () => {
        if (failure !== undefined) return Promise.reject(failure);
        const ready = buffered.shift();
        if (ready !== undefined) return Promise.resolve(ready);
        return new Promise((resolve, reject) => waiting.push({ resolve, reject }));
      },
      return: () => Promise.resolve({ done: true, value: undefined }),
      [Symbol.asyncIterator]() {
        return this;
      },
      // The SDK's iterator throws once interrupt() has cut the turn.
      interrupt: () => {
        fake.interrupts++;
        if (fake.interruptStyle === "ignored") return Promise.resolve({ still_queued: [] });
        if (fake.interruptStyle === "result") {
          deliver({
            done: false,
            value: result({
              subtype: "error_during_execution",
              terminal_reason: "aborted_tools",
              errors: [],
            }),
          });
          return Promise.resolve({ still_queued: [] });
        }
        failure = new Error("Claude Code process aborted by user");
        for (const next of waiting.splice(0)) next.reject(failure);
        return Promise.resolve(undefined);
      },
      close: () => {
        fake.closed = true;
        child.kill("SIGKILL");
      },
      setModel: (model: string) => {
        fake.settings.push(`model ${model}`);
        return Promise.resolve();
      },
      setPermissionMode: (mode: string) => {
        fake.settings.push(`mode ${mode}`);
        return Promise.resolve(undefined);
      },
    };
  }) as unknown as typeof sdkQuery;
  return { fake, query };
};

const result = (fields: Record<string, unknown> = {}) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  result: "done",
  terminal_reason: "completed",
  ...fields,
});

const start = (
  options: {
    sessionRef?: string;
    configDir?: string;
    mustResume?: boolean;
    launchArgs?: ReadonlyArray<string>;
    hasParent?: boolean;
    /** The session's transcript, written before the start. */
    transcript?: string;
    /** More launch env, as a Role's `[launch] env` gives it. */
    env?: Readonly<Record<string, string>>;
    /** Undefined: Claude Code's own default (#245). */
    model?: string | undefined;
  } = {},
) =>
  Effect.gen(function* () {
    const dir = yield* tempStateDir;
    const cwd = NodeFS.realpathSync(dir);
    const { fake, query } = makeFakeQuery();
    const env = {
      PATH: TEST_PATH,
      REGENT_THREAD: "thread-1",
      CLAUDE_CONFIG_DIR: options.configDir ?? NodePath.join(cwd, "claude-config"),
      ...options.env,
    };
    if (options.transcript !== undefined && options.sessionRef !== undefined) {
      const path = claudeTranscriptPath(env, cwd, options.sessionRef);
      NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
      NodeFS.writeFileSync(path, options.transcript);
    }
    const driver = makeClaudeDriver({ query, claudePath: "/usr/local/bin/claude-fake" });
    const process_ = yield* driver.start({
      threadId: "thread-1",
      cwd,
      model: "model" in options ? options.model : "claude-opus-5-5",
      permissionMode: "manual",
      sessionRef: options.sessionRef,
      mustResume: options.mustResume ?? false,
      launchArgs: options.launchArgs ?? [],
      ...(options.hasParent === undefined ? {} : { hasParent: options.hasParent }),
      env,
    });
    const events: Array<DriverEvent> = [];
    yield* process_.events.pipe(
      Stream.runForEach((event) => Effect.sync(() => events.push(event))),
      Effect.forkScoped,
    );
    return { fake, process: process_, events, cwd, env };
  });

const turnEvents = (events: Array<DriverEvent>) =>
  events.filter((event) => event.type === "turn-started" || event.type === "turn-ended");

describe("the Claude Driver", () => {
  it.effect("launches with the fixed options, the Adapter plugin, and a fresh session id", () =>
    Effect.gen(function* () {
      const { fake, process, cwd, env } = yield* start();
      expect(fake.options).toMatchObject({
        systemPrompt: { type: "preset", preset: "claude_code" },
        settingSources: ["user", "project", "local"],
        permissionMode: "manual",
        cwd,
        pathToClaudeCodeExecutable: "/usr/local/bin/claude-fake",
        model: "claude-opus-5-5",
        env: { CLAUDE_CODE_ARTIFACT: "1", ...env },
        plugins: [{ type: "local", path: ADAPTER_PLUGIN_DIR }],
        sessionId: process.sessionRef,
      });
      expect(fake.options?.resume).toBeUndefined();
      expect(
        NodeFS.existsSync(NodePath.join(ADAPTER_PLUGIN_DIR, ".claude-plugin", "plugin.json")),
      ).toBe(true);
      expect(process.processStart).toBe(processStart(process.pid));
    }).pipe(Effect.scoped),
  );

  it.effect("turns on artifacts Headless, unless the launch env already decides", () =>
    Effect.gen(function* () {
      const on = yield* start();
      expect(on.fake.options?.env?.["CLAUDE_CODE_ARTIFACT"]).toBe("1");
      expect(on.fake.options?.env?.["CLAUDE_CODE_ENTRYPOINT"]).toBeUndefined();
      const off = yield* start({ env: { CLAUDE_CODE_ARTIFACT: "0" } });
      expect(off.fake.options?.env?.["CLAUDE_CODE_ARTIFACT"]).toBe("0");
    }).pipe(Effect.scoped),
  );

  it.effect("maps a Role's [launch] args onto the Agent SDK's options", () =>
    Effect.gen(function* () {
      const { fake } = yield* start({
        launchArgs: [
          "--add-dir",
          "/a",
          "--add-dir=/b",
          "--plugin-dir",
          "/plugins/p",
          "--append-system-prompt",
          "Be terse.",
          "--effort",
          "high",
          "--debug",
        ],
      });
      expect(fake.options).toMatchObject({
        systemPrompt: { type: "preset", preset: "claude_code", append: "Be terse." },
        additionalDirectories: ["/a", "/b"],
        plugins: [
          { type: "local", path: ADAPTER_PLUGIN_DIR },
          { type: "local", path: "/plugins/p" },
        ],
        extraArgs: { effort: "high", debug: null },
      });
    }).pipe(Effect.scoped),
  );

  it("adds a Role's [launch] args to the Attach command line", () => {
    const attach = CLAUDE_HARNESS.attach!.command({
      cwd: "/w",
      model: "opus",
      permissionMode: "auto",
      sessionRef: "s",
      launchArgs: ["--effort", "high"],
    });
    expect(attach.args.slice(-2)).toEqual(["--effort", "high"]);
  });

  it.effect("resumes a session that has a transcript, and starts one that has none by id", () =>
    Effect.gen(function* () {
      const configDir = NodePath.join(yield* tempStateDir, "config");
      const fresh = yield* start({ sessionRef: "11111111-1111-1111-1111-111111111111", configDir });
      expect(fresh.fake.options).toMatchObject({
        sessionId: "11111111-1111-1111-1111-111111111111",
      });

      const sessionId = "22222222-2222-2222-2222-222222222222";
      const dir = NodeFS.realpathSync(yield* tempStateDir);
      const transcript = claudeTranscriptPath({ CLAUDE_CONFIG_DIR: configDir }, dir, sessionId);
      NodeFS.mkdirSync(NodePath.dirname(transcript), { recursive: true });
      NodeFS.writeFileSync(transcript, '{"type":"summary"}\n{"type":"user","message":{}}\n');
      expect(transcript).toContain(dir.replace(/[^A-Za-z0-9]/g, "-"));
      const { query, fake } = makeFakeQuery();
      yield* makeClaudeDriver({ query, claudePath: "/bin/true" }).start({
        threadId: "t",
        cwd: dir,
        model: "m",
        permissionMode: "auto",
        sessionRef: sessionId,
        mustResume: true,
        launchArgs: [],
        env: { PATH: TEST_PATH, CLAUDE_CONFIG_DIR: configDir },
      });
      expect(fake.options).toMatchObject({ resume: sessionId });
      expect(fake.options?.sessionId).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  it.effect("with no model, leaves it to Claude Code and reports the one its init names", () =>
    Effect.gen(function* () {
      const { fake, process, events } = yield* start({ model: undefined });
      expect(fake.options).not.toHaveProperty("model");
      fake.push({
        type: "system",
        subtype: "init",
        session_id: process.sessionRef,
        model: "claude-opus-5-5",
      });
      yield* waitFor(() => events.some((event) => event.type === "model-reported"));
      expect(events).toEqual([{ type: "model-reported", model: "claude-opus-5-5" }]);
    }).pipe(Effect.scoped),
  );

  it.effect("queues prompts after the running turn and reports the prompts a turn consumed", () =>
    Effect.gen(function* () {
      const { fake, process, events } = yield* start();
      const first = yield* process.prompt("Say hello.");
      const second = yield* process.prompt("Then this.");
      expect(first.disposition).toBe("started");
      expect(second.disposition).toBe("queued");
      yield* waitFor(() => fake.received.length === 2);
      expect(fake.received[0]).toMatchObject({
        type: "user",
        message: { role: "user", content: "Say hello." },
        priority: "later",
        uuid: first.ref,
      });

      fake.push(result({ result: "Hello.", user_message_uuids: [first.ref] }));
      fake.push({
        type: "assistant",
        parent_tool_use_id: null,
        message: { content: [{ type: "text", text: "Next" }] },
      });
      fake.push(result({ result: "Next.", user_message_uuids: [second.ref] }));
      yield* waitFor(() => turnEvents(events).length === 4);
      expect(turnEvents(events)).toEqual([
        { type: "turn-started" },
        { type: "turn-ended", outcome: "completed", finalText: "Hello.", promptRefs: [first.ref] },
        { type: "turn-started" },
        { type: "turn-ended", outcome: "completed", finalText: "Next.", promptRefs: [second.ref] },
      ]);
    }).pipe(Effect.scoped),
  );

  // #65: the hook opens that turn at once, so the Driver must not wait for its first message.
  it.effect("starts a queued prompt's turn when Claude starts the prompt", () =>
    Effect.gen(function* () {
      const { fake, process, events } = yield* start();
      const first = yield* process.prompt("Say hello.");
      const second = yield* process.prompt("Then this.");
      fake.push(result({ result: "Hello.", user_message_uuids: [first.ref] }));
      fake.push({ type: "command_lifecycle", command_uuid: second.ref, state: "started" });
      yield* waitFor(() => turnEvents(events).length === 3);
      expect(turnEvents(events)[2]).toEqual({ type: "turn-started" });
      // Started, the turn is running: a steer goes into it.
      expect((yield* process.steer("Also this.")).disposition).toBe("queued");
    }).pipe(Effect.scoped),
  );

  it.effect("steers with priority next and reports the steer read once Claude starts it", () =>
    Effect.gen(function* () {
      const { fake, process, events } = yield* start();
      yield* process.prompt("Work.");
      const steered = yield* process.steer("Change course.");
      expect(steered.disposition).toBe("queued");
      yield* waitFor(() => fake.received.length === 2);
      expect(fake.received[1]).toMatchObject({
        message: { role: "user", content: "Change course." },
        priority: "next",
        uuid: steered.ref,
      });
      fake.push({ type: "command_lifecycle", command_uuid: steered.ref, state: "queued" });
      fake.push({ type: "command_lifecycle", command_uuid: steered.ref, state: "started" });
      yield* waitFor(() => events.some((event) => event.type === "steer-read"));
      expect(events).toContainEqual({ type: "steer-read", ref: steered.ref });
    }).pipe(Effect.scoped),
  );

  it.effect("reports a steer Claude cancels unread as dropped, but not a cancelled turn", () =>
    Effect.gen(function* () {
      const { fake, process, events } = yield* start();
      const first = yield* process.prompt("Work.");
      const steered = yield* process.steer("Drop me.");
      fake.push({ type: "command_lifecycle", command_uuid: first.ref, state: "started" });
      fake.push({ type: "command_lifecycle", command_uuid: steered.ref, state: "discarded" });
      // Claude cancels the started prompt of a turn it interrupted: not a dropped input.
      fake.push({ type: "command_lifecycle", command_uuid: first.ref, state: "cancelled" });
      fake.push(result());
      yield* waitFor(() => turnEvents(events).length === 2);
      expect(events.filter((event) => event.type === "input-dropped")).toEqual([
        { type: "input-dropped", ref: steered.ref },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("interrupts the running turn and keeps the process for the next prompt", () =>
    Effect.gen(function* () {
      const { fake, process, events } = yield* start();
      fake.interruptStyle = "result";
      yield* process.prompt("A long task.");
      yield* waitFor(() => fake.received.length === 1);
      yield* process.interrupt;
      expect(fake.interrupts).toBe(1);
      yield* waitFor(() => turnEvents(events).length === 2);
      expect(turnEvents(events)[1]).toMatchObject({ type: "turn-ended", outcome: "interrupted" });

      const next = yield* process.prompt("Then this.");
      expect(next.disposition).toBe("started");
      fake.push(result({ result: "Done.", user_message_uuids: [next.ref] }));
      yield* waitFor(() => turnEvents(events).length === 4);
      expect(turnEvents(events)[3]).toMatchObject({ outcome: "completed", finalText: "Done." });
      expect(fake.closed).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("forgets an interrupt once its turn ends normally", () =>
    Effect.gen(function* () {
      const { fake, process, events } = yield* start();
      fake.interruptStyle = "ignored";
      const first = yield* process.prompt("Nearly done.");
      yield* process.interrupt;
      // The turn finished before the interrupt reached it.
      fake.push(result({ result: "Done.", user_message_uuids: [first.ref] }));
      yield* waitFor(() => turnEvents(events).length === 2);
      expect(turnEvents(events)[1]).toMatchObject({ outcome: "completed" });

      yield* process.prompt("Next.");
      // A later steer's extra mid-turn result is not an interruption.
      fake.push(result({ terminal_reason: "aborted_streaming" }));
      fake.push(result({ result: "Next done." }));
      yield* waitFor(() => turnEvents(events).length === 4);
      expect(turnEvents(events)[3]).toMatchObject({
        outcome: "completed",
        finalText: "Next done.",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("does not interrupt an idle process", () =>
    Effect.gen(function* () {
      const { fake, process } = yield* start();
      yield* process.interrupt;
      expect(fake.interrupts).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.effect("ignores the extra mid-turn result a steer produces", () =>
    Effect.gen(function* () {
      const { fake, process, events } = yield* start();
      yield* process.prompt("Work.");
      fake.push(result({ terminal_reason: "aborted_streaming" }));
      fake.push(result({ result: "Worked." }));
      yield* waitFor(() => turnEvents(events).length === 2);
      expect(turnEvents(events)[1]).toMatchObject({ outcome: "completed", finalText: "Worked." });
    }).pipe(Effect.scoped),
  );

  it.effect("counts a turn Claude starts by itself", () =>
    Effect.gen(function* () {
      const { fake, events } = yield* start();
      fake.push({
        type: "assistant",
        parent_tool_use_id: null,
        message: {
          content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }],
        },
      });
      fake.push({
        type: "user",
        parent_tool_use_id: null,
        message: { content: [{ type: "tool_result", tool_use_id: "t1" }] },
      });
      fake.push(result());
      yield* waitFor(() => turnEvents(events).length === 2);
      expect(events.filter((event) => event.type === "activity")).toEqual([
        {
          type: "activity",
          activity: { kind: "tool-started", tool: "Bash", summary: '{"command":"ls"}' },
        },
        { type: "activity", activity: { kind: "tool-ended", tool: "Bash", isError: false } },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("treats the iterator's exception after interrupt() as a normal cut-off", () =>
    Effect.gen(function* () {
      const { fake, process, events } = yield* start();
      yield* process.prompt("A long task.");
      yield* waitFor(() => fake.received.length === 1);
      const exit = yield* process.stop;
      expect(fake.interrupts).toBe(1);
      expect(exit.code).toBe(0);
      yield* waitFor(() => turnEvents(events).length === 2);
      expect(turnEvents(events)[1]).toMatchObject({ type: "turn-ended", outcome: "interrupted" });
      expect(processStart(process.pid)).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  it.effect("stops an idle process by ending its input, without an interrupt", () =>
    Effect.gen(function* () {
      const { fake, process, events } = yield* start();
      const stopped = yield* Effect.forkScoped(process.stop);
      yield* Fiber.join(stopped);
      expect(fake.interrupts).toBe(0);
      expect(fake.closed).toBe(false);
      expect(turnEvents(events)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("reports pending background tasks and scheduled wakeups", () =>
    Effect.gen(function* () {
      const { fake, process, events } = yield* start();
      const pendingWork = process.pendingWork!;
      let markers = 0;
      /** Reads pending work once the Driver has handled everything pushed before. */
      const pendingAfterPushes = Effect.gen(function* () {
        const text = `marker-${++markers}`;
        fake.push({
          type: "assistant",
          parent_tool_use_id: null,
          message: { content: [{ type: "text", text }] },
        });
        yield* waitFor(() =>
          events.some(
            (event) =>
              event.type === "activity" &&
              event.activity.kind === "text" &&
              event.activity.text === text,
          ),
        );
        return yield* pendingWork;
      });
      expect(yield* pendingWork).toBe(false);
      fake.push({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [
          { task_id: "b1", task_type: "local_bash", description: "build" },
          { task_id: "w1", task_type: "watcher", description: "watch", ambient: true },
        ],
      });
      expect(yield* pendingAfterPushes).toBe(true);
      fake.push({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [{ task_id: "w1", task_type: "watcher", description: "watch", ambient: true }],
      });
      expect(yield* pendingAfterPushes).toBe(false);

      fake.push({
        type: "assistant",
        parent_tool_use_id: null,
        message: { content: [{ type: "tool_use", id: "w", name: "ScheduleWakeup", input: {} }] },
      });
      fake.push({
        type: "user",
        parent_tool_use_id: null,
        message: { content: [{ type: "tool_result", tool_use_id: "w" }] },
        tool_use_result: { scheduledFor: FAR_FUTURE },
      });
      expect(yield* pendingAfterPushes).toBe(true);
    }).pipe(Effect.scoped),
  );
});

/** An abort the test controls, as the SDK's for a request. */
const newAbort = () => new AbortController();

/** Calls the Driver's `canUseTool` as the SDK does. */
const askToUse = (
  fake: FakeQuery,
  toolName: string,
  input: Record<string, unknown>,
  extra: { readonly signal?: AbortSignal; readonly toolUseID?: string } = {},
) =>
  Effect.promise(() =>
    fake.options!.canUseTool!(toolName, input, {
      signal: extra.signal ?? new AbortController().signal,
      toolUseID: extra.toolUseID ?? "toolu_1",
      requestId: "req-1",
      suggestions: [
        {
          type: "addRules",
          rules: [{ toolName }],
          behavior: "allow",
          destination: "localSettings",
        },
      ],
      title: `Claude wants to use ${toolName}`,
      decisionReason: "outside the mode",
    }),
  );

describe("the Claude Driver's Approvals", () => {
  it.effect("holds a tool call outside the mode until Ben's answer reaches it", () =>
    Effect.gen(function* () {
      const { fake, process, events } = yield* start();
      const asked = yield* askToUse(fake, "Write", { file_path: "a.txt" }).pipe(Effect.forkScoped);
      yield* waitFor(() => events.some((event) => event.type === "approval-requested"));
      expect(events).toContainEqual({
        type: "approval-requested",
        request: {
          requestId: "toolu_1",
          tool: "Write",
          input: { file_path: "a.txt" },
          suggestions: [
            {
              type: "addRules",
              rules: [{ toolName: "Write" }],
              behavior: "allow",
              destination: "localSettings",
            },
          ],
          title: "Claude wants to use Write",
          reason: "outside the mode",
        },
      });
      expect(yield* process.answerApproval!("toolu_1", { decision: "allow", scope: "once" })).toBe(
        true,
      );
      expect(yield* Fiber.join(asked)).toEqual({
        behavior: "allow",
        updatedInput: { file_path: "a.txt" },
        toolUseID: "toolu_1",
      });
      // Answered once only.
      expect(yield* process.answerApproval!("toolu_1", { decision: "deny" })).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("reports a request Claude withdraws, and answers it cancelled", () =>
    Effect.gen(function* () {
      const { fake, process, events } = yield* start();
      const abort = newAbort();
      const asked = yield* askToUse(fake, "Bash", { command: "ls" }, { signal: abort.signal }).pipe(
        Effect.forkScoped,
      );
      yield* waitFor(() => events.some((event) => event.type === "approval-requested"));
      abort.abort();
      expect(yield* Fiber.join(asked)).toMatchObject({ behavior: "deny", interrupt: true });
      yield* waitFor(() => events.some((event) => event.type === "approval-withdrawn"));
      expect(events).toContainEqual({ type: "approval-withdrawn", requestId: "toolu_1" });
      expect(yield* process.answerApproval!("toolu_1", { decision: "allow", scope: "once" })).toBe(
        false,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("redirects a Child's AskUserQuestion to regent_ask, with no Attention item", () =>
    Effect.gen(function* () {
      const { fake, events } = yield* start({ hasParent: true });
      const asked = yield* askToUse(fake, "AskUserQuestion", {
        questions: [{ question: "Which database?", header: "DB", options: [], multiSelect: false }],
      });
      expect(asked).toMatchObject({
        behavior: "deny",
        message: "Use regent_ask; nobody is at this terminal.",
      });
      // ExitPlanMode is not a Question: it still goes to Ben.
      const planned = yield* askToUse(fake, "ExitPlanMode", { plan: "1. Do it." });
      expect(planned).toMatchObject({ behavior: "deny", message: PLAN_DENIED });
      yield* waitFor(() => events.some((event) => event.type === "dialog-cancelled"));
      expect(
        events.filter((event) => event.type === "dialog-cancelled").map((event) => event.method),
      ).toEqual(["ExitPlanMode"]);
    }).pipe(Effect.scoped),
  );

  it.effect("answers AskUserQuestion and ExitPlanMode at once, and reports them for Ben", () =>
    Effect.gen(function* () {
      const { fake, events } = yield* start();
      const asked = yield* askToUse(fake, "AskUserQuestion", {
        questions: [
          {
            question: "Which database?",
            header: "DB",
            options: [{ label: "sqlite" }, { label: "pg" }],
            multiSelect: false,
          },
        ],
      });
      expect(asked).toMatchObject({ behavior: "deny", message: ASK_DENIED });
      const planned = yield* askToUse(fake, "ExitPlanMode", { plan: "1. Do it." });
      expect(planned).toMatchObject({ behavior: "deny", message: PLAN_DENIED });
      yield* waitFor(
        () => events.filter((event) => event.type === "dialog-cancelled").length === 2,
      );
      expect(events.filter((event) => event.type === "dialog-cancelled")).toEqual([
        {
          type: "dialog-cancelled",
          method: "AskUserQuestion",
          title: "Which database? (sqlite / pg)",
          detail: "Which database? (sqlite / pg)",
        },
        {
          type: "dialog-cancelled",
          method: "ExitPlanMode",
          title: "a plan to review",
          detail: "1. Do it.",
        },
      ]);
      expect(events.some((event) => event.type === "approval-requested")).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("cancels an MCP elicitation and reports it", () =>
    Effect.gen(function* () {
      const { fake, events } = yield* start();
      const answered = yield* Effect.promise(() =>
        fake.options!.onElicitation!(
          { serverName: "github", message: "Sign in", mode: "url", url: "https://example.com" },
          { signal: new AbortController().signal, requestId: "e1" },
        ),
      );
      expect(answered).toEqual({ action: "cancel" });
      yield* waitFor(() => events.some((event) => event.type === "dialog-cancelled"));
      expect(events).toContainEqual({
        type: "dialog-cancelled",
        method: "MCP elicitation",
        title: "github: Sign in",
        detail: "https://example.com",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("applies a new model and Permission mode to the running query", () =>
    Effect.gen(function* () {
      const { fake, process } = yield* start();
      yield* process.applySettings!({ model: "claude-haiku-5-5", permissionMode: "acceptEdits" });
      yield* process.applySettings!({ permissionMode: "manual" });
      expect(fake.settings).toEqual(["model claude-haiku-5-5", "mode acceptEdits", "mode manual"]);
    }).pipe(Effect.scoped),
  );
});

describe("Ben's answer as a permission result", () => {
  const base = {
    toolName: "Write",
    toolInput: { file_path: "a.txt" },
    toolUseID: "toolu_1",
  };

  it("allows for the session with Claude's suggestions, or a rule for the tool", () => {
    const suggestion = {
      type: "addRules" as const,
      rules: [{ toolName: "Write", ruleContent: "a.txt" }],
      behavior: "allow" as const,
      destination: "localSettings" as const,
    };
    expect(
      permissionResult({
        ...base,
        suggestions: [suggestion],
        answer: { decision: "allow", scope: "session" },
      }),
    ).toEqual({
      behavior: "allow",
      updatedInput: { file_path: "a.txt" },
      toolUseID: "toolu_1",
      updatedPermissions: [{ ...suggestion, destination: "session" }],
    });
    expect(
      permissionResult({
        ...base,
        suggestions: undefined,
        answer: { decision: "allow", scope: "session" },
      }),
    ).toMatchObject({
      updatedPermissions: [
        {
          type: "addRules",
          rules: [{ toolName: "Write" }],
          behavior: "allow",
          destination: "session",
        },
      ],
    });
  });

  it("denies with Ben's reason, when he gave one", () => {
    expect(
      permissionResult({ ...base, suggestions: [], answer: { decision: "deny", reason: "No." } }),
    ).toEqual({
      behavior: "deny",
      message: "The human declined this tool call and said:\nNo.",
      toolUseID: "toolu_1",
    });
    expect(
      permissionResult({ ...base, suggestions: [], answer: { decision: "deny" } }),
    ).toMatchObject({ message: "The human declined this tool call." });
  });
});

describe("reading a Claude result", () => {
  const read = (fields: Record<string, unknown>, interruptRequested = false) =>
    readResult(result(fields) as never, interruptRequested);

  it("classifies each result", () => {
    expect(read({})).toMatchObject({ kind: "turn-ended", outcome: "completed", finalText: "done" });
    expect(read({ is_error: true, result: "API Error: 500" })).toMatchObject({
      outcome: "failed",
      detail: "API Error: 500",
    });
    expect(read({ api_error_status: 429 })).toMatchObject({ outcome: "failed" });
    expect(read({ terminal_reason: "aborted_tools" })).toEqual({ kind: "ignore" });
    expect(read({ terminal_reason: "aborted_tools" }, true)).toMatchObject({
      outcome: "interrupted",
    });
    expect(read({ subtype: "error_during_execution", errors: ["boom"] })).toMatchObject({
      outcome: "failed",
      detail: "boom",
    });
    expect(read({ subtype: "error_during_execution", errors: [] }, true)).toMatchObject({
      outcome: "interrupted",
    });
  });
});

describe("a Claude turn's origin", () => {
  it("is Ben only for an unmarked prompt in an Attached TUI", () => {
    const origin = (prompt: string, delivered: boolean, attached: boolean) =>
      claudeTurnOrigin({ prompt, delivered, attached });
    expect(origin("Fix the bug.", false, true)).toBe("ben");
    expect(origin("Fix the bug.", false, false)).toBe("harness");
    expect(origin("<task-notification>build done</task-notification>", false, true)).toBe(
      "harness",
    );
    expect(origin("Fix the bug.", true, true)).toBe("regent");
    expect(origin(`${CONTINUATION_TEXT} …`, true, false)).toBe("continuation");
    expect(origin('  <agent-message from="a1">done</agent-message>', false, true)).toBe("subagent");
  });

  it("is Ben for a turn with no UserPromptSubmit only when its transcript row says human (#58)", () => {
    const origin = (transcriptOrigin: string | undefined, delivered: boolean, attached: boolean) =>
      unstartedTurnOrigin({ transcriptOrigin, delivered, attached });
    expect(origin("human", false, true)).toBe("ben");
    expect(origin("scheduled", false, true)).toBe("harness");
    expect(origin(undefined, false, true)).toBe("harness");
    expect(origin("human", false, false)).toBe("harness");
    expect(origin("human", true, true)).toBe("regent");
    expect(origin(undefined, true, false)).toBe("regent");
  });
});

const SESSION = "33333333-3333-3333-3333-333333333333";
const CONVERSATION = '{"type":"user","message":{"role":"user","content":"hi"}}\n';

describe("the Claude Driver and lost sessions (#14)", () => {
  it.effect("refuses to start a session with turns whose transcript is missing or empty", () =>
    Effect.gen(function* () {
      const missing = yield* Effect.flip(start({ sessionRef: SESSION, mustResume: true }));
      expect(missing).toMatchObject({
        _tag: "SessionLost",
        sessionRef: SESSION,
        detail: "its transcript is missing",
      });
      expect(missing._tag === "SessionLost" && missing.modifiedAt).toBeFalsy();

      const empty = yield* Effect.flip(
        start({ sessionRef: SESSION, mustResume: true, transcript: '{"type":"summary"}\n' }),
      );
      expect(empty).toMatchObject({
        _tag: "SessionLost",
        detail: "its transcript holds no conversation",
      });
      expect(empty._tag === "SessionLost" && typeof empty.modifiedAt).toBe("number");
    }).pipe(Effect.scoped),
  );

  it.effect("starts a session with no turns by id, even with no transcript", () =>
    Effect.gen(function* () {
      const { fake } = yield* start({ sessionRef: SESSION, mustResume: false });
      expect(fake.options).toMatchObject({ sessionId: SESSION });
    }).pipe(Effect.scoped),
  );

  it.effect("reports Claude finding no conversation to resume as a failed resume", () =>
    Effect.gen(function* () {
      const { fake, process, events } = yield* start({
        sessionRef: SESSION,
        mustResume: true,
        transcript: CONVERSATION,
      });
      expect(fake.options).toMatchObject({ resume: SESSION });
      yield* process.prompt("Hello.");
      fake.push(
        result({
          subtype: "error_during_execution",
          terminal_reason: undefined,
          errors: [`No conversation found with session ID: ${SESSION}`],
        }),
      );
      // The result is read once its turn has ended.
      yield* waitFor(() => turnEvents(events).length === 2);
      const exit = yield* process.stop;
      expect(exit.resumeFailed).toMatchObject({
        sessionRef: SESSION,
        detail: "Claude found no conversation to resume",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("ends a Headless resume that raises the resume_return dialog as a failed resume", () =>
    Effect.gen(function* () {
      const { fake, process } = yield* start({
        sessionRef: SESSION,
        mustResume: true,
        transcript: CONVERSATION,
      });
      // Claude is not asked to raise it, so it resumes with the full history.
      expect(fake.options?.supportedDialogKinds).toBeUndefined();
      const answer = yield* Effect.promise(() =>
        fake.options!.onUserDialog!(
          { dialogKind: "resume_return", payload: { sessionAgeMinutes: 900 } },
          { signal: new AbortController().signal, requestId: "r1" },
        ),
      );
      expect(answer).toEqual({ behavior: "cancelled" });
      const exit = yield* process.exited;
      expect(fake.closed).toBe(true);
      expect(exit.resumeFailed).toMatchObject({
        sessionRef: SESSION,
        detail: "Claude asked whether to compact the session before resuming it",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("cancels any other dialog and keeps the process", () =>
    Effect.gen(function* () {
      const { fake } = yield* start({
        sessionRef: SESSION,
        mustResume: true,
        transcript: CONVERSATION,
      });
      const answer = yield* Effect.promise(() =>
        fake.options!.onUserDialog!(
          { dialogKind: "refusal_fallback_prompt", payload: {} },
          { signal: new AbortController().signal, requestId: "r2" },
        ),
      );
      expect(answer).toEqual({ behavior: "cancelled" });
      expect(fake.closed).toBe(false);
    }).pipe(Effect.scoped),
  );
});

describe("the Claude Driver's pipe watchdog", () => {
  const isAlive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it.live("stops the CLI when the Daemon that started it dies, leaving no orphan", () =>
    Effect.gen(function* () {
      const holder = NodeChildProcess.spawn(
        process.execPath,
        [NodePath.join(import.meta.dirname, "fixtures", "hold-claude.ts")],
        { stdio: ["ignore", "pipe", "inherit"] },
      );
      const cliPid = yield* Effect.promise(
        () =>
          new Promise<number>((resolve) =>
            holder.stdout.once("data", (chunk) => resolve(Number(String(chunk).trim()))),
          ),
      );
      expect(isAlive(cliPid)).toBe(true);

      holder.kill("SIGKILL");

      const deadline = (yield* Clock.currentTimeMillis) + 10_000;
      // oxlint-disable-next-line regent/no-polling-loop-in-tests -- waits for the watchdog to kill a real process; nothing signals its exit to this test.
      while (isAlive(cliPid) && (yield* Clock.currentTimeMillis) < deadline) {
        // oxlint-disable-next-line regent/no-real-time-wait-in-tests -- the poll interval for a real process (see above).
        yield* Effect.sleep("20 millis");
      }
      expect(isAlive(cliPid)).toBe(false);
    }),
  );
});
