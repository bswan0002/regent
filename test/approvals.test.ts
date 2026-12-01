/**
 * Approvals (ticket #12), driven over the Daemon socket as the CLI drives them. A fake Claude
 * Driver plays `canUseTool`: it holds a tool call, reports it, and records the answer it gets.
 * The Adapter plugin's real hook script reports turn ends.
 */
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off -- Fixtures write real config files and run the real hook script.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import { makeAttentionModule } from "../src/attention/AttentionModule.ts";
import { APPROVAL_ANSWER } from "../src/approvals/ApprovalCommands.ts";
import { makeHarnessRegistry } from "../src/harness/HarnessRegistry.ts";
import { WORKSPACE_REMOVE } from "../src/workspaces/workspaces.ts";
import { BEN_ONLY_COMMANDS } from "../src/protocol.ts";
import { THREAD_SET } from "../src/threads/ThreadsModule.ts";
import { continuationBlocked, supersedeApprovals } from "../src/approvals/approvals.ts";
import { command, type ModuleFactory, query } from "../src/engine/Module.ts";
import { makeHeadlessModule } from "../src/headless/HeadlessModule.ts";
import { makeThreadsModule } from "../src/threads/ThreadsModule.ts";
import { type FakeDriverOptions, type FakeProcess, makeFakeDriver } from "./fakeDriver.ts";
import { unusedHiddenTui } from "./fakeHiddenTui.ts";
import { makeFakeNotifier } from "./fakeNotifier.ts";
import { eventually } from "./messagingFixture.ts";
import { bootDaemon, connect, tempStateDir } from "./harness.ts";
import { waitFor } from "./probe.ts";

const HOOK_SCRIPT = NodePath.resolve(import.meta.dirname, "../plugins/regent/hooks/regent-hook.pl");
const TEST_PATH = process.env["PATH"] ?? "";

let counter = 0;
const nextId = () => `approval-cmd-${++counter}`;

/**
 * Plays Attach's decider (#10), which supersedes a pending Approval in its own transaction, and
 * reads whether Continuation is blocked, as crash recovery's (#13) will.
 */
const attachProbe: ModuleFactory = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return {
    name: "attach-probe",
    commands: {
      "probe.attach": command(Schema.Struct({}), ({ threadId }) =>
        supersedeApprovals(sql, threadId!).pipe(Effect.map((events) => ({ events }))),
      ),
    },
    queries: {
      "probe.continuation-blocked": query(
        Schema.Struct({ threadId: Schema.String }),
        ({ threadId }) => continuationBlocked(sql, threadId),
      ),
    },
  };
});

const setup = (
  options: { readonly driver?: FakeDriverOptions; readonly harness?: "claude" | "pi" } = {},
  stateDir?: string,
) =>
  Effect.gen(function* () {
    const root = yield* tempStateDir;
    const configDir = NodePath.join(root, "config");
    const alpha = NodePath.join(root, "alpha");
    NodeFS.mkdirSync(alpha, { recursive: true });
    NodeFS.mkdirSync(NodePath.join(configDir, "projects"), { recursive: true });
    const harness = options.harness ?? "claude";
    NodeFS.writeFileSync(
      NodePath.join(configDir, "projects", "alpha.toml"),
      `root = "${alpha}"\n[defaults]\nharness = "${harness}"\nmodel = "model-a"\n`,
    );
    const fake = makeFakeDriver({
      ...(harness === "claude" ? { turnLedger: "hooks" } : {}),
      ...options.driver,
    });
    const notifier = makeFakeNotifier();
    const daemon = yield* bootDaemon({
      stateDir: stateDir ?? (yield* tempStateDir),
      modules: [
        makeThreadsModule({ configDir }),
        makeHeadlessModule({
          configDir,
          harnesses: makeHarnessRegistry({ drivers: { [harness]: fake.driver } }),
          hiddenTui: unusedHiddenTui,
        }),
        makeAttentionModule({ configDir, notify: notifier.notify }),
        attachProbe,
      ],
    });
    const client = yield* connect(daemon.socketPath);
    const result = (reply: unknown) =>
      "error" in (reply as object) ? reply : (reply as { result: unknown }).result;
    const dispatch = (type: string, payload: unknown, threadId?: string) =>
      client
        .dispatch({
          commandId: nextId(),
          type,
          ...(threadId === undefined ? {} : { threadId }),
          payload,
        })
        .pipe(Effect.map(result));
    const query_ = (name: string, input: unknown) =>
      client.call({ type: "query", name, input }).pipe(Effect.map((value) => value as any));
    const regent = {
      create: () =>
        dispatch("thread.create", { cwd: alpha, born: "headless" }).pipe(
          Effect.map((view) => view as { id: string; name: string }),
        ),
      send: (threadId: string, body: string) => dispatch("message.send", { body }, threadId),
      show: (threadId: string) => query_("thread.show", { ref: threadId }),
      attention: (all = false) =>
        query_("attention.list", { all }).pipe(Effect.map((list) => list.items as Array<any>)),
      /** As `regent approve` and `regent deny` do: find the Thread, then answer on it. */
      answer: (approvalId: string, payload: Record<string, unknown>) =>
        Effect.gen(function* () {
          const approval = yield* query_("approval.get", { approvalId });
          return yield* dispatch(
            "approval.answer",
            { approvalId, ...payload },
            approval.threadId as string,
          );
        }),
      set: (threadId: string, payload: Record<string, unknown>) =>
        dispatch("thread.set", payload, threadId).pipe(Effect.map((result) => result as any)),
      continuationBlocked: (threadId: string) =>
        query_("probe.continuation-blocked", { threadId }).pipe(
          Effect.map((blocked) => blocked as boolean),
        ),
    };
    /** Wakes the Thread, so it has a process. */
    const wake = (threadId: string) =>
      Effect.gen(function* () {
        const before = fake.processes.length;
        yield* regent.send(threadId, "Write the file.");
        yield* waitFor(() => fake.processes.length > before && fake.latest.prompts.length > 0);
        return fake.latest;
      });
    /** Wakes the Thread and has its process ask for an Approval; returns the Approval's id. */
    const requestApproval = (threadId: string, requestId = "toolu_1") =>
      Effect.gen(function* () {
        const process =
          fake.processes.at(-1)?.exited === false ? fake.latest : yield* wake(threadId);
        yield* process.requestApproval({
          requestId,
          tool: "Write",
          input: { file_path: "/tmp/out.txt", content: "hi" },
          title: "Claude wants to write out.txt",
        });
        const detail = yield* eventually(regent.show(threadId), (detail) =>
          detail.approvals.some((approval: any) => approval.input.file_path === "/tmp/out.txt"),
        );
        return { process, approvalId: detail.approvals.at(-1).id as string };
      });
    return {
      fake,
      notifier,
      regent,
      dispatch,
      wake,
      requestApproval,
      socketPath: daemon.socketPath,
      configDir,
    };
  });

/** Runs the plugin's hook script as Claude Code would; returns its exit code and stdout. */
const runHook = (
  event: string,
  input: Record<string, unknown>,
  env: Readonly<Record<string, string>>,
): Effect.Effect<{ readonly code: number; readonly stdout: string }> =>
  Effect.callback((resume) => {
    const child = NodeChildProcess.spawn("perl", [HOOK_SCRIPT, event], {
      env: { PATH: TEST_PATH, ...env },
      stdio: ["pipe", "pipe", "inherit"],
    });
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => (stdout += text));
    child.once("exit", (code) => resume(Effect.succeed({ code: code ?? -1, stdout })));
    child.stdin.end(JSON.stringify(input));
  });

const hook = (process: FakeProcess, event: string, input: Record<string, unknown> = {}) =>
  runHook(
    event,
    { session_id: process.sessionRef, hook_event_name: event, ...input },
    process.spec.env,
  );

const openItems = (items: ReadonlyArray<any>, kind: string) =>
  items.filter((item) => item.kind === kind);

describe("an Approval", () => {
  it.effect("is raised for a held tool call, blocks the Thread, and notifies Ben", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = yield* fixture.regent.create();
      const { approvalId } = yield* fixture.requestApproval(thread.id);
      expect(approvalId).toMatch(/^[0-9a-f]{8}$/);

      const detail = yield* fixture.regent.show(thread.id);
      expect(detail.turnState).toBe("blocked-on-approval");
      expect(detail.approvals).toEqual([
        expect.objectContaining({
          id: approvalId,
          tool: "Write",
          input: { file_path: "/tmp/out.txt", content: "hi" },
          title: "Claude wants to write out.txt",
          status: "pending",
        }),
      ]);
      const item = yield* fixture.notifier.next;
      expect(item).toMatchObject({
        kind: "approval-pending",
        threadId: thread.id,
        summary: expect.stringContaining("Write: /tmp/out.txt"),
        hint: expect.stringContaining(`regent approve ${approvalId}`),
      });
    }).pipe(Effect.scoped),
  );

  it.effect("resumes the call with Ben's approval, and clears its item", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = yield* fixture.regent.create();
      const { process, approvalId } = yield* fixture.requestApproval(thread.id);
      const answered = yield* fixture.regent.answer(approvalId.toUpperCase(), {
        decision: "allow",
      });
      expect(answered).toMatchObject({
        approvalId,
        thread: `alpha/${thread.name}`,
        call: "Write: /tmp/out.txt",
        decision: "allow",
      });
      yield* waitFor(() => process.answers.length === 1);
      expect(process.answers).toEqual([
        { requestId: "toolu_1", answer: { decision: "allow", scope: "once" } },
      ]);
      expect(openItems(yield* fixture.regent.attention(), "approval-pending")).toEqual([]);
      const detail = yield* fixture.regent.show(thread.id);
      expect(detail.approvals).toEqual([]);
      expect(detail.turnState).not.toBe("blocked-on-approval");
    }).pipe(Effect.scoped),
  );

  it.effect("passes on an approval for the session, and a denial with its reason", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = yield* fixture.regent.create();
      const first = yield* fixture.requestApproval(thread.id, "toolu_1");
      yield* fixture.regent.answer(first.approvalId, { decision: "allow", scope: "session" });
      const second = yield* fixture.requestApproval(thread.id, "toolu_2");
      yield* fixture.regent.answer(second.approvalId, {
        decision: "deny",
        reason: "Not that file.",
      });
      yield* waitFor(() => first.process.answers.length === 2);
      expect(first.process.answers).toEqual([
        { requestId: "toolu_1", answer: { decision: "allow", scope: "session" } },
        { requestId: "toolu_2", answer: { decision: "deny", reason: "Not that file." } },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses an answer to an Approval that is unknown or already answered", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = yield* fixture.regent.create();
      const { approvalId } = yield* fixture.requestApproval(thread.id);
      expect(
        yield* fixture.dispatch("approval.answer", { approvalId, decision: "allow" }, "other"),
      ).toMatchObject({
        error: { code: "rejected", message: expect.stringContaining("No Approval") },
      });
      yield* fixture.regent.answer(approvalId, { decision: "deny" });
      expect(yield* fixture.regent.answer(approvalId, { decision: "allow" })).toMatchObject({
        error: { code: "rejected", message: `Approval ${approvalId} is already denied.` },
      });
    }).pipe(Effect.scoped),
  );

  it.effect("is answered only from the CLI, never by an agent's Adapter or hook", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = yield* fixture.regent.create();
      const { process, approvalId } = yield* fixture.requestApproval(thread.id);
      for (const client of ["adapter", "hook"] as const) {
        const agent = yield* connect(fixture.socketPath, { client });
        const reply = yield* agent.dispatch({
          commandId: nextId(),
          type: "approval.answer",
          threadId: thread.id,
          payload: { approvalId, decision: "allow" },
        });
        expect(reply).toMatchObject({
          error: { code: "rejected", message: expect.stringContaining("Only Ben") },
        });
      }
      expect(process.answers).toEqual([]);
      expect((yield* fixture.regent.show(thread.id)).turnState).toBe("blocked-on-approval");
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a request from a process that does not hold the Lease", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = yield* fixture.regent.create();
      yield* fixture.wake(thread.id);
      const reply = yield* fixture.dispatch(
        "approval.request",
        {
          generation: "not-the-holder",
          requestId: "toolu_x",
          tool: "Bash",
          input: { command: "rm -rf /" },
          suggestions: [],
        },
        thread.id,
      );
      expect(reply).toMatchObject({ error: { code: "rejected" } });
      expect((yield* fixture.regent.show(thread.id)).approvals).toEqual([]);
    }).pipe(Effect.scoped),
  );
});

describe("commands only Ben may send", () => {
  it("name the Approval answer, regent set, and regent workspace rm", () => {
    expect([...BEN_ONLY_COMMANDS].toSorted()).toEqual(
      [APPROVAL_ANSWER, THREAD_SET, WORKSPACE_REMOVE].toSorted(),
    );
  });
});

describe("an interrupt to a Thread blocked on an Approval", () => {
  it.effect("from an agent queues instead, so the agent cannot withdraw Ben's call", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = yield* fixture.regent.create();
      const other = yield* fixture.regent.create();
      const { process } = yield* fixture.requestApproval(thread.id);
      yield* hook(process, "UserPromptSubmit", { prompt_id: "p1", prompt: "Write the file." });
      const otherProcess = yield* fixture.wake(other.id);
      const sent = yield* fixture.dispatch(
        "message.send",
        {
          body: "Stop.",
          deliveryMode: "interrupt",
          from: {
            threadId: other.id,
            token: otherProcess.spec.env["REGENT_TOKEN"],
            session: otherProcess.sessionRef,
          },
        },
        thread.id,
      );
      expect(sent).toMatchObject({
        outcome: "queued",
        fallback: expect.stringContaining("Approval"),
      });
      expect(process.interrupts).toBe(0);
      expect((yield* fixture.regent.show(thread.id)).turnState).toBe("blocked-on-approval");
    }).pipe(Effect.scoped),
  );

  it.effect("from Ben cancels the Approval, raising nothing and blocking nothing", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = yield* fixture.regent.create();
      const { process } = yield* fixture.requestApproval(thread.id);
      yield* hook(process, "UserPromptSubmit", { prompt_id: "p1", prompt: "Write the file." });
      const sent = yield* fixture.dispatch(
        "message.send",
        { body: "Stop.", deliveryMode: "interrupt" },
        thread.id,
      );
      expect(sent).toMatchObject({ outcome: "interrupt-requested" });
      yield* waitFor(() => process.interrupts === 1);
      yield* process.withdrawApproval("toolu_1");
      yield* hook(process, "Stop", { prompt_id: "p1", last_assistant_message: "Stopped." });
      yield* eventually(
        fixture.regent.show(thread.id),
        (detail) => detail.turnState !== "blocked-on-approval",
      );
      expect(yield* fixture.regent.attention()).toEqual([]);
      expect(yield* fixture.regent.continuationBlocked(thread.id)).toBe(false);
    }).pipe(Effect.scoped),
  );
});

describe("an Approval that can no longer be answered", () => {
  it.effect("expires at its turn's end, raises an item, and blocks Continuation", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = yield* fixture.regent.create();
      const { process, approvalId } = yield* fixture.requestApproval(thread.id);
      yield* hook(process, "UserPromptSubmit", { prompt_id: "p1", prompt: "Write the file." });
      yield* hook(process, "Stop", { prompt_id: "p1", last_assistant_message: "Gave up." });
      const items = yield* eventually(
        fixture.regent.attention(),
        (items) => openItems(items, "approval-expired").length === 1,
      );
      expect(openItems(items, "approval-pending")).toEqual([]);
      expect(openItems(items, "approval-expired")[0]).toMatchObject({
        summary: expect.stringContaining("its turn ended"),
      });
      expect(yield* fixture.regent.continuationBlocked(thread.id)).toBe(true);
      expect(yield* fixture.regent.answer(approvalId, { decision: "allow" })).toMatchObject({
        error: { message: expect.stringContaining("expired") },
      });

      // Ben speaking to the Thread is Ben acting.
      yield* fixture.regent.send(thread.id, "Use another path.");
      expect(openItems(yield* fixture.regent.attention(), "approval-expired")).toEqual([]);
      expect(yield* fixture.regent.continuationBlocked(thread.id)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("expires when the Harness withdraws the call", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = yield* fixture.regent.create();
      const { process } = yield* fixture.requestApproval(thread.id);
      yield* process.withdrawApproval("toolu_1");
      const items = yield* eventually(
        fixture.regent.attention(),
        (items) => openItems(items, "approval-expired").length === 1,
      );
      expect(items[0].summary).toContain("Claude withdrew the request");
      expect(yield* fixture.regent.continuationBlocked(thread.id)).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("expires when its process exits", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = yield* fixture.regent.create();
      const { process } = yield* fixture.requestApproval(thread.id);
      yield* process.exit(1);
      const items = yield* eventually(
        fixture.regent.attention(),
        (items) => openItems(items, "approval-expired").length === 1,
      );
      expect(items[0].summary).toContain("its Headless process exited");
      expect((yield* fixture.regent.show(thread.id)).turnState).not.toBe("blocked-on-approval");
    }).pipe(Effect.scoped),
  );

  it.effect("never expires once answered: the answer's delivery settles it", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = yield* fixture.regent.create();
      const { process, approvalId } = yield* fixture.requestApproval(thread.id);
      yield* hook(process, "UserPromptSubmit", { prompt_id: "p1", prompt: "Write the file." });
      // The turn ends as soon as the answer is recorded, whether or not its delivery ran yet.
      yield* fixture.regent.answer(approvalId, { decision: "allow" });
      yield* hook(process, "Stop", { prompt_id: "p1", last_assistant_message: "Wrote it." });
      yield* waitFor(() => process.answers.length === 1);
      // The turn was open before the Stop hook, so idle comes from its end.
      yield* eventually(fixture.regent.show(thread.id), (detail) => detail.turnState === "idle");
      expect(yield* fixture.regent.attention()).toEqual([]);
      expect(yield* fixture.regent.continuationBlocked(thread.id)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("expires when Ben's answer finds its process no longer waiting", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = yield* fixture.regent.create();
      const { process, approvalId } = yield* fixture.requestApproval(thread.id);
      process.forgetApproval("toolu_1");
      yield* fixture.regent.answer(approvalId, { decision: "allow" });
      const items = yield* eventually(
        fixture.regent.attention(),
        (items) => openItems(items, "approval-expired").length === 1,
      );
      expect(items[0].summary).toContain("gone before your answer reached it");
      expect(process.answers).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("expires on a Daemon restart that finds its process gone", () =>
    Effect.gen(function* () {
      const stateDir = yield* tempStateDir;
      const before = yield* Scope.fork(yield* Effect.scope, "sequential");
      const first = yield* setup({}, stateDir).pipe(Scope.provide(before));
      const thread = yield* first.regent.create().pipe(Scope.provide(before));
      yield* first.requestApproval(thread.id).pipe(Scope.provide(before));
      yield* Scope.close(before, Exit.void);

      const after = yield* setup({}, stateDir);
      const detail = yield* after.regent.show(thread.id);
      expect(detail.approvals).toEqual([]);
      expect(openItems(yield* after.regent.attention(), "approval-pending")).toEqual([]);
      expect(openItems(yield* after.regent.attention(), "approval-expired")).toHaveLength(1);
      expect(yield* after.regent.continuationBlocked(thread.id)).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("expires in recovery after a crash, before the worker runs", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = yield* fixture.regent.create();
      yield* fixture.requestApproval(thread.id);
      // What recovery dispatches for a Thread whose process the crash took.
      yield* fixture.dispatch("headless.recover", { attachedAlive: false }, thread.id);
      const items = yield* fixture.regent.attention();
      expect(openItems(items, "approval-expired")[0]).toMatchObject({
        summary: expect.stringContaining("the Daemon restarted"),
      });
      expect(yield* fixture.regent.continuationBlocked(thread.id)).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("is cancelled with its Thread's archive", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = yield* fixture.regent.create();
      yield* fixture.requestApproval(thread.id);
      yield* fixture.dispatch("thread.archive", {}, thread.id);
      yield* waitFor(() => fixture.fake.latest.exited);
      expect(yield* fixture.regent.attention()).toEqual([]);
      expect(yield* fixture.regent.continuationBlocked(thread.id)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("is superseded by Attach, and the call's withdrawal then changes nothing", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = yield* fixture.regent.create();
      const { process, approvalId } = yield* fixture.requestApproval(thread.id);
      yield* fixture.dispatch("probe.attach", {}, thread.id);
      yield* process.withdrawApproval("toolu_1");
      yield* process.exit(0);
      yield* eventually(fixture.regent.show(thread.id), (detail) => detail.lease === null);
      expect(yield* fixture.regent.attention()).toEqual([]);
      expect(yield* fixture.regent.continuationBlocked(thread.id)).toBe(false);
      expect(yield* fixture.regent.answer(approvalId, { decision: "allow" })).toMatchObject({
        error: { message: expect.stringContaining("superseded") },
      });
    }).pipe(Effect.scoped),
  );
});

describe("requests for a person that are not Approvals", () => {
  it.effect("become Attention items showing what Claude asked", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = yield* fixture.regent.create();
      const process = yield* fixture.wake(thread.id);
      yield* process.dialog("AskUserQuestion", "Which database?", "Which database? (sqlite / pg)");
      expect(yield* fixture.notifier.next).toMatchObject({
        kind: "dialog-cancelled",
        summary: expect.stringContaining("asked you a question: Which database?"),
      });
      yield* fixture.regent.send(thread.id, "sqlite");
      yield* process.dialog("ExitPlanMode", "a plan to review", "1. Do it.");
      const plan = yield* fixture.notifier.next;
      expect(plan.summary).toContain("proposed a plan");
      expect(plan.summary).toContain("1. Do it.");
      expect(plan.hint).toContain("regent set");
      yield* fixture.regent.send(thread.id, "Go.");
      yield* process.dialog("MCP elicitation", "github: Sign in");
      expect((yield* fixture.notifier.next).summary).toContain("MCP server ask for your input");
    }).pipe(Effect.scoped),
  );
});

describe("the PermissionRequest hook", () => {
  it.effect("never answers, and records nothing, while the Thread runs Headless", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = yield* fixture.regent.create();
      const { process } = yield* fixture.requestApproval(thread.id);
      const ran = yield* hook(process, "PermissionRequest", {
        tool_name: "Write",
        tool_input: { file_path: "/tmp/out.txt" },
        permission_mode: "manual",
      });
      // Any stdout would be read as a decision, and Claude would withdraw the request.
      expect(ran).toEqual({ code: 0, stdout: "" });
      expect((yield* fixture.regent.show(thread.id)).approvals).toHaveLength(1);
    }).pipe(Effect.scoped),
  );
});

describe("regent set", () => {
  it.effect("changes the model and Permission mode, live in a running Claude process", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = yield* fixture.regent.create();
      const process = yield* fixture.wake(thread.id);
      const set = yield* fixture.regent.set(thread.id, {
        model: "model-b",
        permissionMode: "manual",
      });
      expect(set).toMatchObject({
        thread: { model: "model-b", permissionMode: "manual" },
        changed: [
          { setting: "model", from: "model-a", to: "model-b" },
          { setting: "permissionMode", from: "auto", to: "manual" },
        ],
      });
      expect(set.note).toBeUndefined();
      yield* waitFor(() => process.settings.length === 1);
      expect(process.settings).toEqual([{ model: "model-b", permissionMode: "manual" }]);
      expect(yield* fixture.regent.show(thread.id)).toMatchObject({
        model: "model-b",
        permissionMode: "manual",
      });
      // Nothing changes when nothing differs.
      expect((yield* fixture.regent.set(thread.id, { model: "model-b" })).changed).toEqual([]);
      expect(yield* fixture.regent.set(thread.id, {})).toMatchObject({
        error: { code: "rejected" },
      });
    }).pipe(Effect.scoped),
  );

  it.effect("is refused from an agent's Adapter or hook", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = yield* fixture.regent.create();
      const agent = yield* connect(fixture.socketPath, { client: "adapter" });
      const reply = yield* agent.dispatch({
        commandId: nextId(),
        type: "thread.set",
        threadId: thread.id,
        payload: { permissionMode: "bypassPermissions" },
      });
      expect(reply).toMatchObject({ error: { code: "rejected" } });
      expect((yield* fixture.regent.show(thread.id)).permissionMode).toBe("auto");
    }).pipe(Effect.scoped),
  );

  it.effect("records a pi Thread's Permission mode without enforcing it, and restarts pi", () =>
    Effect.gen(function* () {
      const fixture = yield* setup({ harness: "pi", driver: { noLiveSettings: true } });
      const thread = yield* fixture.regent.create();
      const first = yield* fixture.wake(thread.id);
      yield* first.startTurn;
      yield* first.endTurn("completed", "Done.");
      yield* first.handled;
      const set = yield* fixture.regent.set(thread.id, {
        model: "model-b",
        permissionMode: "plan",
      });
      expect(set.note).toContain("does not enforce");
      // pi takes no settings live, so its idle process stops, and the next launch has them.
      yield* waitFor(() => first.exited);
      yield* fixture.regent.send(thread.id, "Again.");
      yield* waitFor(() => fixture.fake.processes.length === 2);
      expect(fixture.fake.latest.spec).toMatchObject({ model: "model-b", permissionMode: "plan" });
      // A Permission mode alone is only recorded: pi keeps running.
      const second = fixture.fake.latest;
      yield* second.startTurn;
      yield* second.endTurn("completed", "Done.");
      yield* fixture.regent.set(thread.id, { permissionMode: "manual" });
      yield* fixture.regent.send(thread.id, "Once more.");
      yield* waitFor(() => second.prompts.length === 2);
      expect(fixture.fake.processes).toHaveLength(2);
    }).pipe(Effect.scoped),
  );
});
