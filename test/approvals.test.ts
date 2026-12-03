/**
 * Approvals (ticket #12), driven over the Daemon socket as the CLI drives them. A fake Claude
 * Driver plays `canUseTool`: it holds a tool call, reports it, and records the answer it gets.
 * The Adapter plugin's real hook script reports turn ends.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import { APPROVAL_ANSWER, type ApprovalAnswer } from "../src/approvals/operations.ts";
import { WORKSPACE_REMOVE } from "../src/workspaces/workspaces.ts";
import { THREAD_SET, type ThreadSet } from "../src/threads/operations.ts";
import { WAKE_BUDGET_RESET } from "../src/headless/operations.ts";
import { type PayloadOf, queryOperation } from "../src/engine/Operation.ts";
import { catalogue } from "./catalogue.ts";
import { continuationBlocked, supersedeApprovals } from "../src/approvals/approvals.ts";
import { command, type ModuleFactory, query, stage } from "../src/engine/Module.ts";
import type { FakeDriverOptions, FakeProcess } from "./fakeDriver.ts";
import { connect, looseCommand, rejected, tempStateDir } from "./harness.ts";
import { runHookScript } from "./hookScript.ts";
import { makeWorld, nextCommandId } from "./world.ts";
import type { AttentionItemView } from "../src/attention/attention.ts";

const TEST_PATH = process.env["PATH"] ?? "";

/**
 * Plays Attach's decider (#10), which supersedes a pending Approval in its own transaction, and
 * reads whether Continuation is blocked, as crash recovery's (#13) will.
 */
const ContinuationBlocked = queryOperation("probe.continuation-blocked", {
  input: Schema.Struct({ threadId: Schema.String }),
  result: Schema.Boolean,
});

const attachProbe: ModuleFactory = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return {
    name: "attach-probe",
    commands: {
      "probe.attach": command(Schema.Struct({}), ({ threadId }) =>
        supersedeApprovals(sql, threadId!).pipe(Effect.flatMap(stage), Effect.as({})),
      ),
    },
    queries: {
      "probe.continuation-blocked": query(ContinuationBlocked, ({ threadId }) =>
        continuationBlocked(sql, threadId),
      ),
    },
  };
});

const setup = (
  options: { readonly driver?: FakeDriverOptions; readonly harness?: "claude" | "pi" } = {},
  stateDir?: string,
) =>
  Effect.gen(function* () {
    const harness = options.harness ?? "claude";
    const world = yield* makeWorld({
      projects: { alpha: `[defaults]\nharness = "${harness}"\nmodel = "model-a"\n` },
      ...(stateDir === undefined ? {} : { stateDir }),
      [harness]: options.driver ?? {},
      drivers: (fakes) => ({ [harness]: fakes[harness].driver }),
      probes: [attachProbe],
    });
    const fake = world[harness];
    const { dispatch, query: query_, notifier } = world;
    /** Queries, and the Daemon commands no verb runs. Verbs run through `verbs` (#249). */
    const regent = {
      show: world.regent.show,
      attention: world.regent.attention,
      /** As `regent approve` and `regent deny` do: find the Thread, then answer on it. */
      answer: (approvalId: string, payload: Omit<PayloadOf<typeof ApprovalAnswer>, "approvalId">) =>
        Effect.gen(function* () {
          const approval = yield* query_("approval.get", { approvalId });
          return yield* dispatch("approval.answer", { approvalId, ...payload }, approval.threadId);
        }),
      set: (threadId: string, payload: PayloadOf<typeof ThreadSet>) =>
        dispatch("thread.set", payload, threadId),
      continuationBlocked: (threadId: string) => query_(ContinuationBlocked, { threadId }),
    };
    /** Wakes the Thread, so it has a process. */
    const wake = (threadId: string) => world.wake(fake, threadId, "Write the file.");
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
        yield* process.handled;
        yield* world.drain();
        const detail = yield* regent.show(threadId);
        // A tool call's input is the Harness's own, so the view keeps it unknown.
        expect(detail.approvals.at(-1)!.input).toMatchObject({ file_path: "/tmp/out.txt" });
        return { process, approvalId: detail.approvals.at(-1)!.id };
      });
    return {
      fake,
      notifier,
      regent,
      verbs: world.verbs,
      drain: world.drain,
      dispatch,
      tryDispatch: world.tryDispatch,
      wake,
      requestApproval,
      socketPath: world.socketPath,
      configDir: world.configDir,
    };
  });

/** Runs the plugin's hook script as Claude Code would; returns its exit code and stdout. */
const runHook = (
  event: string,
  input: Record<string, unknown>,
  env: Readonly<Record<string, string>>,
) => runHookScript(event, JSON.stringify(input), { PATH: TEST_PATH, ...env });

const hook = (process: FakeProcess, event: string, input: Record<string, unknown> = {}) =>
  runHook(
    event,
    { session_id: process.sessionRef, hook_event_name: event, ...input },
    process.spec.env,
  );

const openItems = (items: ReadonlyArray<AttentionItemView>, kind: string) =>
  items.filter((item) => item.kind === kind);

describe("an Approval", () => {
  it.effect("is raised for a held tool call, blocks the Thread, and notifies Ben", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = (yield* fixture.verbs.ben.create({ where: { project: "alpha" } })).thread;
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
      const thread = (yield* fixture.verbs.ben.create({ where: { project: "alpha" } })).thread;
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
      yield* fixture.drain();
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
      const thread = (yield* fixture.verbs.ben.create({ where: { project: "alpha" } })).thread;
      const first = yield* fixture.requestApproval(thread.id, "toolu_1");
      yield* fixture.regent.answer(first.approvalId, { decision: "allow", scope: "session" });
      const second = yield* fixture.requestApproval(thread.id, "toolu_2");
      yield* fixture.regent.answer(second.approvalId, {
        decision: "deny",
        reason: "Not that file.",
      });
      yield* fixture.drain();
      expect(first.process.answers).toEqual([
        { requestId: "toolu_1", answer: { decision: "allow", scope: "session" } },
        { requestId: "toolu_2", answer: { decision: "deny", reason: "Not that file." } },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses an answer to an Approval that is unknown or already answered", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = (yield* fixture.verbs.ben.create({ where: { project: "alpha" } })).thread;
      const { approvalId } = yield* fixture.requestApproval(thread.id);
      expect(
        yield* rejected(
          fixture.dispatch("approval.answer", { approvalId, decision: "allow" }, "other"),
        ),
      ).toMatchObject({
        error: { code: "rejected", message: expect.stringContaining("No Approval") },
      });
      yield* fixture.regent.answer(approvalId, { decision: "deny" });
      expect(
        yield* rejected(fixture.regent.answer(approvalId, { decision: "allow" })),
      ).toMatchObject({
        error: { code: "rejected", message: `Approval ${approvalId} is already denied.` },
      });
    }).pipe(Effect.scoped),
  );

  it.effect("is answered only from the CLI, never by an agent's Adapter or hook", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = (yield* fixture.verbs.ben.create({ where: { project: "alpha" } })).thread;
      const { process, approvalId } = yield* fixture.requestApproval(thread.id);
      for (const client of ["adapter", "hook"] as const) {
        const agent = yield* connect(fixture.socketPath, { client });
        const reply = yield* agent.send({
          commandId: nextCommandId(),
          type: "approval.answer",
          threadId: thread.id,
          payload: { approvalId, decision: "allow" },
        });
        expect(reply).toMatchObject({
          error: { code: "rejected", message: expect.stringContaining("Only the human") },
        });
      }
      expect(process.answers).toEqual([]);
      expect((yield* fixture.regent.show(thread.id)).turnState).toBe("blocked-on-approval");
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a request from a process that does not hold the Lease", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = (yield* fixture.verbs.ben.create({ where: { project: "alpha" } })).thread;
      yield* fixture.wake(thread.id);
      const reply = yield* fixture.tryDispatch(
        looseCommand("approval.request"),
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
  it("name the Approval answer, regent set, regent budget --reset, and regent workspace rm", () => {
    const benOnly = catalogue.operations.filter((op) => op.kind === "command" && op.benOnly);
    expect(benOnly.map((op) => op.name).toSorted()).toEqual(
      [APPROVAL_ANSWER, THREAD_SET, WAKE_BUDGET_RESET, WORKSPACE_REMOVE].toSorted(),
    );
  });
});

describe("an interrupt to a Thread blocked on an Approval", () => {
  it.effect("from an agent queues instead, so the agent cannot withdraw Ben's call", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = (yield* fixture.verbs.ben.create({ where: { project: "alpha" } })).thread;
      const other = (yield* fixture.verbs.ben.create({ where: { project: "alpha" } })).thread;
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
            token: otherProcess.spec.env["REGENT_TOKEN"]!,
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
      const thread = (yield* fixture.verbs.ben.create({ where: { project: "alpha" } })).thread;
      const { process } = yield* fixture.requestApproval(thread.id);
      yield* hook(process, "UserPromptSubmit", { prompt_id: "p1", prompt: "Write the file." });
      const sent = yield* fixture.dispatch(
        "message.send",
        { body: "Stop.", deliveryMode: "interrupt" },
        thread.id,
      );
      expect(sent).toMatchObject({ outcome: "interrupt-requested" });
      yield* fixture.drain();
      expect(process.interrupts).toBe(1);
      yield* process.withdrawApproval("toolu_1");
      yield* process.handled;
      yield* hook(process, "Stop", { prompt_id: "p1", last_assistant_message: "Stopped." });
      yield* fixture.drain();
      expect((yield* fixture.regent.show(thread.id)).turnState).not.toBe("blocked-on-approval");
      expect(yield* fixture.regent.attention()).toEqual([]);
      expect(yield* fixture.regent.continuationBlocked(thread.id)).toBe(false);
    }).pipe(Effect.scoped),
  );
});

describe("an Approval that can no longer be answered", () => {
  it.effect("expires at its turn's end, raises an item, and blocks Continuation", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = (yield* fixture.verbs.ben.create({ where: { project: "alpha" } })).thread;
      const { process, approvalId } = yield* fixture.requestApproval(thread.id);
      yield* hook(process, "UserPromptSubmit", { prompt_id: "p1", prompt: "Write the file." });
      yield* hook(process, "Stop", { prompt_id: "p1", last_assistant_message: "Gave up." });
      yield* fixture.drain();
      const items = yield* fixture.regent.attention();
      expect(openItems(items, "approval-expired")).toHaveLength(1);
      expect(openItems(items, "approval-pending")).toEqual([]);
      expect(openItems(items, "approval-expired")[0]).toMatchObject({
        summary: expect.stringContaining("its turn ended"),
      });
      expect(yield* fixture.regent.continuationBlocked(thread.id)).toBe(true);
      expect(
        yield* rejected(fixture.regent.answer(approvalId, { decision: "allow" })),
      ).toMatchObject({
        error: { message: expect.stringContaining("expired") },
      });

      // Ben speaking to the Thread is Ben acting.
      yield* fixture.verbs.ben.send({ to: { ref: thread.id }, body: "Use another path." });
      expect(openItems(yield* fixture.regent.attention(), "approval-expired")).toEqual([]);
      expect(yield* fixture.regent.continuationBlocked(thread.id)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("expires when the Harness withdraws the call", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = (yield* fixture.verbs.ben.create({ where: { project: "alpha" } })).thread;
      const { process } = yield* fixture.requestApproval(thread.id);
      yield* process.withdrawApproval("toolu_1");
      yield* process.handled;
      yield* fixture.drain();
      const items = yield* fixture.regent.attention();
      expect(openItems(items, "approval-expired")).toHaveLength(1);
      expect(items[0]!.summary).toContain("Claude withdrew the request");
      expect(yield* fixture.regent.continuationBlocked(thread.id)).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("expires when its process exits", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = (yield* fixture.verbs.ben.create({ where: { project: "alpha" } })).thread;
      const { process } = yield* fixture.requestApproval(thread.id);
      yield* process.exit(1);
      yield* process.released;
      yield* fixture.drain();
      const items = yield* fixture.regent.attention();
      expect(openItems(items, "approval-expired")).toHaveLength(1);
      expect(items[0]!.summary).toContain("its Headless process exited");
      expect((yield* fixture.regent.show(thread.id)).turnState).not.toBe("blocked-on-approval");
    }).pipe(Effect.scoped),
  );

  it.effect("never expires once answered: the answer's delivery settles it", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = (yield* fixture.verbs.ben.create({ where: { project: "alpha" } })).thread;
      const { process, approvalId } = yield* fixture.requestApproval(thread.id);
      yield* hook(process, "UserPromptSubmit", { prompt_id: "p1", prompt: "Write the file." });
      // The turn ends as soon as the answer is recorded, whether or not its delivery ran yet.
      yield* fixture.regent.answer(approvalId, { decision: "allow" });
      yield* hook(process, "Stop", { prompt_id: "p1", last_assistant_message: "Wrote it." });
      yield* fixture.drain();
      expect(process.answers).toHaveLength(1);
      // The turn was open before the Stop hook, so idle comes from its end.
      expect((yield* fixture.regent.show(thread.id)).turnState).toBe("idle");
      expect(yield* fixture.regent.attention()).toEqual([]);
      expect(yield* fixture.regent.continuationBlocked(thread.id)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("expires when Ben's answer finds its process no longer waiting", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = (yield* fixture.verbs.ben.create({ where: { project: "alpha" } })).thread;
      const { process, approvalId } = yield* fixture.requestApproval(thread.id);
      process.forgetApproval("toolu_1");
      yield* fixture.regent.answer(approvalId, { decision: "allow" });
      yield* fixture.drain();
      const items = yield* fixture.regent.attention();
      expect(openItems(items, "approval-expired")).toHaveLength(1);
      expect(items[0]!.summary).toContain("gone before your answer reached it");
      expect(process.answers).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("expires on a Daemon restart that finds its process gone", () =>
    Effect.gen(function* () {
      const stateDir = yield* tempStateDir;
      const before = yield* Scope.fork(yield* Effect.scope, "sequential");
      const first = yield* setup({}, stateDir).pipe(Scope.provide(before));
      const { thread } = yield* first.verbs.ben
        .create({ where: { project: "alpha" } })
        .pipe(Scope.provide(before));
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
      const thread = (yield* fixture.verbs.ben.create({ where: { project: "alpha" } })).thread;
      yield* fixture.requestApproval(thread.id);
      // What recovery dispatches for a Thread whose process the crash took.
      yield* fixture.dispatch(
        looseCommand("headless.recover"),
        { attachedAlive: false },
        thread.id,
      );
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
      const thread = (yield* fixture.verbs.ben.create({ where: { project: "alpha" } })).thread;
      yield* fixture.requestApproval(thread.id);
      yield* fixture.dispatch("thread.archive", {}, thread.id);
      yield* fixture.fake.latest.released;
      expect(fixture.fake.latest.exited).toBe(true);
      expect(yield* fixture.regent.attention()).toEqual([]);
      expect(yield* fixture.regent.continuationBlocked(thread.id)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("is superseded by Attach, and the call's withdrawal then changes nothing", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = (yield* fixture.verbs.ben.create({ where: { project: "alpha" } })).thread;
      const { process, approvalId } = yield* fixture.requestApproval(thread.id);
      yield* fixture.dispatch(looseCommand("probe.attach"), {}, thread.id);
      yield* process.withdrawApproval("toolu_1");
      yield* process.exit(0);
      yield* process.released;
      expect((yield* fixture.regent.show(thread.id)).lease).toBeNull();
      expect(yield* fixture.regent.attention()).toEqual([]);
      expect(yield* fixture.regent.continuationBlocked(thread.id)).toBe(false);
      expect(
        yield* rejected(fixture.regent.answer(approvalId, { decision: "allow" })),
      ).toMatchObject({
        error: { message: expect.stringContaining("superseded") },
      });
    }).pipe(Effect.scoped),
  );
});

describe("requests for a person that are not Approvals", () => {
  it.effect("become Attention items showing what Claude asked", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = (yield* fixture.verbs.ben.create({ where: { project: "alpha" } })).thread;
      const process = yield* fixture.wake(thread.id);
      yield* process.dialog("AskUserQuestion", "Which database?", "Which database? (sqlite / pg)");
      expect(yield* fixture.notifier.next).toMatchObject({
        kind: "dialog-cancelled",
        summary: expect.stringContaining("asked you a question: Which database?"),
      });
      yield* fixture.verbs.ben.send({ to: { ref: thread.id }, body: "sqlite" });
      yield* process.dialog("ExitPlanMode", "a plan to review", "1. Do it.");
      const plan = yield* fixture.notifier.next;
      expect(plan.summary).toContain("proposed a plan");
      expect(plan.summary).toContain("1. Do it.");
      expect(plan.hint).toContain("regent set");
      yield* fixture.verbs.ben.send({ to: { ref: thread.id }, body: "Go." });
      yield* process.dialog("MCP elicitation", "github: Sign in");
      expect((yield* fixture.notifier.next).summary).toContain("MCP server ask for your input");
    }).pipe(Effect.scoped),
  );
});

describe("the PermissionRequest hook", () => {
  it.effect("never answers, and records nothing, while the Thread runs Headless", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = (yield* fixture.verbs.ben.create({ where: { project: "alpha" } })).thread;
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
      const thread = (yield* fixture.verbs.ben.create({ where: { project: "alpha" } })).thread;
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
      yield* fixture.drain();
      expect(process.settings).toEqual([{ model: "model-b", permissionMode: "manual" }]);
      expect(yield* fixture.regent.show(thread.id)).toMatchObject({
        model: "model-b",
        permissionMode: "manual",
      });
      // Nothing changes when nothing differs.
      expect((yield* fixture.regent.set(thread.id, { model: "model-b" })).changed).toEqual([]);
      expect(yield* rejected(fixture.regent.set(thread.id, {}))).toMatchObject({
        error: { code: "rejected" },
      });
    }).pipe(Effect.scoped),
  );

  it.effect("is refused from an agent's Adapter or hook", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = (yield* fixture.verbs.ben.create({ where: { project: "alpha" } })).thread;
      const agent = yield* connect(fixture.socketPath, { client: "adapter" });
      const reply = yield* agent.send({
        commandId: nextCommandId(),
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
      const thread = (yield* fixture.verbs.ben.create({ where: { project: "alpha" } })).thread;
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
      yield* first.released;
      expect(first.exited).toBe(true);
      yield* fixture.verbs.ben.send({ to: { ref: thread.id }, body: "Again." });
      yield* fixture.drain();
      expect(fixture.fake.processes).toHaveLength(2);
      expect(fixture.fake.latest.spec).toMatchObject({ model: "model-b", permissionMode: "plan" });
      // A Permission mode alone is only recorded: pi keeps running.
      const second = fixture.fake.latest;
      yield* second.startTurn;
      yield* second.endTurn("completed", "Done.");
      yield* second.handled;
      yield* fixture.regent.set(thread.id, { permissionMode: "manual" });
      yield* fixture.verbs.ben.send({ to: { ref: thread.id }, body: "Once more." });
      yield* fixture.drain();
      expect(second.prompts).toHaveLength(2);
      expect(fixture.fake.processes).toHaveLength(2);
    }).pipe(Effect.scoped),
  );
});
