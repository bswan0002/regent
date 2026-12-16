/**
 * What only the OpenCode driver does, against a scripted server (`scriptedOpenCode.ts`) that
 * answers OpenCode 2's HTTP API and sends its events in-process. The lifecycle every driver
 * shares is in the driver contract table (`driverContract.test.ts`); the process, its password
 * and its event stream are in `openCodeServer.test.ts`.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { ASK_REDIRECT, type StartSpec } from "../src/headless/Driver.ts";
import { buildAttachArgs, serverConfig } from "../src/opencode/launch.ts";
import {
  newSessionId,
  OPENCODE_SESSION_VARIABLE,
  openCodePromptRef,
} from "../src/opencode/OpenCodeDriver.ts";
import { openCodeFailure } from "../src/opencode/failure.ts";
import {
  formatOpenCodeModel,
  openCodePermissions,
  parseOpenCodeModel,
} from "../src/opencode/policy.ts";
import { delivering, selecting, watchEvents } from "./driverContract.ts";
import { OPENCODE_ENV, scriptOpenCode } from "./scriptedOpenCode.ts";

const start = (spec: Partial<StartSpec> = {}) =>
  Effect.gen(function* () {
    const opencode = yield* scriptOpenCode;
    const process = yield* opencode.start({
      label: "alpha:one",
      model: "openai/gpt-6-luna",
      effort: "high",
      permissionMode: "auto",
      ...spec,
    });
    const events = yield* watchEvents(process);
    return { opencode, server: opencode.server, process, events };
  });

/** Starts a turn on a prompt: its execution starts and the model reads it. */
const runningTurn = (text = "Work.") =>
  Effect.gen(function* () {
    const setup = yield* start();
    const sent = yield* setup.process.prompt(delivering(text));
    yield* setup.opencode.harness.beginTurn;
    yield* setup.events.next("turn-started");
    return { ...setup, sent };
  });

describe("the OpenCode driver", () => {
  it.effect("opens a session of its own naming, with regent's model, rules and instructions", () =>
    Effect.gen(function* () {
      const { server, process } = yield* start();
      expect(process.sessionRef).toMatch(/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
      expect(server.options.cwd).toBe("/scripted/cwd");
      expect(server.requests("POST /api/session")[0]?.body).toEqual({
        id: process.sessionRef,
        location: { directory: "/scripted/cwd" },
        title: "regent alpha:one",
        model: { providerID: "openai", id: "gpt-6-luna", variant: "high" },
        permissions: openCodePermissions("auto"),
      });
      // regent's instructions are a session entry OpenCode keeps through compaction.
      const instructions = server.requests(
        "PUT /api/experimental/session/:id/instructions/entries/regent",
      );
      expect(instructions[0]?.body?.["value"]).toContain("regent_ask");
      // The agent's shells name the session, and a nested opencode gets no regent config.
      expect(server.requests("PUT /api/session/:id/environment")[0]?.body).toEqual({
        variables: {
          [OPENCODE_SESSION_VARIABLE]: process.sessionRef,
          OPENCODE_CONFIG_CONTENT: "{}",
        },
      });
      // A TUI joins the same server, with its password in the URL.
      expect(process.attachEndpoint).toBe("http://opencode:scripted-password@127.0.0.1:4096");
    }).pipe(Effect.scoped),
  );

  it.effect("adds what a TUI's first prompt would open with to the entry (#851)", () =>
    Effect.gen(function* () {
      const { server } = yield* start({ seed: "The brief." });
      const entries = server.requests(
        "PUT /api/experimental/session/:id/instructions/entries/regent",
      );
      expect(entries[0]?.body?.["value"]).toMatch(/regent_ask[^]*The brief\.$/);
    }).pipe(Effect.scoped),
  );

  it.effect("adds the role's instructions to regent's, in the session's entry (#844)", () =>
    Effect.gen(function* () {
      const roleInstructions = '<regent-role name="lead">\nLead.\n</regent-role>';
      const { server } = yield* start({ roleInstructions });
      const entries = server.requests(
        "PUT /api/experimental/session/:id/instructions/entries/regent",
      );
      expect(entries[0]?.body?.["value"]).toMatch(/regent_ask[^]*<regent-role name="lead">/);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "puts an edited role in the session's entry, keeping the seed, only when it changed (#848)",
    () =>
      Effect.gen(function* () {
        const before = '<regent-role name="lead">\nLead.\n</regent-role>';
        const after = '<regent-role name="lead">\nLead, edited.\n</regent-role>';
        const { server, process } = yield* start({ roleInstructions: before, seed: "The brief." });
        const entries = () =>
          server.requests("PUT /api/experimental/session/:id/instructions/entries/regent");
        yield* process.setRoleInstructions!(before);
        expect(entries()).toHaveLength(1);
        yield* process.setRoleInstructions!(after);
        expect(entries()).toHaveLength(2);
        const value = entries()[1]?.body?.["value"];
        expect(value).toMatch(/regent_ask[^]*Lead, edited\.[^]*The brief\.$/);
        expect(value).not.toContain("Lead.\n");
        // A role whose instructions were removed leaves regent's own.
        yield* process.setRoleInstructions!(undefined);
        expect(entries()[2]?.body?.["value"]).not.toContain("<regent-role");
      }).pipe(Effect.scoped),
  );

  it.effect("gives the server regent's MCP server, naming the Thread and its session", () =>
    Effect.gen(function* () {
      const { server, process } = yield* start({
        env: { OPENCODE_CONFIG_CONTENT: '{"theme":"tokyonight","mcp":{"servers":{"x":{}}}}' },
      });
      const config = JSON.parse(server.options.config);
      expect(config).toEqual({
        theme: "tokyonight",
        mcp: {
          servers: {
            x: {},
            regent: {
              type: "local",
              command: ["/usr/bin/true", "adapter"],
              environment: {
                ...OPENCODE_ENV,
                REGENT_HEADLESS: "1",
                [OPENCODE_SESSION_VARIABLE]: process.sessionRef,
              },
            },
          },
        },
      });
      // A nested opencode in the agent's shells gets the role's config without regent's.
      expect(
        server.requests("PUT /api/session/:id/environment")[0]?.body?.["variables"]
          .OPENCODE_CONFIG_CONTENT,
      ).toBe('{"theme":"tokyonight","mcp":{"servers":{"x":{}}}}');
    }).pipe(Effect.scoped),
  );

  it.effect("gives the adapter the compile cache's variables (#931)", () =>
    Effect.gen(function* () {
      const cache = {
        XDG_CACHE_HOME: "/scripted/cache",
        TMPDIR: "/scripted/tmp",
        NODE_DISABLE_COMPILE_CACHE: "1",
      };
      const { server, process } = yield* start({ env: { ...cache, UNRELATED: "x" } });
      expect(JSON.parse(server.options.config).mcp.servers.regent.environment).toEqual({
        ...OPENCODE_ENV,
        ...cache,
        REGENT_HEADLESS: "1",
        [OPENCODE_SESSION_VARIABLE]: process.sessionRef,
      });
    }).pipe(Effect.scoped),
  );

  it.effect("refuses to start on a model OpenCode cannot name, or a role config not JSON", () =>
    Effect.gen(function* () {
      const opencode = yield* scriptOpenCode;
      expect(yield* Effect.flip(opencode.start({ model: "openai/" }))).toMatchObject({
        _tag: "DriverError",
        detail: expect.stringContaining("provider/model"),
      });
      expect(
        yield* Effect.flip(opencode.start({ env: { OPENCODE_CONFIG_CONTENT: "[1]" } })),
      ).toMatchObject({ _tag: "DriverError", detail: expect.stringContaining("JSON object") });
      expect(opencode.servers.started).toHaveLength(0);
    }).pipe(Effect.scoped),
  );

  it.effect("resumes a session with regent's model and rules for this launch", () =>
    Effect.gen(function* () {
      const opencode = yield* scriptOpenCode;
      yield* opencode.seedSession(opencode.sessionRef);
      yield* opencode.start({
        sessionRef: opencode.sessionRef,
        mustResume: true,
        model: "anthropic/claude-sonnet-5-5",
        permissionMode: "plan",
      });
      const server = opencode.server;
      expect(server.requests("POST /api/session")).toHaveLength(0);
      expect(server.requests("POST /api/session/:id/model")[0]?.body).toEqual({
        model: { providerID: "anthropic", id: "claude-sonnet-5-5" },
      });
      expect(server.requests("PATCH /api/session/:id")[0]?.body).toEqual({
        permissions: openCodePermissions("plan"),
      });
    }).pipe(Effect.scoped),
  );

  it.effect("opens a new session under a lost one's id when it need not resume", () =>
    Effect.gen(function* () {
      const opencode = yield* scriptOpenCode;
      const process = yield* opencode.start({ sessionRef: opencode.sessionRef });
      expect(process.sessionRef).toBe(opencode.sessionRef);
      expect(opencode.server.requests("POST /api/session")[0]?.body?.["id"]).toBe(
        opencode.sessionRef,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("sends a prompt to an idle session as steer, and one behind a turn as queue", () =>
    Effect.gen(function* () {
      const { server, process, sent } = yield* runningTurn();
      const queued = yield* process.prompt(delivering("Next."));
      expect(queued.disposition).toBe("queued");
      const prompts = server
        .requests("POST /api/session/:id/prompt")
        .map((request) => request.body);
      expect(prompts).toEqual([
        { text: "Work.", delivery: "steer", metadata: { regent: sent.ref } },
        { text: "Next.", delivery: "queue", metadata: { regent: queued.ref } },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("loads every selected skill beside the text, started, steered and queued", () =>
    Effect.gen(function* () {
      const { opencode, server, process, events } = yield* start();
      opencode.servers.home.skills.push("review", "tdd");
      const recorded: Array<string> = [];
      const asking = () => ({
        ...selecting("Use @tdd, then @review it with @tdd", "tdd", "review", "tdd"),
        handOver: (sent: string) => Effect.sync(() => void recorded.push(sent)),
      });
      const started = yield* process.prompt(asking());
      yield* opencode.harness.beginTurn;
      yield* events.next("turn-started");
      const steered = yield* process.steer(asking());
      const queued = yield* process.prompt(asking());
      const text =
        "Use `tdd`, then `review` it with `tdd`\n\n[regent: `tdd`, `review` above are skills of yours that the author of this Message selected. They are loaded already, so don't load them again. Use each one where the Message names it, in the Message's order.]";
      const sent = { text, skills: [{ id: "tdd" }, { id: "review" }] };
      expect(
        server.requests("POST /api/session/:id/prompt").map((request) => request.body),
      ).toEqual([
        { ...sent, delivery: "steer", metadata: { regent: started.ref } },
        { ...sent, delivery: "steer", metadata: { regent: steered.ref } },
        { ...sent, delivery: "queue", metadata: { regent: queued.ref } },
      ]);
      expect(recorded).toEqual([text, text, text]);
    }).pipe(Effect.scoped),
  );

  it.effect("does not send as text a prompt whose skill OpenCode then refuses", () =>
    Effect.gen(function* () {
      const { opencode, server, process } = yield* start();
      opencode.servers.home.skills.push("review");
      const route = "POST /api/session/:id/prompt";
      server.answerNext([route], () => ({ status: 404, body: { name: "SkillNotFoundError" } }));
      const refused = yield* Effect.flip(process.prompt(selecting("@review it", "review")));
      expect(refused._tag).toBe("InputRefused");
      expect(server.requests(route)).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("waits for a new server to list its skills, then sends all as text without one", () =>
    Effect.gen(function* () {
      const { opencode, server, process } = yield* start();
      const late = yield* process
        .prompt(selecting("@review it", "review"))
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("300 millis");
      expect(server.requests("POST /api/session/:id/prompt")).toEqual([]);
      opencode.servers.home.skills.push("review");
      yield* TestClock.adjust("100 millis");
      yield* Fiber.join(late);
      const lacking = selecting("@review, then @nope", "review", "nope");
      const asText = yield* process
        .prompt(lacking)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("2 seconds");
      yield* Fiber.join(asText);
      const [first, second] = server
        .requests("POST /api/session/:id/prompt")
        .map((request) => request.body);
      expect(first).toMatchObject({ skills: [{ id: "review" }] });
      expect(second).toMatchObject({ text: lacking.text });
      expect(second).not.toHaveProperty("skills");
    }).pipe(Effect.scoped),
  );

  it.effect("reports the model each step runs, once per change", () =>
    Effect.gen(function* () {
      const { server, events } = yield* start();
      expect(yield* events.next("model-reported")).toEqual({
        type: "model-reported",
        model: "openai/gpt-6-luna",
      });
      yield* server.emitSession("session.step.started", {
        model: { providerID: "openai", id: "gpt-6-luna", variant: "high" },
      });
      yield* server.emitSession("session.step.started", {
        model: { providerID: "opencode", id: "muse-ember-1.1-free" },
      });
      expect(yield* events.next("model-reported")).toEqual({
        type: "model-reported",
        model: "opencode/muse-ember-1.1-free",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("reports the server's default model for a session that names none", () =>
    Effect.gen(function* () {
      const opencode = yield* scriptOpenCode;
      yield* opencode.defaultModel("openai/gpt-6-luna");
      const process = yield* opencode.start({ model: undefined });
      const events = yield* watchEvents(process);
      expect(opencode.server.requests("POST /api/session")[0]?.body).not.toHaveProperty("model");
      expect(yield* events.next("model-reported")).toEqual({
        type: "model-reported",
        model: "openai/gpt-6-luna",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("streams the main execution's text and takes the complete value at each ordinal", () =>
    Effect.gen(function* () {
      const { server, process, events } = yield* start();
      yield* process.setTuiAttached!(true);
      yield* server.userPrompt("Check.");
      const part = { assistantMessageID: "message-1", ordinal: 0 };
      yield* server.emitSession("session.text.delta", { ...part, delta: "idle" });
      yield* server.startExecution;
      expect(yield* events.next("turn-started")).toEqual({ type: "turn-started", byHuman: true });
      yield* server.emit("session.created", { sessionID: "child", parentID: server.sessionId() });
      yield* server.emit("session.text.delta", { ...part, sessionID: "child", delta: "private" });
      yield* server.emitSession("session.text.delta", { ...part, ordinal: -1, delta: "invalid" });
      yield* server.emitSession("session.reasoning.delta", { ...part, delta: "private" });
      yield* server.emitSession("session.tool.input.delta", { ...part, delta: "private" });
      yield* server.emitSession("session.text.delta", { ...part, delta: "one" });
      expect(yield* events.next("text-delta")).toEqual({
        type: "text-delta",
        nativeId: "message-1:0",
        text: "one",
      });
      yield* server.emitSession("session.text.ended", { ...part, text: "one!" });
      yield* server.emitSession("session.text.delta", { ...part, ordinal: 1, delta: "two" });
      yield* server.emitSession("session.text.ended", { ...part, ordinal: 1, text: "two." });
      yield* server.endExecution("succeeded");
      expect(yield* events.next("turn-ended")).toMatchObject({
        finalText: "two.",
        finalItemId: "message-1:1",
      });
      yield* process.stop;
      expect(
        (yield* events.all).filter((e) => e.type === "text-delta" || e.type === "activity"),
      ).toEqual([
        { type: "text-delta", nativeId: "message-1:0", text: "one" },
        { type: "activity", activity: { kind: "text", nativeId: "message-1:0", text: "one!" } },
        { type: "text-delta", nativeId: "message-1:1", text: "two" },
        { type: "activity", activity: { kind: "text", nativeId: "message-1:1", text: "two." } },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("reports tools, text and compaction as the turn runs", () =>
    Effect.gen(function* () {
      const { server, events } = yield* runningTurn();
      yield* server.emitSession("session.tool.input.started", { id: "call_1", name: "bash" });
      yield* server.emitSession("session.tool.called", { id: "call_1", input: { command: "ls" } });
      expect(yield* events.next("activity")).toEqual({
        type: "activity",
        activity: { kind: "tool-started", toolId: "call_1", tool: "bash", summary: "ls" },
      });
      yield* server.emitSession("session.tool.failed", { id: "call_1" });
      expect(yield* events.next("activity")).toEqual({
        type: "activity",
        activity: { kind: "tool-ended", toolId: "call_1", tool: "bash", isError: true },
      });
      yield* server.emitSession("session.compaction.ended");
      yield* events.next("context-compacted");
    }).pipe(Effect.scoped),
  );

  it.effect("ends a failed turn with OpenCode's error, and drops regent's input left queued", () =>
    Effect.gen(function* () {
      const { server, process, events, sent } = yield* runningTurn();
      const queued = yield* process.prompt(delivering("Next."));
      yield* server.endExecution("failed", {
        error: { type: "provider.auth", message: "Request failed: 401" },
      });
      expect(yield* events.next("input-dropped")).toEqual({
        type: "input-dropped",
        ref: queued.ref,
      });
      expect(yield* events.next("turn-ended")).toMatchObject({
        outcome: "failed",
        promptRefs: [sent.ref],
        detail: "provider.auth: Request failed: 401",
        failure: { class: "credentials", label: "Request failed: 401" },
      });
      expect(server.session().inbox).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("counts a turn on another client's prompt as the user's", () =>
    Effect.gen(function* () {
      const { server, events, process } = yield* start();
      yield* process.setTuiAttached!(true);
      const typed = yield* server.userPrompt("Look at this.");
      yield* server.startExecution;
      expect(yield* events.next("turn-started")).toEqual({ type: "turn-started", byHuman: true });
      yield* server.deliver(typed.id);
      // The user stopped it in the TUI: regent never asked.
      yield* server.endExecution("interrupted");
      expect(yield* events.next("turn-ended")).toMatchObject({
        outcome: "interrupted",
        promptRefs: [],
        byHuman: true,
      });
    }).pipe(Effect.scoped),
  );

  it.effect("reports work waiting in the inbox or in a running shell", () =>
    Effect.gen(function* () {
      const { opencode, server, process } = yield* start();
      expect(yield* process.pendingWork!).toBe(false);
      const typed = yield* server.userPrompt("Later.");
      expect(yield* process.pendingWork!).toBe(true);
      yield* server.deliver(typed.id);
      opencode.servers.home.jobs.set(process.sessionRef, [{ id: "job_1", status: "running" }]);
      expect(yield* process.pendingWork!).toBe(true);
      opencode.servers.home.jobs.set(process.sessionRef, [{ id: "job_1", status: "completed" }]);
      expect(yield* process.pendingWork!).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("applies a new model and permission mode to the running session", () =>
    Effect.gen(function* () {
      const { server, process } = yield* start();
      yield* process.applySettings!({ model: "openai/gpt-6-sol", permissionMode: "manual" });
      expect(server.requests("POST /api/session/:id/model").at(-1)?.body).toEqual({
        model: { providerID: "openai", id: "gpt-6-sol", variant: "high" },
      });
      expect(server.requests("PATCH /api/session/:id").at(-1)?.body).toEqual({
        permissions: openCodePermissions("manual"),
      });
      expect(yield* Effect.flip(process.applySettings!({ model: "gpt-6-sol" }))).toMatchObject({
        _tag: "DriverError",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("sets and clears the effort as the session model's variant", () =>
    Effect.gen(function* () {
      const { server, process } = yield* start();
      const modelSent = () => server.requests("POST /api/session/:id/model").at(-1)?.body;
      // A new model keeps the Thread's effort.
      yield* process.applySettings!({ model: "openai/gpt-6-sol" });
      expect(modelSent()).toEqual({
        model: { providerID: "openai", id: "gpt-6-sol", variant: "high" },
      });
      // A new effort keeps the model.
      yield* process.applySettings!({ effort: "low" });
      expect(modelSent()).toEqual({
        model: { providerID: "openai", id: "gpt-6-sol", variant: "low" },
      });
      yield* process.applySettings!({ effort: null });
      expect(modelSent()).toEqual({ model: { providerID: "openai", id: "gpt-6-sol" } });
    }).pipe(Effect.scoped),
  );

  it.effect("runs an effort with no model on the server's default model", () =>
    Effect.gen(function* () {
      const opencode = yield* scriptOpenCode;
      yield* opencode.defaultModel("openai/gpt-6-luna");
      const process = yield* opencode.start({ model: undefined, effort: "high" });
      expect(opencode.server.requests("POST /api/session")[0]?.body?.["model"]).toEqual({
        providerID: "openai",
        id: "gpt-6-luna",
        variant: "high",
      });
      yield* process.applySettings!({ effort: "minimal" });
      expect(opencode.server.requests("POST /api/session/:id/model").at(-1)?.body).toEqual({
        model: { providerID: "openai", id: "gpt-6-luna", variant: "minimal" },
      });
    }).pipe(Effect.scoped),
  );

  it.effect("takes back a steer the completed turn never read, for regent to send again", () =>
    Effect.gen(function* () {
      const { server, process, events, sent } = yield* runningTurn();
      const steer = yield* process.steer(delivering("Also this."));
      yield* server.endExecution("succeeded", { text: "Done." });
      expect(yield* events.next("input-dropped")).toEqual({
        type: "input-dropped",
        ref: steer.ref,
      });
      expect(yield* events.next("turn-ended")).toMatchObject({
        outcome: "completed",
        promptRefs: [sent.ref],
      });
      expect(server.session().inbox).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("reports nothing dropped that the model took as its cancel arrived", () =>
    Effect.gen(function* () {
      const { server, process, events } = yield* runningTurn();
      yield* process.prompt(delivering("Next."));
      // The model takes it first; OpenCode answers the cancel with success all the same.
      server.answer("DELETE /api/session/:id/inbox/:id", () =>
        server.deliver(server.session().inbox[0]!.id).pipe(Effect.as({ status: 204 })),
      );
      yield* server.endExecution("interrupted");
      yield* events.next("turn-ended");
      yield* process.stop;
      expect((yield* events.all).filter((event) => event.type === "input-dropped")).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves a child's question to the attached TUI, and redirects it once it leaves", () =>
    Effect.gen(function* () {
      const { server, process, events } = yield* start({ hasParent: true });
      yield* process.setTuiAttached!(true);
      const formId = yield* server.askForm("Which database?");
      // Handled in order: once the driver reports this, it has seen the form.
      yield* server.emitSession("session.compaction.ended");
      yield* events.next("context-compacted");
      expect(server.requests("DELETE /api/session/:id/form/:id")).toEqual([]);
      yield* process.setTuiAttached!(false);
      expect(yield* server.formOutcome(formId)).toEqual({ cancelled: ASK_REDIRECT });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "keeps an approval whose answer OpenCode did not take, so it can be answered again",
    () =>
      Effect.gen(function* () {
        const { server, process, events } = yield* runningTurn();
        const id = yield* server.askPermission({ action: "shell", resources: ["ls"] });
        yield* events.next("approval-requested");
        server.answerNext(["POST /api/session/:id/permission/:id/reply"], () => ({ status: 500 }));
        const allow = { decision: "allow", scope: "once" } as const;
        expect(yield* process.answerApproval!(id, allow)).toBe(false);
        expect(yield* process.answerApproval!(id, allow)).toBe(true);
        expect(yield* server.permissionReply(id)).toEqual({ decision: "once" });
      }).pipe(Effect.scoped),
  );

  describe("an approval", () => {
    it.effect.each([
      { answer: { decision: "allow", scope: "once" } as const, reply: { decision: "once" } },
      { answer: { decision: "allow", scope: "session" } as const, reply: { decision: "always" } },
      {
        answer: { decision: "deny" } as const,
        reply: { decision: "reject", message: "The user declined this request." },
      },
      {
        answer: { decision: "deny", reason: "Not on main." } as const,
        reply: { decision: "reject", message: "Not on main." },
      },
    ])("is answered $reply.decision", ({ answer, reply }) =>
      Effect.gen(function* () {
        const { server, process, events } = yield* runningTurn();
        const id = yield* server.askPermission({ action: "shell", resources: ["rm -rf build"] });
        expect(yield* events.next("approval-requested")).toEqual({
          type: "approval-requested",
          request: {
            requestId: id,
            tool: "shell",
            input: { resources: ["rm -rf build"] },
            suggestions: [],
            title: "OpenCode asks to use shell: rm -rf build",
          },
        });
        expect(yield* process.answerApproval!(id, answer)).toBe(true);
        expect(yield* server.permissionReply(id)).toEqual(reply);
        // Answered once: a second answer finds nothing.
        expect(yield* process.answerApproval!(id, answer)).toBe(false);
      }).pipe(Effect.scoped),
    );

    it.effect("from a subagent's session is the Thread's; another session's is not", () =>
      Effect.gen(function* () {
        const { server, process, events } = yield* runningTurn();
        yield* server.emit("session.created", { sessionID: "ses_other", parentID: "ses_nobody" });
        yield* server.askPermission({
          action: "edit",
          resources: ["a.ts"],
          sessionID: "ses_other",
        });
        yield* server.emit("session.created", {
          sessionID: "ses_child",
          parentID: process.sessionRef,
        });
        const id = yield* server.askPermission({
          action: "edit",
          resources: ["b.ts"],
          sessionID: "ses_child",
        });
        expect((yield* events.next("approval-requested")).request.requestId).toBe(id);
        expect(yield* process.answerApproval!(id, { decision: "allow", scope: "once" })).toBe(true);
        expect(server.requests("POST /api/session/:id/permission/:id/reply")[0]?.path).toBe(
          `/api/session/ses_child/permission/${id}/reply`,
        );
      }).pipe(Effect.scoped),
    );

    it.effect(
      "answered in the TUI is withdrawn; one asked there goes to regent when it leaves",
      () =>
        Effect.gen(function* () {
          const { server, process, events } = yield* runningTurn();
          const first = yield* server.askPermission({ action: "shell", resources: ["ls"] });
          yield* events.next("approval-requested");
          yield* server.emit("permission.replied", {
            sessionID: process.sessionRef,
            requestID: first,
            reply: "once",
          });
          expect(yield* events.next("approval-withdrawn")).toEqual({
            type: "approval-withdrawn",
            requestId: first,
          });

          yield* process.setTuiAttached!(true);
          const second = yield* server.askPermission({ action: "shell", resources: ["pwd"] });
          // The TUI shows it; regent says nothing until the TUI leaves.
          expect(yield* process.answerApproval!(second, { decision: "deny" })).toBe(false);
          yield* process.setTuiAttached!(false);
          expect((yield* events.next("approval-requested")).request.requestId).toBe(second);
        }).pipe(Effect.scoped),
    );

    it.effect("left open when the turn ends is withdrawn", () =>
      Effect.gen(function* () {
        const { server, events } = yield* runningTurn();
        const id = yield* server.askPermission({ action: "shell", resources: ["ls"] });
        yield* events.next("approval-requested");
        yield* server.endExecution("interrupted");
        expect(yield* events.next("approval-withdrawn")).toEqual({
          type: "approval-withdrawn",
          requestId: id,
        });
      }).pipe(Effect.scoped),
    );
  });

  it.effect("cancels a subagent's question in a child Thread with the regent_ask redirect", () =>
    Effect.gen(function* () {
      const { server, process } = yield* start({ hasParent: true });
      yield* server.emit("session.created", { sessionID: "ses_sub", parentID: process.sessionRef });
      const formId = yield* server.askForm("Which database?", "ses_sub");
      expect(yield* server.formOutcome(formId)).toEqual({ cancelled: ASK_REDIRECT });
      expect(server.requests("DELETE /api/session/:id/form/:id")[0]?.path).toBe(
        `/api/session/ses_sub/form/${formId}`,
      );
    }).pipe(Effect.scoped),
  );
});

describe("OpenCode's names", () => {
  it("parses provider/model, and names a model as OpenCode reports it", () => {
    expect(parseOpenCodeModel(undefined)).toBeUndefined();
    expect(parseOpenCodeModel("openai/gpt-6-luna")).toEqual({
      providerID: "openai",
      id: "gpt-6-luna",
    });
    expect(parseOpenCodeModel("openrouter/meta/llama-5")).toEqual({
      providerID: "openrouter",
      id: "meta/llama-5",
    });
    for (const bad of ["gpt-6-luna", "/x", "openai/"]) {
      expect(parseOpenCodeModel(bad)).toHaveProperty("invalid");
    }
    // The variant is the Thread's effort, not part of its model.
    expect(formatOpenCodeModel({ providerID: "openai", id: "x", variant: "low" })).toBe("openai/x");
  });

  it("gives each permission mode its rules, with regent's tools allowed last", () => {
    const effectOf = (mode: Parameters<typeof openCodePermissions>[0], action: string) =>
      openCodePermissions(mode).findLast((rule) => rule.action === action || rule.action === "*")
        ?.effect;
    expect(effectOf("manual", "shell")).toBe("ask");
    expect(effectOf("acceptEdits", "edit")).toBe("allow");
    expect(effectOf("acceptEdits", "shell")).toBe("ask");
    expect(effectOf("auto", "shell")).toBe("allow");
    expect(effectOf("plan", "edit")).toBe("deny");
    expect(effectOf("dontAsk", "external_directory")).toBe("deny");
    expect(effectOf("bypassPermissions", "external_directory")).toBe("allow");
    for (const mode of ["manual", "plan", "bypassPermissions"] as const) {
      expect(openCodePermissions(mode).at(-1)).toEqual({
        action: "regent_*",
        resource: "*",
        effect: "allow",
      });
    }
  });

  it("names a session in OpenCode's format, newer first", () => {
    const older = newSessionId(1_790_000_000_000);
    const newer = newSessionId(1_790_000_001_000);
    expect(older).toMatch(/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
    expect(newer < older).toBe(true);
    expect(openCodePromptRef("delivery:1")).toBe("regent:delivery:1");
  });

  it("opens the TUI on the running server's session, in the workspace", () => {
    expect(
      buildAttachArgs({
        sessionRef: "ses_1",
        cwd: "/work",
        endpoint: "http://opencode:pw@127.0.0.1:4096",
      } as Parameters<typeof buildAttachArgs>[0]),
    ).toEqual(["--server", "http://opencode:pw@127.0.0.1:4096", "--session", "ses_1", "/work"]);
    expect(serverConfig("not json", { command: "node", args: [], env: {} })).toHaveProperty(
      "invalid",
    );
  });
});

describe("an OpenCode execution's failure", () => {
  const NOW = 1_790_000_000_000;
  it.each([
    [{ type: "provider.quota", message: "Out of credit", status: 402 }, "billing"],
    [{ type: "provider.quota", message: "Quota" }, "usage-limit"],
    [{ type: "provider.rate-limit", message: "Slow down" }, "usage-limit"],
    [{ type: "provider.auth", message: "401" }, "credentials"],
    [{ type: "provider.go-access", message: "No Go plan" }, "credentials"],
    [{ type: "provider.go-limit", message: "Go limit" }, "usage-limit"],
    [{ type: "provider.chatgpt-limit", message: "Plan limit" }, "usage-limit"],
    [{ type: "provider.budget-limit", message: "Budget spent" }, "billing"],
    [{ type: "provider.connect", message: "ECONNRESET" }, "transient"],
    [{ type: "context.overflow", message: "Too long" }, "thread"],
    [{ type: "provider.overloaded", message: "Busy" }, "transient"],
    [{ type: "something.new", message: "?" }, "unknown"],
  ])("classes %o as %s", (error, expected) => {
    expect(openCodeFailure(error, NOW).class).toBe(expected);
  });

  it("resets a usage limit after OpenCode's retryAfterMs", () => {
    expect(
      openCodeFailure(
        { type: "provider.free-limit", message: "Free limit\nmore", retryAfterMs: 60_000 },
        NOW,
      ),
    ).toEqual({ class: "usage-limit", label: "Free limit", resetsAt: NOW + 60_000 });
    expect(openCodeFailure(undefined, NOW)).toEqual({ class: "unknown" });
  });
});
