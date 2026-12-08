/**
 * A delegate that names its child's parent (#226, spec #225): the child is created in the
 * parent's project, from that project's roles and workspace provider; the parent is its requester,
 * so the Reply wakes the parent and the caller gets nothing. The parent's limits apply, the
 * caller is the recorded creator. Driven over the daemon socket as the adapters drive it,
 * and through the CLI, in-process, from a Claude agent's shell.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Makes the other project a real git repo.
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { makeCli } from "./cliInProcess.ts";
import { type DelegateFixture, gitIn, initRepo, piTurn, setupDelegate } from "./delegateFixture.ts";

const BETA_MODEL = "openai-codex/gpt-6.2-beta";

/** beta: a second project, with its own default role, model, and permission mode. */
const BETA = `default_role = "implementor"\n[defaults]\nharness = "pi"\nmodel = "${BETA_MODEL}"\npermission_mode = "manual"\n[roles.implementor]\ndescription = "Implements."\noverridable = ["isolation"]\n`;

/** Field `key` of a tool reply's `key: value` lines, every one. */
const fields = (text: string, key: string) =>
  text
    .split("\n")
    .map((line) => line.replace(/^\s*(- )?/, ""))
    .filter((line) => line.startsWith(`${key}: `))
    .map((line) => line.slice(key.length + 2));
const field = (text: string, key: string) => fields(text, key)[0];

/** A pi Thread in `project` with a live process and adapter, idle after its first turn. */
const agent = (
  fixture: DelegateFixture,
  project: string,
  name: string,
  payload: Record<string, unknown> = {},
) =>
  Effect.gen(function* () {
    const thread = yield* fixture.world.dispatch("thread.create", { project, name, ...payload });
    const process = yield* fixture.world.wake(fixture.world.pi, thread.id);
    const link = yield* fixture.world.linkOf(process);
    yield* piTurn(process, "Ready.");
    return { thread, process, link };
  });

/** A child's fake pi process once its Request reached it. */
const childProcess = (fixture: DelegateFixture, ref: string) =>
  Effect.gen(function* () {
    const child = yield* fixture.regent.show(ref);
    const process = yield* fixture.world.processOf(fixture.world.pi, child.id);
    yield* fixture.world.drain();
    expect(process.prompts).toHaveLength(1);
    return { child, process };
  });

describe("a delegate naming another project's Thread as parent", () => {
  it.effect(
    "creates the child there, from its role and defaults, and its Reply wakes the parent, not the caller",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate({ projects: { beta: BETA } });
        const lead = yield* agent(fixture, "beta", "lead");
        const impl = yield* agent(fixture, "alpha", "impl");
        const reply = yield* impl.link.delegate({ task: "Fix the bug.", parent: "beta:lead" });
        expect(reply.isError, reply.text).toBe(false);
        expect(field(reply.text, "thread")).toBe("beta:implementor-1");
        expect(field(reply.text, "next")).toBe(
          "Its Reply goes to beta:lead, its parent, not to you. Nothing comes back to you; carry on with your own work.",
        );
        const requestId = field(reply.text, "request_id")!;

        const { child, process } = yield* childProcess(fixture, "beta:implementor-1");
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
        yield* fixture.world.drain();
        expect(lead.process.prompts).toHaveLength(2);
        expect(lead.process.prompts[1]).toContain(`replied to your Request ${requestId}`);
        expect(lead.process.prompts[1]).toContain("Fixed.");
        expect(yield* fixture.regent.request(requestId)).toMatchObject({
          state: "replied",
          requester: "beta:lead",
          responder: "beta:implementor-1",
        });
        // The drain above saw every effect: none woke the caller.
        expect(impl.process.prompts.length).toBe(implPrompts);
      }).pipe(Effect.scoped),
  );

  it.effect("naming yourself as parent is the plain delegate", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const impl = yield* agent(fixture, "alpha", "impl");
      const reply = yield* impl.link.delegate({ task: "Go.", parent: "impl" });
      expect(reply.isError, reply.text).toBe(false);
      expect(field(reply.text, "next")).toContain("Its Reply will wake you.");
      expect(yield* fixture.regent.show("general-1")).toMatchObject({
        parent: impl.thread.id,
        creator: impl.thread.id,
      });
    }).pipe(Effect.scoped),
  );

  it.effect("in the caller's own project, the parent's child takes the project's defaults", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const lead = yield* agent(fixture, "alpha", "lead");
      const impl = yield* agent(fixture, "alpha", "impl", { model: "openai-codex/own-model" });
      const reply = yield* impl.link.delegate({ task: "Go.", parent: "lead" });
      expect(reply.isError, reply.text).toBe(false);
      expect(field(reply.text, "thread")).toBe("general-1");
      expect(field(reply.text, "next")).toContain("Its Reply goes to alpha:lead, its parent");
      expect(yield* fixture.regent.show("general-1")).toMatchObject({
        parent: lead.thread.id,
        creator: impl.thread.id,
        // alpha's default model, not the caller's.
        model: lead.thread.model,
      });
    }).pipe(Effect.scoped),
  );

  it.effect("a batch belongs to the parent, and wakes it once with every Reply", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ projects: { beta: BETA } });
      const lead = yield* agent(fixture, "beta", "lead");
      const impl = yield* agent(fixture, "alpha", "impl");
      const reply = yield* impl.link.delegate({
        parent: "beta:lead",
        targets: [
          { task: "Part one.", name: "one" },
          { task: "Part two.", name: "two" },
        ],
      });
      expect(reply.isError, reply.text).toBe(false);
      expect(field(reply.text, "next")).toBe(
        "Their Replies go to beta:lead, their parent, once all 2 have ended, not to you. Nothing comes back to you; carry on with your own work.",
      );
      const batchId = field(reply.text, "batch_id")!;
      const implPrompts = impl.process.prompts.length;
      const one = yield* childProcess(fixture, "beta:one");
      const two = yield* childProcess(fixture, "beta:two");
      yield* piTurn(one.process, "One done.");
      yield* fixture.world.drain();
      expect(lead.process.prompts.length).toBe(1);
      yield* piTurn(two.process, "Two done.");
      yield* fixture.world.drain();
      expect(lead.process.prompts).toHaveLength(2);
      expect(lead.process.prompts[1]).toContain("One done.");
      expect(lead.process.prompts[1]).toContain("Two done.");
      expect(yield* fixture.regent.batch(batchId)).toMatchObject({ complete: true });
      // The drain above saw every effect: none woke the caller.
      expect(impl.process.prompts.length).toBe(implPrompts);
    }).pipe(Effect.scoped),
  );

  it.effect("an isolated child gets a workspace from the parent project's provider and HEAD", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ projects: { beta: BETA } });
      // alpha is no git repo, so only beta's provider can make this workspace.
      const beta = NodePath.join(NodePath.dirname(fixture.alpha), "beta");
      initRepo(beta);
      yield* agent(fixture, "beta", "lead");
      const impl = yield* agent(fixture, "alpha", "impl");
      const reply = yield* impl.link.delegate({
        task: "Fix it.",
        parent: "beta:lead",
        isolation: "isolated",
      });
      expect(reply.isError, reply.text).toBe(false);
      const child = yield* fixture.regent.show("beta:implementor-1");
      const settled = yield* fixture.regent.settled(child.id);
      expect(settled).toMatchObject({ state: "ready" });
      const shown = yield* fixture.regent.show(child.id);
      expect(shown.workspace).toMatchObject({
        provider: "git-worktree",
        branch: "implementor-1",
      });
      expect(gitIn(shown.cwd, "rev-parse", "HEAD")).toBe(gitIn(beta, "rev-parse", "HEAD"));
      expect(field(reply.text, "workspace_note")).toContain("the project's HEAD commit");
    }).pipe(Effect.scoped),
  );
});

describe("the parent's limits", () => {
  it.effect("max_live_children and max_delegate_depth count against the named parent", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({
        projects: { beta: `max_live_children = 1\nmax_delegate_depth = 2\n${BETA}` },
      });
      const top = yield* agent(fixture, "beta", "top");
      yield* top.link.delegate({ task: "Lead.", name: "lead" });
      const impl = yield* agent(fixture, "alpha", "impl");
      // alpha's own limits do not apply: impl's live children are not counted.
      const first = yield* impl.link.delegate({ task: "One.", parent: "beta:lead" });
      expect(first.isError, first.text).toBe(false);
      const second = yield* impl.link.delegate({ task: "Two.", parent: "beta:lead" });
      expect(second.isError).toBe(true);
      expect(second.text).toContain(
        "max_live_children (1) refuses this delegate: beta:lead already has 1 live children (implementor-1).",
      );
      const deeper = yield* impl.link.delegate({ task: "Deeper.", parent: "beta:implementor-1" });
      expect(deeper.isError).toBe(true);
      expect(deeper.text).toContain(
        "max_delegate_depth (2) refuses this delegate: the child would sit 3 levels below a Thread with no parent.",
      );
    }).pipe(Effect.scoped),
  );
});

describe("the creator under another parent", () => {
  // ADR-0020: any agent may stop the child; cancelling a Request is still its requester's.
  it.effect("can stop the child but not cancel its Request; the parent can cancel it", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ projects: { beta: BETA } });
      const lead = yield* agent(fixture, "beta", "lead");
      const impl = yield* agent(fixture, "alpha", "impl");
      const reply = yield* impl.link.delegate({ task: "Fix it.", parent: "beta:lead" });
      const requestId = field(reply.text, "request_id")!;
      yield* childProcess(fixture, "beta:implementor-1");
      const cancel = yield* impl.link.cancel({ request_id: requestId });
      expect(cancel.isError, cancel.text).toBe(true);
      expect((yield* fixture.regent.request(requestId)).state).toBe("open");
      const cancelled = yield* lead.link.cancel({ request_id: requestId });
      expect(cancelled.isError, cancelled.text).toBe(false);
      expect((yield* fixture.regent.request(requestId)).state).toBe("cancelled");
      const stop = yield* impl.link.stop({ thread: "beta:implementor-1" });
      expect(stop.isError, stop.text).toBe(false);
    }).pipe(Effect.scoped),
  );
});

describe("a parent that cannot take the child", () => {
  it.effect("an unknown or archived parent fails the delegate, and no child is created", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ projects: { beta: BETA } });
      const gone = yield* agent(fixture, "beta", "gone");
      yield* fixture.world.regent.archive(gone.thread.id);
      const impl = yield* agent(fixture, "alpha", "impl");
      const unknown = yield* impl.link.delegate({ task: "Go.", parent: "beta:nobody" });
      expect(unknown.isError).toBe(true);
      expect(unknown.text).toBe(
        'regent_delegate\'s parent "beta:nobody" names no live Thread, so no child was created. No live Thread named "nobody" in project "beta".',
      );
      const archived = yield* impl.link.delegate({ task: "Go.", parent: gone.thread.id });
      expect(archived.isError).toBe(true);
      expect(archived.text).toContain("beta:gone is archived, so it cannot be a parent.");
      const threads = yield* fixture.world.query("thread.list", { all: true, archived: true });
      expect(threads.threads.map((thread) => thread.name).sort()).toEqual(["gone", "impl"]);
    }).pipe(Effect.scoped),
  );
});

describe("regent delegate --parent from an agent's shell", () => {
  it.effect("creates the child under the named parent, with the agent as creator", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ projects: { beta: BETA } });
      const lead = yield* agent(fixture, "beta", "lead");
      const thread = yield* fixture.world.dispatch("thread.create", {
        project: "alpha",
        name: "impl",
        harness: "claude",
        model: "claude-haiku-5-5",
      });
      const process = yield* fixture.world.wake(fixture.world.claude, thread.id);
      const cli = makeCli(fixture.world);
      const env = {
        REGENT_THREAD: process.spec.env["REGENT_THREAD"]!,
        REGENT_TOKEN: process.spec.env["REGENT_TOKEN"]!,
        CLAUDE_CODE_SESSION_ID: process.sessionRef,
      };
      const run = yield* cli.run(["delegate", "--parent", "beta:lead", "Fix the bug.", "--json"], {
        env,
        cwd: fixture.alpha,
      });
      expect(run.stderr).toBe("");
      expect(JSON.parse(run.stdout)).toMatchObject({
        status: "started",
        thread: { project: "beta", parent: lead.thread.id, creator: thread.id },
      });
      // A bare name is found in the agent's own project, wherever the shell's cwd is, though
      // another project has a Thread of that name too.
      const peer = yield* agent(fixture, "alpha", "peer");
      yield* agent(fixture, "beta", "peer");
      const bare = yield* cli.run(["delegate", "--parent", "peer", "Help.", "--json"], {
        env,
        cwd: NodePath.dirname(fixture.alpha),
      });
      expect(bare.stderr).toBe("");
      expect(JSON.parse(bare.stdout)).toMatchObject({
        status: "started",
        thread: { project: "alpha", parent: peer.thread.id, creator: thread.id },
      });
    }).pipe(Effect.scoped),
  );
});

describe('a delegate with parent "human" (#761)', () => {
  it.effect(
    "the child has no parent, its Reply reaches the human's inbox, and the caller gets nothing",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate();
        const impl = yield* agent(fixture, "alpha", "impl");
        const reply = yield* impl.link.delegate({ task: "Review it.", parent: "human" });
        expect(reply.isError, reply.text).toBe(false);
        expect(field(reply.text, "status")).toBe("started");
        expect(field(reply.text, "thread")).toBe("general-1");
        expect(field(reply.text, "next")).toBe(
          "Its Reply goes to the human's inbox, not to you. Nothing comes back to you; carry on with your own work.",
        );
        const requestId = field(reply.text, "request_id")!;
        const { child, process } = yield* childProcess(fixture, "general-1");
        expect(child).toMatchObject({ project: "alpha", creator: impl.thread.id });
        expect(child.parent ?? null).toBeNull();
        const implPrompts = impl.process.prompts.length;
        yield* piTurn(process, "Looks good.");
        yield* fixture.world.drain();
        expect(yield* fixture.regent.request(requestId)).toMatchObject({
          state: "replied",
          requester: "human",
        });
        const inbox = yield* fixture.regent.inbox();
        expect(inbox).toHaveLength(1);
        expect(inbox[0]!.body).toContain("Looks good.");
        expect(impl.process.prompts.length).toBe(implPrompts);
      }).pipe(Effect.scoped),
  );

  it.effect("a batch's Replies come to the human's inbox together", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const impl = yield* agent(fixture, "alpha", "impl");
      const reply = yield* impl.link.delegate({
        parent: "human",
        targets: [
          { task: "Part one.", name: "one" },
          { task: "Part two.", name: "two" },
        ],
      });
      expect(reply.isError, reply.text).toBe(false);
      expect(field(reply.text, "next")).toBe(
        "Their Replies go to the human's inbox once all 2 have ended, not to you. Nothing comes back to you; carry on with your own work.",
      );
      const implPrompts = impl.process.prompts.length;
      const one = yield* childProcess(fixture, "one");
      const two = yield* childProcess(fixture, "two");
      yield* piTurn(one.process, "One done.");
      yield* piTurn(two.process, "Two done.");
      yield* fixture.world.drain();
      const inbox = yield* fixture.regent.inbox();
      expect(inbox).toHaveLength(1);
      expect(inbox[0]!.body).toContain("One done.");
      expect(inbox[0]!.body).toContain("Two done.");
      expect(impl.process.prompts.length).toBe(implPrompts);
    }).pipe(Effect.scoped),
  );

  it.effect("regent delegate --parent human from an agent's shell does the same", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const thread = yield* fixture.world.dispatch("thread.create", {
        project: "alpha",
        name: "impl",
        harness: "claude",
        model: "claude-haiku-5-5",
      });
      const process = yield* fixture.world.wake(fixture.world.claude, thread.id);
      const cli = makeCli(fixture.world);
      const env = {
        REGENT_THREAD: process.spec.env["REGENT_THREAD"]!,
        REGENT_TOKEN: process.spec.env["REGENT_TOKEN"]!,
        CLAUDE_CODE_SESSION_ID: process.sessionRef,
      };
      const run = yield* cli.run(["delegate", "--parent", "human", "Review it."], {
        env,
        cwd: fixture.alpha,
      });
      expect(run.stderr).toBe("");
      expect(run.stdout).toContain("Its Reply comes to the human's inbox (`regent inbox`).");
      const child = yield* fixture.regent.show("general-1");
      expect(child).toMatchObject({ project: "alpha", creator: thread.id });
      expect(child.parent ?? null).toBeNull();
    }).pipe(Effect.scoped),
  );
});
