/**
 * What only the Claude driver does, against a fake Agent SDK `query()` (`scriptedClaude.ts`). The
 * lifecycle every driver shares is in the driver contract table (`driverContract.test.ts`).
 */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Checks the adapter plugin on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { ASK_DENIED, PLAN_DENIED } from "../src/claude/ClaudeDriver.ts";
import { CLAUDE_HARNESS } from "../src/claude/harness.ts";
import { ADAPTER_PLUGIN_DIR } from "../src/claude/launch.ts";
import { claudePromptUuid } from "../src/claude/promptUuid.ts";
import type { DriverEvent, StartSpec } from "../src/headless/Driver.ts";
import { processStart } from "../src/headless/processIdentity.ts";
import { delivering, selecting, watchEvents } from "./driverContract.ts";
import { type FakeQuery, result } from "./fakeClaudeQuery.ts";
import { CONVERSATION, scriptClaude } from "./scriptedClaude.ts";

/** A scheduled wakeup far in the future. */
const FAR_FUTURE = 4_102_444_800_000;
const SESSION = "33333333-3333-3333-3333-333333333333";

const start = (spec: Partial<StartSpec> = {}, transcript?: string) =>
  Effect.gen(function* () {
    const claude = yield* scriptClaude;
    if (transcript !== undefined && spec.sessionRef !== undefined) {
      yield* claude.writeTranscript(spec.sessionRef, transcript);
    }
    const process = yield* claude.start(spec);
    const events = yield* watchEvents(process);
    return { claude, sdk: claude.sdk, process, events };
  });

const turnEvents = (events: ReadonlyArray<DriverEvent>) =>
  events.filter((event) => event.type === "turn-started" || event.type === "turn-ended");

describe("the Claude driver", () => {
  it.effect("launches with the fixed options, the adapter plugin, and a fresh session id", () =>
    Effect.gen(function* () {
      const { claude, sdk, process } = yield* start();
      expect(sdk.options).toMatchObject({
        systemPrompt: { type: "preset", preset: "claude_code" },
        settingSources: ["user", "project", "local"],
        includePartialMessages: true,
        permissionMode: "manual",
        cwd: claude.cwd,
        pathToClaudeCodeExecutable: "/usr/local/bin/claude-fake",
        model: "claude-opus-5-5",
        env: { CLAUDE_CODE_ARTIFACT: "1", ...claude.env },
        plugins: [{ type: "local", path: ADAPTER_PLUGIN_DIR }],
        sessionId: process.sessionRef,
      });
      expect(sdk.options?.resume).toBeUndefined();
      expect(
        NodeFS.existsSync(NodePath.join(ADAPTER_PLUGIN_DIR, ".claude-plugin", "plugin.json")),
      ).toBe(true);
      expect(process.processStart).toBe(processStart(process.pid));
    }).pipe(Effect.scoped),
  );

  it.effect("turns on artifacts headless, unless the launch env already decides", () =>
    Effect.gen(function* () {
      const on = yield* start();
      expect(on.sdk.options?.env?.["CLAUDE_CODE_ARTIFACT"]).toBe("1");
      expect(on.sdk.options?.env?.["CLAUDE_CODE_ENTRYPOINT"]).toBeUndefined();
      const off = yield* start({ env: { CLAUDE_CODE_ARTIFACT: "0" } });
      expect(off.sdk.options?.env?.["CLAUDE_CODE_ARTIFACT"]).toBe("0");
    }).pipe(Effect.scoped),
  );

  it.effect("maps a role's [launch] args onto the Agent SDK's options", () =>
    Effect.gen(function* () {
      const { sdk } = yield* start({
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
      expect(sdk.options).toMatchObject({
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

  it("adds a role's [launch] args to the attach command line", () => {
    const attach = CLAUDE_HARNESS.attach!.command({
      cwd: "/w",
      model: "opus",
      permissionMode: "auto",
      sessionRef: "s",
      launchArgs: ["--effort", "high"],
    });
    expect(attach.args.slice(-2)).toEqual(["--effort", "high"]);
  });

  it.effect("gives each prompt a UUIDv5 of its delivery id, as its message uuid", () =>
    Effect.gen(function* () {
      const { claude, sdk, process } = yield* start();
      yield* process.prompt({
        deliveryId: "delivery:a",
        text: "One.",
        handOver: () => Effect.void,
      });
      yield* process.prompt({
        deliveryId: "delivery:b",
        text: "Two.",
        handOver: () => Effect.void,
      });
      yield* claude.received(2);
      const [one, two] = sdk.received.map((message) => message.uuid);
      expect(one).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(one).toBe(claudePromptUuid("delivery:a"));
      expect(two).not.toBe(one);
    }).pipe(Effect.scoped),
  );

  it.effect("sends a skill with a command of its own as that command, and any other as text", () =>
    Effect.gen(function* () {
      const { claude, sdk, process } = yield* start();
      sdk.commands.push(
        { name: "review" },
        { name: "plugin:tdd", aliases: ["tdd"] },
        // A skill from claude.ai: the session lists it as `anthropic-skills:docx` (2.1.346).
        { name: "docx", aliases: ["anthropic-skills:docx"] },
        // Two commands of one name: `/status` runs Claude Code's own.
        { name: "status" },
        { name: "status" },
        { name: "a:lint", aliases: ["lint"] },
        { name: "b:lint", aliases: ["lint"] },
        { name: "c:fmt", aliases: ["fmt"] },
        { name: "clear", builtin: true },
        { name: "my review" },
      );
      const recorded: Array<string> = [];
      const send = (name: string) => {
        const input = selecting(`@${name} the diff`, name);
        return process
          .prompt({ ...input, handOver: (sent) => Effect.sync(() => void recorded.push(sent)) })
          .pipe(Effect.as(input.text));
      };
      const native = ["review", "plugin:tdd", "anthropic-skills:docx"];
      for (const name of native) yield* send(name);
      const texts: Array<string> = [];
      const others = ["status", "lint", "fmt", "clear", "my review", "nope"];
      for (const name of others) texts.push(yield* send(name));
      yield* claude.received(native.length + others.length);
      const sent = [...native.map((name) => `/${name} the diff`), ...texts];
      expect(sdk.received.map(({ message }) => message.content)).toEqual(sent);
      expect(recorded).toEqual(sent);
    }).pipe(Effect.scoped),
  );

  it.effect("runs a command as a skill only while the session has that skill", () =>
    Effect.gen(function* () {
      const { claude, sdk, process, events } = yield* start();
      const names = ["simplify", "clear", "review"];
      sdk.commands.push(
        { name: "simplify", builtin: true },
        { name: "clear", builtin: true },
        // A plain command now, whose skill is gone.
        { name: "review" },
      );
      yield* process.prompt(delivering("Work."));
      sdk.push({
        type: "system",
        subtype: "init",
        session_id: process.sessionRef,
        model: "seen",
        skills: ["simplify"],
      });
      while ((yield* events.next("model-reported")).model !== "seen");
      const inputs = names.map((name) => selecting(`@${name} it`, name));
      for (const input of inputs) yield* process.prompt(input);
      yield* claude.received(4);
      expect(sdk.received.slice(1).map(({ message }) => message.content)).toEqual([
        "/simplify it",
        inputs[1]!.text,
        inputs[2]!.text,
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("sends a skill as text in a steer, beside another, and after other words", () =>
    Effect.gen(function* () {
      const { claude, sdk, process } = yield* start();
      sdk.commands.push({ name: "review" }, { name: "tdd" });
      const whole = [
        selecting("Use @review on it", "review"),
        selecting("@review it, then @tdd the fix", "review", "tdd"),
      ];
      for (const input of whole) yield* process.prompt(input);
      // Steered into the running turn, a command would wait for the next one.
      const steer = selecting("@review the docs", "review");
      yield* process.steer(steer);
      yield* claude.received(3);
      expect(sdk.received.map(({ message }) => message.content)).toEqual(
        [...whole, steer].map(({ text }) => text),
      );
      expect(whole[1]!.text).toMatch(
        /^`review` it, then `tdd` the fix\n\n\[regent: .*Load each one/,
      );
    }).pipe(Effect.scoped),
  );

  // #65: the hook opens that turn at once, so the driver must not wait for its first message.
  it.effect("queues a prompt behind the running turn, and starts its turn when Claude does", () =>
    Effect.gen(function* () {
      const { claude, sdk, process, events } = yield* start();
      const first = yield* process.prompt(delivering("Say hello."));
      const second = yield* process.prompt(delivering("Then this."));
      expect(second.disposition).toBe("queued");
      yield* claude.received(2);
      expect(sdk.received[1]).toMatchObject({
        type: "user",
        message: { role: "user", content: "Then this." },
        priority: "later",
        uuid: second.ref,
      });
      yield* claude.harness.endTurn("Hello.", [first.ref!]);
      // Claude names the prompts a turn consumed.
      expect(yield* events.next("turn-ended")).toMatchObject({ promptRefs: [first.ref] });
      sdk.push({ type: "command_lifecycle", command_uuid: second.ref, state: "started" });
      yield* events.next("turn-started");
      // Started, the turn is running: a steer goes into it.
      expect((yield* process.steer(delivering("Also this."))).disposition).toBe("queued");
    }).pipe(Effect.scoped),
  );

  it.effect("reads a steer once Claude starts it, not when Claude queues it", () =>
    Effect.gen(function* () {
      const { sdk, process, events } = yield* start();
      yield* process.prompt(delivering("Work."));
      const steered = yield* process.steer(delivering("Change course."));
      sdk.push({ type: "command_lifecycle", command_uuid: steered.ref, state: "queued" });
      sdk.push(result());
      yield* events.next("turn-ended");
      yield* process.stop;
      expect((yield* events.all).some((event) => event.type === "steer-read")).toBe(false);
    }).pipe(Effect.scoped),
  );

  // pi and Codex drop input only when regent clears it at an interrupt, the contract's row.
  it.effect.each(["discarded", "cancelled", "refused"])(
    "reports a steer Claude drops unread by itself, %s",
    (state) =>
      Effect.gen(function* () {
        const { claude, sdk, process, events } = yield* start();
        yield* process.prompt(delivering("Work."));
        const steered = yield* process.steer(delivering("Change course."));
        yield* claude.received(2);
        sdk.push({ type: "command_lifecycle", command_uuid: steered.ref, state });
        expect(yield* events.next("input-dropped")).toEqual({
          type: "input-dropped",
          ref: steered.ref,
        });
      }).pipe(Effect.scoped),
  );

  it.effect("does not report the started prompt of a turn Claude cancels as dropped", () =>
    Effect.gen(function* () {
      const { sdk, process, events } = yield* start();
      const first = yield* process.prompt(delivering("Work."));
      sdk.push({ type: "command_lifecycle", command_uuid: first.ref, state: "started" });
      sdk.push({ type: "command_lifecycle", command_uuid: first.ref, state: "cancelled" });
      sdk.push(result());
      yield* events.next("turn-ended");
      yield* process.stop;
      expect((yield* events.all).filter((event) => event.type === "input-dropped")).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("forgets an interrupt once its turn ends normally", () =>
    Effect.gen(function* () {
      const { sdk, process, events } = yield* start();
      const first = yield* process.prompt(delivering("Nearly done."));
      yield* process.interrupt;
      // The turn finished before the interrupt reached it.
      sdk.push(result({ result: "Done.", user_message_uuids: [first.ref] }));
      expect(yield* events.next("turn-ended")).toMatchObject({ outcome: "completed" });

      yield* process.prompt(delivering("Next."));
      // A later steer's extra mid-turn result is not an interruption.
      sdk.push(result({ terminal_reason: "aborted_streaming" }));
      sdk.push(result({ result: "Next done." }));
      expect(yield* events.next("turn-ended")).toMatchObject({
        outcome: "completed",
        finalText: "Next done.",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("does not interrupt an idle process", () =>
    Effect.gen(function* () {
      const { sdk, process } = yield* start();
      yield* process.interrupt;
      expect(sdk.interrupts).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.effect("ignores the extra mid-turn result a steer produces", () =>
    Effect.gen(function* () {
      const { sdk, process, events } = yield* start();
      yield* process.prompt(delivering("Work."));
      sdk.push(result({ terminal_reason: "aborted_streaming" }));
      sdk.push(result({ terminal_reason: "aborted_tools" }));
      sdk.push(result({ result: "Worked." }));
      expect(yield* events.next("turn-ended")).toMatchObject({
        outcome: "completed",
        finalText: "Worked.",
      });
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    {
      reads: "an error result as failed",
      fields: { is_error: true, result: "API Error: 500" },
      interrupted: false,
      ended: { outcome: "failed", detail: "API Error: 500" },
    },
    {
      reads: "a rate limit as failed",
      fields: { api_error_status: 429 },
      interrupted: false,
      ended: {
        outcome: "failed",
        detail: "Claude API rate limit reached.",
        failure: { class: "usage-limit" },
      },
    },
    {
      reads: "an error during execution as failed",
      fields: { subtype: "error_during_execution", errors: ["boom"] },
      interrupted: false,
      ended: { outcome: "failed", detail: "boom" },
    },
    {
      reads: "an error during an interrupted turn as interrupted",
      fields: { subtype: "error_during_execution", errors: [] },
      interrupted: true,
      ended: { outcome: "interrupted" },
    },
  ])("reads $reads", ({ fields, interrupted, ended }) =>
    Effect.gen(function* () {
      const { sdk, process, events } = yield* start();
      yield* process.prompt(delivering("Work."));
      if (interrupted) yield* process.interrupt;
      sdk.push(result(fields));
      expect(yield* events.next("turn-ended")).toMatchObject(ended);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "pairs top-level streamed text blocks with their snapshots across tool and thinking blocks",
    () =>
      Effect.gen(function* () {
        const { sdk, process, events } = yield* start();
        yield* process.prompt(delivering("Work."));
        const stream = (
          event: unknown,
          parent: string | null = null,
          session = process.sessionRef,
        ) =>
          sdk.push({
            type: "stream_event",
            session_id: session,
            parent_tool_use_id: parent,
            event,
          });
        const fragment = (index: number, text: string) => ({
          type: "content_block_delta",
          index,
          delta: { type: "text_delta", text },
        });
        const complete = (uuid: string, text: string) =>
          sdk.push({
            type: "assistant",
            parent_tool_use_id: null,
            uuid,
            message: { id: "msg_1", content: [{ type: "text", text }] },
          });
        stream({ type: "message_start", message: { id: "msg_1" } });
        stream({
          type: "content_block_start",
          index: 0,
          content_block: { type: "thinking", thinking: "" },
        });
        stream({
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "private" },
        });
        stream({
          type: "content_block_start",
          index: 1,
          content_block: { type: "text", text: "The" },
        });
        stream(fragment(1, "child"), "tool-1");
        stream(fragment(1, "old session"), null, "other");
        stream(fragment(1, " **result"));
        stream(fragment(1, "**"));
        stream({ type: "content_block_stop", index: 1 });
        stream(fragment(1, "late"));
        expect(yield* events.next("text-delta")).toEqual({
          type: "text-delta",
          textId: "msg_1:text:0",
          text: "The",
        });
        complete("row-1", "The **result**");
        stream({
          type: "content_block_start",
          index: 2,
          content_block: { type: "tool_use", id: "tool-1" },
        });
        stream({
          type: "content_block_delta",
          index: 2,
          delta: { type: "input_json_delta", partial_json: "private" },
        });
        stream({
          type: "content_block_start",
          index: 3,
          content_block: { type: "text", text: "" },
        });
        stream(fragment(3, "東"));
        stream({ type: "message_stop" });
        stream({ type: "message_start", message: { id: "msg_2" } });
        sdk.push({
          type: "assistant",
          parent_tool_use_id: null,
          session_id: "stale",
          message: { id: "msg_1", content: [{ type: "text", text: "private" }] },
        });
        complete("row-2", "東京");
        sdk.push(result({ result: "東京" }));
        expect(yield* events.next("turn-ended")).toMatchObject({ finalText: "東京" });
        yield* process.stop;
        expect(
          (yield* events.all).filter((e) => e.type === "text-delta" || e.type === "activity"),
        ).toEqual([
          { type: "text-delta", textId: "msg_1:text:0", text: "The" },
          { type: "text-delta", textId: "msg_1:text:0", text: " **result" },
          { type: "text-delta", textId: "msg_1:text:0", text: "**" },
          {
            type: "activity",
            activity: {
              kind: "text",
              textId: "msg_1:text:0",
              nativeId: "row-1:0",
              text: "The **result**",
            },
          },
          { type: "text-delta", textId: "msg_1:text:1", text: "東" },
          {
            type: "activity",
            activity: { kind: "text", textId: "msg_1:text:1", nativeId: "row-2:0", text: "東京" },
          },
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect("counts a turn Claude starts by itself", () =>
    Effect.gen(function* () {
      const { sdk, process, events } = yield* start();
      sdk.push({
        type: "assistant",
        parent_tool_use_id: null,
        message: {
          content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }],
        },
      });
      sdk.push({
        type: "user",
        parent_tool_use_id: null,
        message: { content: [{ type: "tool_result", tool_use_id: "t1" }] },
      });
      sdk.push(result());
      yield* events.next("turn-ended");
      yield* process.stop;
      const all = yield* events.all;
      expect(turnEvents(all).map((event) => event.type)).toEqual(["turn-started", "turn-ended"]);
      expect(all.filter((event) => event.type === "activity")).toEqual([
        {
          type: "activity",
          activity: {
            kind: "tool-started",
            toolId: "t1",
            tool: "Bash",
            summary: '{"command":"ls"}',
          },
        },
        {
          type: "activity",
          activity: { kind: "tool-ended", toolId: "t1", tool: "Bash", isError: false },
        },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("opens a turn Claude starts by itself at its init, for a steer and an interrupt", () =>
    Effect.gen(function* () {
      const { sdk, process, events } = yield* start();
      // A background command finished: Claude starts a turn for its notice (#268).
      sdk.push({ type: "system", subtype: "task_notification", task_id: "b1" });
      sdk.push({ type: "system", subtype: "init", session_id: process.sessionRef });
      yield* events.next("turn-started");
      expect((yield* process.steer(delivering("Also this."))).disposition).toBe("queued");
      yield* process.interrupt;
      expect(sdk.interrupts).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.effect("treats the iterator's exception after interrupt() as a normal cut-off", () =>
    Effect.gen(function* () {
      const { claude, sdk, process, events } = yield* start();
      sdk.interruptStyle = "throws";
      yield* process.prompt(delivering("A long task."));
      yield* claude.received(1);
      const exit = yield* process.stop;
      expect(sdk.interrupts).toBe(1);
      expect(exit.code).toBe(0);
      expect(yield* events.next("turn-ended")).toMatchObject({ outcome: "interrupted" });
      expect(processStart(process.pid)).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  it.effect("does not ask again on stop for an interrupt already asked of the turn", () =>
    Effect.gen(function* () {
      const { claude, sdk, process } = yield* start();
      yield* process.prompt(delivering("A long task."));
      yield* claude.received(1);
      yield* process.interrupt;
      yield* process.stop;
      expect(sdk.interrupts).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.effect("kills claude when its stop is cut short, and another stop waits for that exit", () =>
    Effect.gen(function* () {
      const claude = yield* scriptClaude;
      yield* claude.fakeCli("ignores-stop");
      const process = yield* claude.start();
      yield* Effect.promise(() => claude.sdk.untilIgnoringStop());
      // Each stop runs until it waits for claude to exit after its input ends.
      const first = yield* Effect.forkChild(process.stop, { startImmediately: true });
      const second = yield* Effect.forkChild(process.stop, { startImmediately: true });
      yield* Fiber.interrupt(first);
      expect(yield* Fiber.join(second)).toMatchObject({ detail: "claude exited on SIGKILL" });
      expect(claude.sdk.closed).toBe(false);
      expect(processStart(process.pid)).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  it.effect("stops an idle process by ending its input, and leaves no process", () =>
    Effect.gen(function* () {
      const { sdk, process, events } = yield* start();
      yield* process.stop;
      expect(sdk.closed).toBe(false);
      expect(turnEvents(yield* events.all)).toEqual([]);
      expect(processStart(process.pid)).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  it.effect("reports pending background tasks and scheduled wakeups", () =>
    Effect.gen(function* () {
      const { sdk, process, events } = yield* start();
      const pendingWork = process.pendingWork!;
      let markers = 0;
      const untilText = (text: string): Effect.Effect<void> =>
        events
          .next("activity")
          .pipe(
            Effect.flatMap((event) =>
              event.activity.kind === "text" && event.activity.text === text
                ? Effect.void
                : untilText(text),
            ),
          );
      /** Reads pending work once the driver has handled everything pushed before. */
      const pendingAfterPushes = Effect.gen(function* () {
        const text = `marker-${++markers}`;
        sdk.push({
          type: "assistant",
          parent_tool_use_id: null,
          message: { content: [{ type: "text", text }] },
        });
        yield* untilText(text);
        return yield* pendingWork;
      });
      expect(yield* pendingWork).toBe(false);
      sdk.push({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [
          { task_id: "b1", task_type: "local_bash", description: "build" },
          { task_id: "w1", task_type: "watcher", description: "watch", ambient: true },
        ],
      });
      expect(yield* pendingAfterPushes).toBe(true);
      sdk.push({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [{ task_id: "w1", task_type: "watcher", description: "watch", ambient: true }],
      });
      expect(yield* pendingAfterPushes).toBe(false);

      sdk.push({
        type: "assistant",
        parent_tool_use_id: null,
        message: { content: [{ type: "tool_use", id: "w", name: "ScheduleWakeup", input: {} }] },
      });
      sdk.push({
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

/** Calls the driver's `canUseTool` as the SDK does. */
const askToUse = (
  sdk: FakeQuery,
  toolName: string,
  input: Record<string, unknown>,
  extra: {
    readonly signal?: AbortSignal;
    readonly suggestions?: ReadonlyArray<Record<string, unknown>>;
  } = {},
) =>
  Effect.promise(() =>
    sdk.options!.canUseTool!(toolName, input, {
      signal: extra.signal ?? new AbortController().signal,
      toolUseID: "toolu_1",
      requestId: "req-1",
      suggestions: (extra.suggestions ?? [
        {
          type: "addRules",
          rules: [{ toolName }],
          behavior: "allow",
          destination: "localSettings",
        },
      ]) as never,
      title: `Claude wants to use ${toolName}`,
      decisionReason: "outside the mode",
    }),
  );

/** A top-level assistant message, as the CLI builds one for an API error. */
const apiError = (error: string) => ({
  type: "assistant",
  parent_tool_use_id: null,
  error,
  message: { content: [{ type: "text", text: `API Error: ${error}` }] },
});

/** A `rate_limit_event` for a claude.ai subscription; `resetsAt` is in epoch seconds (#419). */
const rateLimit = (status: string, resetsAt: number) => ({
  type: "rate_limit_event",
  rate_limit_info: { status, resetsAt, rateLimitType: "five_hour" },
});

/** 2026-12-03T16:00:00Z and 21:00:00Z, in epoch seconds. */
const RESET = 1_796_313_600;
const LATER_RESET = RESET + 5 * 3600;

describe("the Claude driver's failures (#424)", () => {
  it.effect("ends a turn its subscription's limit rejected with the last reset, in epoch ms", () =>
    Effect.gen(function* () {
      const { sdk, process, events } = yield* start();
      yield* process.prompt(delivering("Work."));
      sdk.push(rateLimit("allowed_warning", RESET));
      sdk.push(rateLimit("rejected", RESET));
      sdk.push(rateLimit("rejected", LATER_RESET));
      sdk.push(rateLimit("allowed", RESET));
      sdk.push(apiError("rate_limit"));
      sdk.push(result({ is_error: true, api_error_status: 429, result: "limit reached" }));
      expect(yield* events.next("turn-ended")).toMatchObject({
        outcome: "failed",
        failure: { class: "usage-limit", resetsAt: LATER_RESET * 1000, label: "rate_limit" },
      });

      // The next turn starts with nothing left of this one's.
      yield* process.prompt(delivering("Again."));
      sdk.push(result({ is_error: true, result: "API Error: 500" }));
      const next = yield* events.next("turn-ended");
      expect(next).toMatchObject({ outcome: "failed" });
      expect(next).not.toHaveProperty("failure");
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    ["rate_limit", "usage-limit"],
    ["authentication_failed", "credentials"],
    ["oauth_org_not_allowed", "credentials"],
    ["account_on_hold", "credentials"],
    ["verification_required", "credentials"],
    ["cloud_credential_error", "credentials"],
    ["billing_error", "billing"],
    ["model_not_found", "thread"],
    ["invalid_request", "thread"],
    ["max_output_tokens", "thread"],
    ["server_error", "transient"],
    ["overloaded", "transient"],
    ["unknown", "unknown"],
  ])("classes an assistant error %s as %s", ([error, failureClass]) =>
    Effect.gen(function* () {
      const { sdk, process, events } = yield* start();
      yield* process.prompt(delivering("Work."));
      sdk.push(apiError(error!));
      sdk.push(result({ is_error: true, result: `API Error: ${error}` }));
      expect(yield* events.next("turn-ended")).toMatchObject({
        outcome: "failed",
        failure: { class: failureClass, label: error },
      });
    }).pipe(Effect.scoped),
  );

  it.effect("takes the reset for a bare 429 too, and the 429 over an unknown error", () =>
    Effect.gen(function* () {
      const { sdk, process, events } = yield* start();
      yield* process.prompt(delivering("Work."));
      sdk.push(rateLimit("rejected", RESET));
      sdk.push(result({ is_error: true, api_error_status: 429 }));
      expect(yield* events.next("turn-ended")).toMatchObject({
        failure: { class: "usage-limit", resetsAt: RESET * 1000 },
      });
      yield* process.prompt(delivering("Again."));
      sdk.push(apiError("unknown"));
      sdk.push(result({ is_error: true, api_error_status: 429 }));
      expect(yield* events.next("turn-ended")).toMatchObject({
        failure: { class: "usage-limit", label: "unknown" },
      });
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { with: "no assistant error", messages: [] },
    { with: "a rate_limit assistant error", messages: [apiError("rate_limit")] },
  ])("ends an API key's 429 with $with as a usage limit with no reset", ({ messages }) =>
    Effect.gen(function* () {
      const { sdk, process, events } = yield* start();
      yield* process.prompt(delivering("Work."));
      for (const message of messages) sdk.push(message);
      sdk.push(result({ is_error: true, api_error_status: 429 }));
      const ended = yield* events.next("turn-ended");
      expect(ended).toMatchObject({ outcome: "failed", failure: { class: "usage-limit" } });
      expect(ended.type === "turn-ended" && ended.failure).not.toHaveProperty("resetsAt");
    }).pipe(Effect.scoped),
  );

  it.effect("classes a 529 with no assistant error as transient", () =>
    Effect.gen(function* () {
      const { sdk, process, events } = yield* start();
      yield* process.prompt(delivering("Work."));
      sdk.push(result({ is_error: true, api_error_status: 529 }));
      expect(yield* events.next("turn-ended")).toMatchObject({
        outcome: "failed",
        failure: { class: "transient" },
      });
    }).pipe(Effect.scoped),
  );

  it.effect("gives a completed turn no failure, even after a rejected rate_limit_event", () =>
    Effect.gen(function* () {
      const { sdk, process, events } = yield* start();
      yield* process.prompt(delivering("Work."));
      sdk.push(rateLimit("rejected", RESET));
      sdk.push(result({ result: "Done on overage." }));
      const ended = yield* events.next("turn-ended");
      expect(ended).toMatchObject({ outcome: "completed" });
      expect(ended).not.toHaveProperty("failure");
    }).pipe(Effect.scoped),
  );

  it.effect("leaves Claude's own auto-continue alone: Headless never continues at the reset", () =>
    Effect.gen(function* () {
      // #419: stream-json never arms `autoContinueAtUsageLimit`.
      const { sdk } = yield* start();
      expect(sdk.options?.settings).toBeUndefined();
      expect(sdk.options?.env).not.toHaveProperty("CLAUDE_CODE_RESUME_INTERRUPTED_TURN");
    }).pipe(Effect.scoped),
  );
});

describe("the Claude driver's approvals", () => {
  it.effect("holds a tool call outside the mode until the user's answer reaches it", () =>
    Effect.gen(function* () {
      const { sdk, process, events } = yield* start();
      const asked = yield* askToUse(sdk, "Write", { file_path: "a.txt" }).pipe(Effect.forkScoped);
      expect(yield* events.next("approval-requested")).toEqual({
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

  const suggestion = {
    type: "addRules",
    rules: [{ toolName: "Write", ruleContent: "a.txt" }],
    behavior: "allow",
    destination: "localSettings",
  };

  it.effect.each([
    {
      answer: "an allow for the session with Claude's suggestions",
      suggestions: [suggestion],
      given: { decision: "allow", scope: "session" } as const,
      result: {
        behavior: "allow",
        updatedInput: { file_path: "a.txt" },
        toolUseID: "toolu_1",
        updatedPermissions: [{ ...suggestion, destination: "session" }],
      },
    },
    {
      answer: "an allow for the session with no suggestions, as a rule for the tool",
      suggestions: [],
      given: { decision: "allow", scope: "session" } as const,
      result: {
        behavior: "allow",
        updatedInput: { file_path: "a.txt" },
        toolUseID: "toolu_1",
        updatedPermissions: [
          {
            type: "addRules",
            rules: [{ toolName: "Write" }],
            behavior: "allow",
            destination: "session",
          },
        ],
      },
    },
    {
      answer: "a deny with the user's reason",
      suggestions: [],
      given: { decision: "deny", reason: "No." } as const,
      result: {
        behavior: "deny",
        message: "The human declined this tool call and said:\nNo.",
        toolUseID: "toolu_1",
      },
    },
    {
      answer: "a deny with no reason",
      suggestions: [],
      given: { decision: "deny" } as const,
      result: {
        behavior: "deny",
        message: "The human declined this tool call.",
        toolUseID: "toolu_1",
      },
    },
  ])("hands Claude $answer", ({ suggestions, given, result: expected }) =>
    Effect.gen(function* () {
      const { sdk, process, events } = yield* start();
      const asked = yield* askToUse(sdk, "Write", { file_path: "a.txt" }, { suggestions }).pipe(
        Effect.forkScoped,
      );
      yield* events.next("approval-requested");
      yield* process.answerApproval!("toolu_1", given);
      expect(yield* Fiber.join(asked)).toEqual(expected);
    }).pipe(Effect.scoped),
  );

  it.effect("reports a request Claude withdraws, and answers it cancelled", () =>
    Effect.gen(function* () {
      const { sdk, process, events } = yield* start();
      const abort = newAbort();
      const asked = yield* askToUse(sdk, "Bash", { command: "ls" }, { signal: abort.signal }).pipe(
        Effect.forkScoped,
      );
      yield* events.next("approval-requested");
      abort.abort();
      expect(yield* Fiber.join(asked)).toMatchObject({ behavior: "deny", interrupt: true });
      expect(yield* events.next("approval-withdrawn")).toEqual({
        type: "approval-withdrawn",
        requestId: "toolu_1",
      });
      expect(yield* process.answerApproval!("toolu_1", { decision: "allow", scope: "once" })).toBe(
        false,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("reports a child's proposed plan for the user: a plan is not a question", () =>
    Effect.gen(function* () {
      const { sdk, events } = yield* start({ hasParent: true });
      const planned = yield* askToUse(sdk, "ExitPlanMode", { plan: "1. Do it." });
      expect(planned).toMatchObject({ behavior: "deny", message: PLAN_DENIED });
      expect(yield* events.next("dialog-cancelled")).toMatchObject({ method: "ExitPlanMode" });
    }).pipe(Effect.scoped),
  );

  it.effect("answers AskUserQuestion and ExitPlanMode at once, and reports them for the user", () =>
    Effect.gen(function* () {
      const { sdk, process, events } = yield* start();
      const asked = yield* askToUse(sdk, "AskUserQuestion", {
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
      const planned = yield* askToUse(sdk, "ExitPlanMode", { plan: "1. Do it." });
      expect(planned).toMatchObject({ behavior: "deny", message: PLAN_DENIED });
      yield* process.stop;
      const all = yield* events.all;
      expect(all.filter((event) => event.type === "dialog-cancelled")).toEqual([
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
      expect(all.some((event) => event.type === "approval-requested")).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("cancels an MCP elicitation and reports it", () =>
    Effect.gen(function* () {
      const { sdk, events } = yield* start();
      const answered = yield* Effect.promise(() =>
        sdk.options!.onElicitation!(
          { serverName: "github", message: "Sign in", mode: "url", url: "https://example.com" },
          { signal: new AbortController().signal, requestId: "e1" },
        ),
      );
      expect(answered).toEqual({ action: "cancel" });
      expect(yield* events.next("dialog-cancelled")).toEqual({
        type: "dialog-cancelled",
        method: "MCP elicitation",
        title: "github: Sign in",
        detail: "https://example.com",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("applies a new model and permission mode to the running query", () =>
    Effect.gen(function* () {
      const { sdk, process } = yield* start();
      yield* process.applySettings!({ model: "claude-haiku-5-5", permissionMode: "acceptEdits" });
      yield* process.applySettings!({ permissionMode: "manual" });
      expect(sdk.settings).toEqual(["model claude-haiku-5-5", "mode acceptEdits", "mode manual"]);
    }).pipe(Effect.scoped),
  );
});

describe("the Claude driver's effort (#808)", () => {
  it.effect("launches with the SDK's effort, dropping a role's CLAUDE_CODE_EFFORT_LEVEL", () =>
    Effect.gen(function* () {
      const { claude } = yield* start();
      const { sdk } = yield* start({
        effort: "high",
        env: { ...claude.env, CLAUDE_CODE_EFFORT_LEVEL: "low" },
      });
      expect(sdk.options?.effort).toBe("high");
      expect(sdk.options?.env).not.toHaveProperty("CLAUDE_CODE_EFFORT_LEVEL");
    }).pipe(Effect.scoped),
  );

  it.effect("leaves a role's CLAUDE_CODE_EFFORT_LEVEL alone when the Thread has no effort", () =>
    Effect.gen(function* () {
      const { claude } = yield* start();
      const { sdk } = yield* start({ env: { ...claude.env, CLAUDE_CODE_EFFORT_LEVEL: "low" } });
      expect(sdk.options).not.toHaveProperty("effort");
      expect(sdk.options?.env?.["CLAUDE_CODE_EFFORT_LEVEL"]).toBe("low");
    }).pipe(Effect.scoped),
  );

  it.effect("applies a new effort live with applyFlagSettings", () =>
    Effect.gen(function* () {
      const { sdk, process } = yield* start({ effort: "high" });
      yield* process.applySettings!({ effort: "max" });
      expect(sdk.settings).toEqual(["effort max"]);
    }).pipe(Effect.scoped),
  );

  it.effect("restarts for a new effort the launch env pins, and for a cleared one", () =>
    Effect.gen(function* () {
      const { claude } = yield* start();
      const pinned = yield* start({ env: { ...claude.env, CLAUDE_CODE_EFFORT_LEVEL: "low" } });
      const failed = yield* Effect.flip(pinned.process.applySettings!({ effort: "max" }));
      expect(failed.detail).toBe("CLAUDE_CODE_EFFORT_LEVEL in the launch env pins the effort");
      const set = yield* start({ effort: "high" });
      const cleared = yield* Effect.flip(set.process.applySettings!({ effort: null }));
      expect(cleared.detail).toBe("a cleared effort takes a new launch");
      expect([...pinned.sdk.settings, ...set.sdk.settings]).toEqual([]);
    }).pipe(Effect.scoped),
  );
});

describe("the Claude driver and lost sessions (#14)", () => {
  it.effect("refuses a session with turns whose transcript is missing or empty", () =>
    Effect.gen(function* () {
      const missing = yield* Effect.flip(start({ sessionRef: SESSION, mustResume: true }));
      expect(missing).toMatchObject({ detail: "its transcript is missing" });
      const empty = yield* Effect.flip(
        start({ sessionRef: SESSION, mustResume: true }, '{"type":"summary"}\n'),
      );
      expect(empty).toMatchObject({
        _tag: "SessionLost",
        detail: "its transcript holds no conversation",
      });
      // The file is there: its last change may say another writer holds it.
      expect(empty._tag === "SessionLost" && typeof empty.modifiedAt).toBe("number");
    }).pipe(Effect.scoped),
  );

  it.effect("starts a session with no turns by id, even with no transcript", () =>
    Effect.gen(function* () {
      const { sdk } = yield* start({ sessionRef: SESSION, mustResume: false });
      expect(sdk.options).toMatchObject({ sessionId: SESSION });
      expect(sdk.options?.resume).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  it.effect("reports Claude finding no conversation to resume as a failed resume", () =>
    Effect.gen(function* () {
      const { sdk, process, events } = yield* start(
        { sessionRef: SESSION, mustResume: true },
        CONVERSATION,
      );
      expect(sdk.options).toMatchObject({ resume: SESSION });
      // Reusing `sessionId` on a session with turns fails "already in use".
      expect(sdk.options?.sessionId).toBeUndefined();
      yield* process.prompt(delivering("Hello."));
      sdk.push(
        result({
          subtype: "error_during_execution",
          terminal_reason: undefined,
          errors: [`No conversation found with session ID: ${SESSION}`],
        }),
      );
      // The result is read once its turn has ended.
      yield* events.next("turn-ended");
      const exit = yield* process.stop;
      expect(exit.resumeFailed).toMatchObject({
        sessionRef: SESSION,
        detail: "Claude found no conversation to resume",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("ends a headless resume that raises the resume_return dialog as a failed resume", () =>
    Effect.gen(function* () {
      const { sdk, process } = yield* start(
        { sessionRef: SESSION, mustResume: true },
        CONVERSATION,
      );
      // Claude is not asked to raise it, so it resumes with the full history.
      expect(sdk.options?.supportedDialogKinds).toBeUndefined();
      const answer = yield* Effect.promise(() =>
        sdk.options!.onUserDialog!(
          { dialogKind: "resume_return", payload: { sessionAgeMinutes: 900 } },
          { signal: new AbortController().signal, requestId: "r1" },
        ),
      );
      expect(answer).toEqual({ behavior: "cancelled" });
      const exit = yield* process.exited;
      expect(sdk.closed).toBe(true);
      expect(exit.resumeFailed).toMatchObject({
        sessionRef: SESSION,
        detail: "Claude asked whether to compact the session before resuming it",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("cancels any other dialog and keeps the process", () =>
    Effect.gen(function* () {
      const { sdk } = yield* start({ sessionRef: SESSION, mustResume: true }, CONVERSATION);
      const answer = yield* Effect.promise(() =>
        sdk.options!.onUserDialog!(
          { dialogKind: "refusal_fallback_prompt", payload: {} },
          { signal: new AbortController().signal, requestId: "r2" },
        ),
      );
      expect(answer).toEqual({ behavior: "cancelled" });
      expect(sdk.closed).toBe(false);
    }).pipe(Effect.scoped),
  );
});
