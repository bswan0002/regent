/**
 * Approvals (ticket #12), driven over the daemon socket as the CLI drives them. A fake Claude
 * driver plays `canUseTool`: it holds a tool call, reports it, and records the answer it gets.
 * The adapter plugin's real hook script reports turn ends.
 */
import { describe, expect, it } from "@effect/vitest";
import { watchFleet } from "./fleetProbe.ts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import type { ApprovalAnswer } from "../src/approvals/operations.ts";
import type { ThreadSet } from "../src/threads/operations.ts";
import type { PayloadOf } from "../src/engine/Operation.ts";
import { makeCli } from "./cliInProcess.ts";
import { eventsBy } from "./eventActors.ts";
import type { FakeDriverOptions, FakeProcess } from "./fakeDriver.ts";
import { connect, looseCommand, rejected, tempStateDir } from "./harness.ts";
import { runHookScript } from "./hookScript.ts";
import { makeWorld, nextCommandId } from "./world.ts";
import type { AttentionItemView } from "../src/attention/attention.ts";

const TEST_PATH = process.env["PATH"] ?? "";

const setup = (
  options: {
    readonly driver?: FakeDriverOptions;
    readonly harness?: "claude" | "codex" | "pi";
  } = {},
  stateDir?: string,
) =>
  Effect.gen(function* () {
    const harness = options.harness ?? "claude";
    const world = yield* makeWorld({
      projects: { alpha: `[defaults]\nharness = "${harness}"\nmodel = "model-a"\n` },
      ...(stateDir === undefined ? {} : { stateDir }),
      [harness]: options.driver ?? {},
      drivers: (fakes) => ({ [harness]: fakes[harness].driver }),
    });
    const fake = world[harness];
    const { dispatch, query: query_, notifier } = world;
    /** Queries, and the daemon commands no verb runs. Verbs run through `verbs` (#249). */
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
    };
    /** Wakes the Thread, so it has a process. */
    const wake = (threadId: string) => world.wake(fake, threadId, "Write the file.");
    /** Wakes the Thread and has its process ask for an approval; returns the approval's id. */
    const requestApproval = (threadId: string, requestId = "toolu_1") =>
      Effect.gen(function* () {
        const process =
          fake.processes.findLast(
            (each) => each.spec.threadId === threadId && each.exited === false,
          ) ?? (yield* wake(threadId));
        yield* process.requestApproval({
          requestId,
          tool: "Write",
          input: { file_path: "/tmp/out.txt", content: "hi" },
          title: "Claude wants to write out.txt",
        });
        yield* process.handled;
        yield* world.drain();
        const detail = yield* regent.show(threadId);
        // A tool call's input is the harness's own, so the view keeps it unknown.
        expect(detail.approvals.at(-1)!.input).toMatchObject({ file_path: "/tmp/out.txt" });
        return { process, approvalId: detail.approvals.at(-1)!.id };
      });
    return {
      world,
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
      stateDir: world.stateDir,
      cli: makeCli(world),
    };
  });

/** A second Thread, woken so it has a process, and the agent credentials its shell carries. */
const otherAgent = (fixture: Effect.Success<ReturnType<typeof setup>>) =>
  Effect.gen(function* () {
    const thread = (yield* fixture.verbs.human.create({ where: { project: "alpha" } })).thread;
    const process = yield* fixture.wake(thread.id);
    return {
      thread,
      from: {
        threadId: thread.id,
        token: process.spec.env["REGENT_TOKEN"]!,
        session: process.sessionRef,
      },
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

describe("an approval", () => {
  it.effect("is raised for a held tool call, blocks the Thread, and notifies the user", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = (yield* fixture.verbs.human.create({ where: { project: "alpha" } })).thread;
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

  it.effect("resumes the call with the user's approval, and clears its item", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = (yield* fixture.verbs.human.create({ where: { project: "alpha" } })).thread;
      const fleet = yield* watchFleet(fixture);
      const { process, approvalId } = yield* fixture.requestApproval(thread.id);
      yield* fleet.matches;
      const answered = yield* fixture.regent.answer(approvalId.toUpperCase(), {
        decision: "allow",
      });
      expect(answered).toMatchObject({
        approvalId,
        thread: `alpha:${thread.name}`,
        call: "Write: /tmp/out.txt",
        decision: "allow",
      });
      yield* fleet.matches;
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
      const thread = (yield* fixture.verbs.human.create({ where: { project: "alpha" } })).thread;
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

  it.effect("refuses an answer to an approval that is unknown or already answered", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = (yield* fixture.verbs.human.create({ where: { project: "alpha" } })).thread;
      const { approvalId } = yield* fixture.requestApproval(thread.id);
      expect(
        yield* rejected(
          fixture.dispatch("approval.answer", { approvalId, decision: "allow" }, "other"),
        ),
      ).toMatchObject({
        error: { code: "rejected", message: expect.stringContaining("No approval") },
      });
      yield* fixture.regent.answer(approvalId, { decision: "deny" });
      expect(
        yield* rejected(fixture.regent.answer(approvalId, { decision: "allow" })),
      ).toMatchObject({
        error: { code: "rejected", message: `Approval ${approvalId} is already denied.` },
      });
    }).pipe(Effect.scoped),
  );

  // ADR-0020: an agent answers an approval as the user does; a hook still may not (ADR-0015).
  it.effect("is answered from an agent's adapter connection, not only the CLI", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = (yield* fixture.verbs.human.create({ where: { project: "alpha" } })).thread;
      const { process, approvalId } = yield* fixture.requestApproval(thread.id);
      const agent = yield* connect(fixture.socketPath, { client: "adapter" });
      const reply = yield* agent.send({
        commandId: nextCommandId(),
        type: "approval.answer",
        threadId: thread.id,
        payload: { approvalId, decision: "allow" },
      });
      expect(reply).toMatchObject({ result: { approvalId, decision: "allow" } });
      yield* fixture.drain();
      expect(process.answers).toEqual([
        { requestId: "toolu_1", answer: { decision: "allow", scope: "once" } },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("from an agent records the agent and names it; the user's stays theirs", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = (yield* fixture.verbs.human.create({ where: { project: "alpha" } })).thread;
      const agent = yield* otherAgent(fixture);
      const first = yield* fixture.requestApproval(thread.id, "toolu_1");
      yield* fixture.regent.answer(first.approvalId, { decision: "allow", from: agent.from });
      const second = yield* fixture.requestApproval(thread.id, "toolu_2");
      yield* fixture.regent.answer(second.approvalId, {
        decision: "deny",
        reason: "Not that file.",
        from: agent.from,
      });
      const third = yield* fixture.requestApproval(thread.id, "toolu_3");
      yield* fixture.regent.answer(third.approvalId, { decision: "allow" });
      yield* fixture.drain();
      const resolutions = Object.fromEntries(
        openItems(yield* fixture.regent.attention(true), "approval-pending").map((item) => [
          item.summary.match(/approval ([0-9a-f]{8})/)![1],
          item.resolution,
        ]),
      );
      const name = `alpha:${agent.thread.name}`;
      expect(resolutions).toEqual({
        [first.approvalId]: `${name} approved it.`,
        [second.approvalId]: `${name} denied it.`,
        [third.approvalId]: "You approved it.",
      });
      expect(yield* eventsBy(fixture.stateDir, thread.id, "approval.answered")).toEqual([
        agent.thread.id,
        agent.thread.id,
        "human",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "from an agent's shell that cannot show its Thread runs, recorded as an unidentified agent (#771)",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setup();
        const thread = (yield* fixture.verbs.human.create({ where: { project: "alpha" } })).thread;
        const { approvalId } = yield* fixture.requestApproval(thread.id, "toolu_1");
        // pi without PI_SESSION_FILE: the agent's variables and no session.
        const env = { REGENT_THREAD: thread.id, REGENT_TOKEN: "k" };
        const approved = yield* fixture.cli.run(["approve", approvalId], { env });
        expect(approved.stderr).toBe("");
        expect(approved.code).toBe(0);
        yield* fixture.drain();
        expect(yield* eventsBy(fixture.stateDir, thread.id, "approval.answered")).toEqual([
          "agent:unidentified",
        ]);
        const item = openItems(yield* fixture.regent.attention(true), "approval-pending")[0];
        expect(item?.resolution).toBe("An unidentified agent approved it.");
        const archived = yield* fixture.cli.run(["archive", thread.id], { env });
        expect(archived.stderr).toBe("");
        yield* fixture.drain();
        expect(yield* eventsBy(fixture.stateDir, thread.id, "thread.archived")).toEqual([
          "agent:unidentified",
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect("refuses a request from a process that does not hold the lease", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = (yield* fixture.verbs.human.create({ where: { project: "alpha" } })).thread;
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

describe("an interrupt to a Thread blocked on an approval", () => {
  // ADR-0020: an agent may interrupt it, as it may answer the approval.
  it.effect("from an agent interrupts the turn, as the user's does", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = (yield* fixture.verbs.human.create({ where: { project: "alpha" } })).thread;
      const other = (yield* fixture.verbs.human.create({ where: { project: "alpha" } })).thread;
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
      expect(sent).toMatchObject({ outcome: "interrupt-requested" });
      yield* fixture.drain();
      expect(process.interrupts).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.effect("from the user cancels the approval, raising nothing and blocking nothing", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = (yield* fixture.verbs.human.create({ where: { project: "alpha" } })).thread;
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
    }).pipe(Effect.scoped),
  );
});

describe("an approval that can no longer be answered", () => {
  it.effect("expires at its turn's end, raises an item, and blocks continuation", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = (yield* fixture.verbs.human.create({ where: { project: "alpha" } })).thread;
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
      expect(
        yield* rejected(fixture.regent.answer(approvalId, { decision: "allow" })),
      ).toMatchObject({
        error: { message: expect.stringContaining("expired") },
      });

      // The user speaking to the Thread is the user acting.
      yield* fixture.verbs.human.send({ to: { ref: thread.id }, body: "Use another path." });
      expect(openItems(yield* fixture.regent.attention(), "approval-expired")).toEqual([]);
    }).pipe(Effect.scoped),
  );

  // Codex withdraws its approvals too, so the reason names no harness (#346).
  it.effect.each(["claude", "codex"] as const)(
    "expires when the %s harness withdraws the call",
    (harness) =>
      Effect.gen(function* () {
        const fixture = yield* setup({ harness });
        const thread = (yield* fixture.verbs.human.create({ where: { project: "alpha" } })).thread;
        const { process } = yield* fixture.requestApproval(thread.id);
        yield* process.withdrawApproval("toolu_1");
        yield* process.handled;
        yield* fixture.drain();
        const items = openItems(yield* fixture.regent.attention(), "approval-expired");
        expect(items).toHaveLength(1);
        expect(items[0]!.summary).toContain("the harness withdrew the request");
        expect(items[0]!.summary).not.toContain("Claude withdrew");
      }).pipe(Effect.scoped),
  );

  it.effect("expires when its process exits, and its cut turn is not continued", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = (yield* fixture.verbs.human.create({ where: { project: "alpha" } })).thread;
      const { process } = yield* fixture.requestApproval(thread.id);
      yield* hook(process, "UserPromptSubmit", { prompt_id: "p1", prompt: "Write the file." });
      yield* process.exit(1);
      yield* process.released;
      yield* fixture.drain();
      const items = yield* fixture.regent.attention();
      expect(openItems(items, "approval-expired")).toHaveLength(1);
      expect(items[0]!.summary).toContain("its headless process exited");
      // The tool call never ran, so continuation waits for the user.
      expect(fixture.fake.processes).toHaveLength(1);
      expect((yield* fixture.regent.show(thread.id)).turnState).toBe("cut-off");
    }).pipe(Effect.scoped),
  );

  it.effect("never expires once answered: the answer's delivery settles it", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = (yield* fixture.verbs.human.create({ where: { project: "alpha" } })).thread;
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
    }).pipe(Effect.scoped),
  );

  it.effect("expires when the user's answer finds its process no longer waiting", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = (yield* fixture.verbs.human.create({ where: { project: "alpha" } })).thread;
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

  it.effect("expires on a daemon restart that finds its process gone", () =>
    Effect.gen(function* () {
      const stateDir = yield* tempStateDir;
      const before = yield* Scope.fork(yield* Effect.scope, "sequential");
      const first = yield* setup({}, stateDir).pipe(Scope.provide(before));
      const { thread } = yield* first.verbs.human
        .create({ where: { project: "alpha" } })
        .pipe(Scope.provide(before));
      yield* first.requestApproval(thread.id).pipe(Scope.provide(before));
      yield* Scope.close(before, Exit.void);

      const after = yield* setup({}, stateDir);
      const detail = yield* after.regent.show(thread.id);
      expect(detail.approvals).toEqual([]);
      expect(openItems(yield* after.regent.attention(), "approval-pending")).toEqual([]);
      expect(openItems(yield* after.regent.attention(), "approval-expired")).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("expires in recovery after a crash, before the worker runs", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = (yield* fixture.verbs.human.create({ where: { project: "alpha" } })).thread;
      yield* fixture.requestApproval(thread.id);
      // What recovery dispatches for a Thread whose process the crash took.
      yield* fixture.dispatch(
        looseCommand("headless.recover"),
        { attachedAlive: false },
        thread.id,
      );
      const items = yield* fixture.regent.attention();
      expect(openItems(items, "approval-expired")[0]).toMatchObject({
        summary: expect.stringContaining("the daemon restarted"),
      });
    }).pipe(Effect.scoped),
  );

  it.effect("is cancelled with its Thread's archive", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = (yield* fixture.verbs.human.create({ where: { project: "alpha" } })).thread;
      yield* fixture.requestApproval(thread.id);
      yield* fixture.dispatch("thread.archive", {}, thread.id);
      yield* fixture.fake.latest.released;
      expect(fixture.fake.latest.exited).toBe(true);
      expect(yield* fixture.regent.attention()).toEqual([]);
    }).pipe(Effect.scoped),
  );
});

describe("requests for a person that are not approvals", () => {
  it.effect("become attention items showing what Claude asked", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = (yield* fixture.verbs.human.create({ where: { project: "alpha" } })).thread;
      const process = yield* fixture.wake(thread.id);
      yield* process.dialog("AskUserQuestion", "Which database?", "Which database? (sqlite / pg)");
      expect(yield* fixture.notifier.next).toMatchObject({
        kind: "dialog-cancelled",
        summary: expect.stringContaining("asked you a question: Which database?"),
      });
      yield* fixture.verbs.human.send({ to: { ref: thread.id }, body: "sqlite" });
      yield* process.dialog("ExitPlanMode", "a plan to review", "1. Do it.");
      const plan = yield* fixture.notifier.next;
      expect(plan.summary).toContain("proposed a plan");
      expect(plan.summary).toContain("1. Do it.");
      expect(plan.hint).toContain("regent set");
      yield* fixture.verbs.human.send({ to: { ref: thread.id }, body: "Go." });
      yield* process.dialog("MCP elicitation", "github: Sign in");
      expect((yield* fixture.notifier.next).summary).toContain("MCP server ask for your input");
    }).pipe(Effect.scoped),
  );

  it.effect("become attention items showing every question Codex asked", () =>
    Effect.gen(function* () {
      const fixture = yield* setup({ harness: "codex" });
      const thread = (yield* fixture.verbs.human.create({ where: { project: "alpha" } })).thread;
      const process = yield* fixture.wake(thread.id);
      yield* process.dialog(
        "item/tool/requestUserInput",
        "Which branch?",
        "Which branch?\nRun the tests?",
      );
      const { summary } = yield* fixture.notifier.next;
      expect(summary).toContain("asked you a question: Which branch?");
      expect(summary).toContain("Run the tests?");
    }).pipe(Effect.scoped),
  );
});

describe("the PermissionRequest hook", () => {
  it.effect("never answers, and records nothing, while the Thread runs headless", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = (yield* fixture.verbs.human.create({ where: { project: "alpha" } })).thread;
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
  it.effect("changes the model and permission mode, live in a running Claude process", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = (yield* fixture.verbs.human.create({ where: { project: "alpha" } })).thread;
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

  it.effect("records the agent that changed the settings, or the user", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = (yield* fixture.verbs.human.create({ where: { project: "alpha" } })).thread;
      const agent = yield* otherAgent(fixture);
      yield* fixture.regent.set(thread.id, { model: "model-b", from: agent.from });
      yield* fixture.regent.set(thread.id, { model: "model-c" });
      yield* fixture.drain();
      expect(yield* eventsBy(fixture.stateDir, thread.id, "thread.settings-changed")).toEqual([
        agent.thread.id,
        "human",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("records a pi Thread's permission mode without enforcing it, and restarts pi", () =>
    Effect.gen(function* () {
      const fixture = yield* setup({ harness: "pi", driver: { noLiveSettings: true } });
      const thread = (yield* fixture.verbs.human.create({ where: { project: "alpha" } })).thread;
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
      yield* fixture.verbs.human.send({ to: { ref: thread.id }, body: "Again." });
      yield* fixture.drain();
      expect(fixture.fake.processes).toHaveLength(2);
      expect(fixture.fake.latest.spec).toMatchObject({ model: "model-b", permissionMode: "plan" });
      // A permission mode alone is only recorded: pi keeps running.
      const second = fixture.fake.latest;
      yield* second.startTurn;
      yield* second.endTurn("completed", "Done.");
      yield* second.handled;
      yield* fixture.regent.set(thread.id, { permissionMode: "manual" });
      yield* fixture.verbs.human.send({ to: { ref: thread.id }, body: "Once more." });
      yield* fixture.drain();
      expect(second.prompts).toHaveLength(2);
      expect(fixture.fake.processes).toHaveLength(2);
    }).pipe(Effect.scoped),
  );

  it.effect("sets an effort live, and clears it back to the harness's default (#808)", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const thread = (yield* fixture.verbs.human.create({ where: { project: "alpha" } })).thread;
      expect(thread.effort).toBeNull();
      const process = yield* fixture.wake(thread.id);
      const set = yield* fixture.regent.set(thread.id, { effort: "high" });
      expect(set).toMatchObject({
        thread: { effort: "high" },
        changed: [{ setting: "effort", from: null, to: "high" }],
      });
      yield* fixture.drain();
      expect(process.settings).toEqual([{ effort: "high" }]);
      expect(yield* fixture.regent.show(thread.id)).toMatchObject({ effort: "high" });

      // Claude cannot clear it live, so the idle process stops and the next launch names none.
      yield* process.startTurn;
      yield* process.endTurn("completed", "Done.");
      yield* process.handled;
      const cleared = yield* fixture.regent.set(thread.id, { effort: null });
      expect(cleared).toMatchObject({
        thread: { effort: null },
        changed: [{ setting: "effort", from: "high", to: null }],
      });
      yield* fixture.drain();
      yield* process.released;
      expect(process.settings).toEqual([{ effort: "high" }]);
      expect(yield* fixture.regent.show(thread.id)).toMatchObject({ effort: null });
      yield* fixture.verbs.human.send({ to: { ref: thread.id }, body: "Again." });
      yield* fixture.drain();
      expect(fixture.fake.latest.spec.effort).toBeUndefined();
      // Clearing what is already clear changes nothing.
      expect((yield* fixture.regent.set(thread.id, { effort: null })).changed).toEqual([]);

      const typo = yield* rejected(fixture.regent.set(thread.id, { effort: "hgih" }));
      expect(typo.error.message).toBe(
        'The claude harness takes effort low, medium, high, xhigh, or max, not "hgih".',
      );
    }).pipe(Effect.scoped),
  );

  it.effect("restarts when idle for a cleared effort its driver cannot take live (#808)", () =>
    Effect.gen(function* () {
      const fixture = yield* setup({ harness: "pi", driver: { liveSettings: ["effort"] } });
      const thread = (yield* fixture.verbs.human.create({ where: { project: "alpha" } })).thread;
      const first = yield* fixture.wake(thread.id);
      yield* first.startTurn;
      yield* first.endTurn("completed", "Done.");
      yield* first.handled;
      // A new effort applies live: the process keeps running.
      yield* fixture.regent.set(thread.id, { effort: "high" });
      yield* fixture.drain();
      expect(first.settings).toEqual([{ effort: "high" }]);
      expect(first.exited).toBe(false);
      // A cleared one stops the idle process, and the next launch names none.
      yield* fixture.regent.set(thread.id, { effort: null });
      yield* fixture.drain();
      yield* first.released;
      expect(first.exited).toBe(true);
      yield* fixture.verbs.human.send({ to: { ref: thread.id }, body: "Again." });
      yield* fixture.drain();
      expect(fixture.fake.processes).toHaveLength(2);
      expect(fixture.fake.latest.spec.effort).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  it.effect("gives a driver with no live settings the new effort at its next launch", () =>
    Effect.gen(function* () {
      const fixture = yield* setup({ harness: "pi", driver: { noLiveSettings: true } });
      const thread = (yield* fixture.verbs.human.create({ where: { project: "alpha" } })).thread;
      const first = yield* fixture.wake(thread.id);
      yield* first.startTurn;
      yield* first.endTurn("completed", "Done.");
      yield* first.handled;
      yield* fixture.regent.set(thread.id, { effort: "minimal" });
      yield* fixture.drain();
      yield* first.released;
      yield* fixture.verbs.human.send({ to: { ref: thread.id }, body: "Again." });
      yield* fixture.drain();
      expect(fixture.fake.latest.spec.effort).toBe("minimal");
    }).pipe(Effect.scoped),
  );
});
