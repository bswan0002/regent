/**
 * A Delegate that names its Child's Parent (#226, spec #225): the Child is created in the
 * Parent's Project, from that Project's Roles and Workspace provider; the Parent is its requester,
 * so the Reply Wakes the Parent and the caller gets nothing. The Parent's limits apply, the
 * caller is the recorded Creator, and the Permission mode is capped by the narrower of the
 * caller's mode and the Role's default. Driven over the Daemon socket as the Adapters drive it,
 * and through the real CLI from a Claude agent's shell.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Makes the other Project a real git repo.
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { runCli } from "./cliProcess.ts";
import { type DelegateFixture, gitIn, initRepo, piTurn, setupDelegate } from "./delegateFixture.ts";

const BETA_MODEL = "openai-codex/gpt-6.2-beta";

/** beta: a second Project, with its own default Role, model, and Permission mode. */
const BETA = `default_role = "implementor"\n[defaults]\nharness = "pi"\nmodel = "${BETA_MODEL}"\npermission_mode = "manual"\n[roles.implementor]\ndescription = "Implements."\noverridable = ["isolation"]\n`;

/** Field `key` of a tool reply's `key: value` lines, every one. */
const fields = (text: string, key: string) =>
  text
    .split("\n")
    .map((line) => line.replace(/^\s*(- )?/, ""))
    .filter((line) => line.startsWith(`${key}: `))
    .map((line) => line.slice(key.length + 2));
const field = (text: string, key: string) => fields(text, key)[0];

/** A pi Thread in `project` with a live process and Adapter, idle after its first turn. */
const agent = (
  fixture: DelegateFixture,
  project: string,
  name: string,
  payload: Record<string, unknown> = {},
) =>
  Effect.gen(function* () {
    const thread = yield* fixture.dispatch("thread.create", { project, name, ...payload });
    const process = yield* fixture.wake(fixture.pi, thread.id);
    const link = yield* fixture.linkOf(process);
    yield* piTurn(process, "Ready.");
    return { thread, process, link };
  });

/** A Child's fake pi process once its Request reached it. */
const childProcess = (fixture: DelegateFixture, ref: string) =>
  Effect.gen(function* () {
    const child = yield* fixture.regent.show(ref);
    const process = yield* fixture.processOf(fixture.pi, child.id);
    yield* fixture.drain();
    expect(process.prompts).toHaveLength(1);
    return { child, process };
  });

describe("a Delegate naming another Project's Thread as Parent", () => {
  it.effect(
    "creates the Child there, from its Role and defaults, and its Reply Wakes the Parent, not the caller",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate({ projects: { beta: BETA } });
        const lead = yield* agent(fixture, "beta", "lead");
        const impl = yield* agent(fixture, "alpha", "impl");
        const reply = yield* impl.link.delegate({ task: "Fix the bug.", parent: "beta/lead" });
        expect(reply.isError, reply.text).toBe(false);
        expect(field(reply.text, "thread")).toBe("beta/implementor-1");
        expect(field(reply.text, "next")).toBe(
          "Its Reply goes to beta/lead, its Parent, not to you. Nothing comes back to you; carry on with your own work.",
        );
        const requestId = field(reply.text, "request_id")!;

        const { child, process } = yield* childProcess(fixture, "beta/implementor-1");
        expect(child).toMatchObject({
          project: "beta",
          parent: lead.thread.id,
          creator: impl.thread.id,
          role: "implementor",
          harness: "pi",
          // beta's defaults, not the caller's model or mode.
          model: BETA_MODEL,
          permissionMode: "manual",
          cwd: lead.thread.cwd,
          workspace: { provider: "shared" },
        });
        expect(process.prompts[0]).toContain(
          `[regent: Thread "lead" delegated this Request (${requestId}) to you.`,
        );

        const implPrompts = impl.process.prompts.length;
        yield* piTurn(process, "Fixed.");
        yield* fixture.drain();
        expect(lead.process.prompts).toHaveLength(2);
        expect(lead.process.prompts[1]).toContain(`replied to your Request ${requestId}`);
        expect(lead.process.prompts[1]).toContain("Fixed.");
        expect(yield* fixture.regent.request(requestId)).toMatchObject({
          state: "replied",
          requester: "beta/lead",
          responder: "beta/implementor-1",
        });
        // The drain above saw every effect: none Woke the caller.
        expect(impl.process.prompts.length).toBe(implPrompts);
      }).pipe(Effect.scoped),
  );

  it.effect("naming yourself as Parent is the plain Delegate", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const impl = yield* agent(fixture, "alpha", "impl");
      const reply = yield* impl.link.delegate({ task: "Go.", parent: "impl" });
      expect(reply.isError, reply.text).toBe(false);
      expect(field(reply.text, "next")).toContain("Its Reply will Wake you.");
      expect(yield* fixture.regent.show("general-1")).toMatchObject({
        parent: impl.thread.id,
        creator: impl.thread.id,
      });
    }).pipe(Effect.scoped),
  );

  it.effect("in the caller's own Project, the Parent's Child takes the Project's defaults", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const lead = yield* agent(fixture, "alpha", "lead");
      const impl = yield* agent(fixture, "alpha", "impl", { model: "openai-codex/own-model" });
      const reply = yield* impl.link.delegate({ task: "Go.", parent: "lead" });
      expect(reply.isError, reply.text).toBe(false);
      expect(field(reply.text, "thread")).toBe("general-1");
      expect(field(reply.text, "next")).toContain("Its Reply goes to alpha/lead, its Parent");
      expect(yield* fixture.regent.show("general-1")).toMatchObject({
        parent: lead.thread.id,
        creator: impl.thread.id,
        // alpha's default model, not the caller's.
        model: lead.thread.model,
      });
    }).pipe(Effect.scoped),
  );

  it.effect("a Batch belongs to the Parent, and Wakes it once with every Reply", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ projects: { beta: BETA } });
      const lead = yield* agent(fixture, "beta", "lead");
      const impl = yield* agent(fixture, "alpha", "impl");
      const reply = yield* impl.link.delegate({
        parent: "beta/lead",
        targets: [
          { task: "Part one.", name: "one" },
          { task: "Part two.", name: "two" },
        ],
      });
      expect(reply.isError, reply.text).toBe(false);
      expect(field(reply.text, "next")).toBe(
        "Their Replies go to beta/lead, their Parent, once all 2 have ended, not to you. Nothing comes back to you; carry on with your own work.",
      );
      const batchId = field(reply.text, "batch_id")!;
      const implPrompts = impl.process.prompts.length;
      const one = yield* childProcess(fixture, "beta/one");
      const two = yield* childProcess(fixture, "beta/two");
      yield* piTurn(one.process, "One done.");
      yield* fixture.drain();
      expect(lead.process.prompts.length).toBe(1);
      yield* piTurn(two.process, "Two done.");
      yield* fixture.drain();
      expect(lead.process.prompts).toHaveLength(2);
      expect(lead.process.prompts[1]).toContain("One done.");
      expect(lead.process.prompts[1]).toContain("Two done.");
      expect(yield* fixture.regent.batch(batchId)).toMatchObject({ complete: true });
      // The drain above saw every effect: none Woke the caller.
      expect(impl.process.prompts.length).toBe(implPrompts);
    }).pipe(Effect.scoped),
  );

  it.effect("an isolated Child gets a Workspace from the Parent Project's provider and HEAD", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ projects: { beta: BETA } });
      // alpha is no git repo, so only beta's provider can make this Workspace.
      const beta = NodePath.join(NodePath.dirname(fixture.alpha), "beta");
      initRepo(beta);
      yield* agent(fixture, "beta", "lead");
      const impl = yield* agent(fixture, "alpha", "impl");
      const reply = yield* impl.link.delegate({
        task: "Fix it.",
        parent: "beta/lead",
        isolation: "isolated",
      });
      expect(reply.isError, reply.text).toBe(false);
      const child = yield* fixture.regent.show("beta/implementor-1");
      const settled = yield* fixture.regent.settled(child.id);
      expect(settled).toMatchObject({ state: "ready" });
      const shown = yield* fixture.regent.show(child.id);
      expect(shown.workspace).toMatchObject({
        provider: "git-worktree",
        branch: "regent/implementor-1",
      });
      expect(gitIn(shown.cwd, "rev-parse", "HEAD")).toBe(gitIn(beta, "rev-parse", "HEAD"));
      expect(field(reply.text, "workspace_note")).toContain("the Project's HEAD commit");
    }).pipe(Effect.scoped),
  );
});

describe("the Parent's limits", () => {
  it.effect("max_live_children and max_delegate_depth count against the named Parent", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({
        projects: { beta: `max_live_children = 1\nmax_delegate_depth = 2\n${BETA}` },
      });
      const top = yield* agent(fixture, "beta", "top");
      yield* top.link.delegate({ task: "Lead.", name: "lead" });
      const impl = yield* agent(fixture, "alpha", "impl");
      // alpha's own limits do not apply: impl's live Children are not counted.
      const first = yield* impl.link.delegate({ task: "One.", parent: "beta/lead" });
      expect(first.isError, first.text).toBe(false);
      const second = yield* impl.link.delegate({ task: "Two.", parent: "beta/lead" });
      expect(second.isError).toBe(true);
      expect(second.text).toContain(
        "max_live_children (1) refuses this Delegate: beta/lead already has 1 live Children (implementor-1).",
      );
      const deeper = yield* impl.link.delegate({ task: "Deeper.", parent: "beta/implementor-1" });
      expect(deeper.isError).toBe(true);
      expect(deeper.text).toContain(
        "max_delegate_depth (2) refuses this Delegate: the Child would sit 3 levels below a Thread with no Parent.",
      );
    }).pipe(Effect.scoped),
  );
});

describe("the Permission mode under a named Parent", () => {
  const ROLES = (mode: string) =>
    `[defaults]\nharness = "pi"\nmodel = "${BETA_MODEL}"\n[roles.implementor]\ndescription = "Implements."\npermission_mode = "${mode}"\noverridable = ["permission_mode"]\n`;

  it.effect("steps the Role's default down to the caller's mode", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ projects: { beta: ROLES("bypassPermissions") } });
      yield* agent(fixture, "beta", "lead");
      const impl = yield* agent(fixture, "alpha", "impl", { permissionMode: "manual" });
      const reply = yield* impl.link.delegate({
        task: "Go.",
        role: "implementor",
        parent: "beta/lead",
      });
      expect(reply.isError, reply.text).toBe(false);
      expect(yield* fixture.regent.show("beta/implementor-1")).toMatchObject({
        permissionMode: "manual",
        creator: impl.thread.id,
      });
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a mode broader than the Role's default, though the caller's allows it", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ projects: { beta: ROLES("manual") } });
      yield* agent(fixture, "beta", "lead");
      const impl = yield* agent(fixture, "alpha", "impl", { permissionMode: "bypassPermissions" });
      const refused = yield* impl.link.delegate({
        task: "Go.",
        role: "implementor",
        parent: "beta/lead",
        overrides: { permission_mode: "auto" },
      });
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain(
        'Permission mode auto is broader than manual, the narrower of your mode (bypassPermissions) and Role "implementor"\'s default (manual), so it is refused.',
      );
      const plain = yield* impl.link.delegate({
        task: "Go.",
        role: "implementor",
        parent: "beta/lead",
      });
      expect(plain.isError, plain.text).toBe(false);
      expect((yield* fixture.regent.show("beta/implementor-1")).permissionMode).toBe("manual");
    }).pipe(Effect.scoped),
  );
});

describe("the Creator under another Parent", () => {
  it.effect("can neither stop the Child nor cancel its Request; the Parent can", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ projects: { beta: BETA } });
      const lead = yield* agent(fixture, "beta", "lead");
      const impl = yield* agent(fixture, "alpha", "impl");
      const reply = yield* impl.link.delegate({ task: "Fix it.", parent: "beta/lead" });
      const requestId = field(reply.text, "request_id")!;
      yield* childProcess(fixture, "beta/implementor-1");
      const stop = yield* impl.link.stop({ thread: "beta/implementor-1" });
      expect(stop.isError, stop.text).toBe(true);
      const cancel = yield* impl.link.cancel({ request_id: requestId });
      expect(cancel.isError, cancel.text).toBe(true);
      expect((yield* fixture.regent.request(requestId)).state).toBe("open");
      const cancelled = yield* lead.link.cancel({ request_id: requestId });
      expect(cancelled.isError, cancelled.text).toBe(false);
      expect((yield* fixture.regent.request(requestId)).state).toBe("cancelled");
    }).pipe(Effect.scoped),
  );
});

describe("a Parent that cannot take the Child", () => {
  it.effect("an unknown or archived Parent fails the Delegate, and no Child is created", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ projects: { beta: BETA } });
      const gone = yield* agent(fixture, "beta", "gone");
      yield* fixture.regent.archive(gone.thread.id);
      const impl = yield* agent(fixture, "alpha", "impl");
      const unknown = yield* impl.link.delegate({ task: "Go.", parent: "beta/nobody" });
      expect(unknown.isError).toBe(true);
      expect(unknown.text).toBe(
        'regent_delegate\'s parent "beta/nobody" names no live Thread, so no Child was created. No live Thread named "nobody" in Project "beta".',
      );
      const archived = yield* impl.link.delegate({ task: "Go.", parent: gone.thread.id });
      expect(archived.isError).toBe(true);
      expect(archived.text).toContain("beta/gone is archived, so it cannot be a Parent.");
      const threads = yield* fixture.query("thread.list", { all: true, archived: true });
      expect(threads.threads.map((thread) => thread.name).sort()).toEqual(["gone", "impl"]);
    }).pipe(Effect.scoped),
  );
});

describe("regent delegate --parent from an agent's shell", () => {
  it.effect("creates the Child under the named Parent, with the agent as Creator", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ projects: { beta: BETA } });
      const lead = yield* agent(fixture, "beta", "lead");
      const thread = yield* fixture.dispatch("thread.create", {
        project: "alpha",
        name: "impl",
        harness: "claude",
        model: "claude-haiku-5-5",
      });
      const process = yield* fixture.wake(fixture.claude, thread.id);
      const env = {
        REGENT_STATE_DIR: fixture.stateDir,
        REGENT_CONFIG_DIR: fixture.configDir,
        REGENT_THREAD: process.spec.env["REGENT_THREAD"]!,
        REGENT_TOKEN: process.spec.env["REGENT_TOKEN"]!,
        CLAUDE_CODE_SESSION_ID: process.sessionRef,
      };
      const run = yield* Effect.promise(() =>
        runCli(["delegate", "--parent", "beta/lead", "Fix the bug.", "--json"], env, fixture.alpha),
      );
      expect(run.stderr).toBe("");
      expect(JSON.parse(run.stdout)).toMatchObject({
        status: "started",
        thread: { project: "beta", parent: lead.thread.id, creator: thread.id },
      });
      // A bare name is found in the agent's own Project, wherever the shell's cwd is, though
      // another Project has a Thread of that name too.
      const peer = yield* agent(fixture, "alpha", "peer");
      yield* agent(fixture, "beta", "peer");
      const bare = yield* Effect.promise(() =>
        runCli(
          ["delegate", "--parent", "peer", "Help.", "--json"],
          env,
          NodePath.dirname(fixture.alpha),
        ),
      );
      expect(bare.stderr).toBe("");
      expect(JSON.parse(bare.stdout)).toMatchObject({
        status: "started",
        thread: { project: "alpha", parent: peer.thread.id, creator: thread.id },
      });
    }).pipe(Effect.scoped),
  );
});
