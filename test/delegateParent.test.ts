/**
 * A delegate that names its child's parent (#226, spec #225): the child is created in the
 * parent's project, from that project's roles and workspace provider; the parent is its requester,
 * so by default the Reply wakes the parent and the caller gets nothing. The parent's limits apply,
 * the caller is the recorded creator. Who receives the Reply is set apart from the parent (#771). Driven over the daemon socket as the adapters drive it,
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

/** A Claude Thread "impl" in alpha, and the CLI run from its shell. */
const agentShell = (fixture: DelegateFixture) =>
  Effect.gen(function* () {
    const thread = yield* fixture.world.dispatch("thread.create", {
      project: "alpha",
      name: "impl",
      harness: "claude",
      model: "claude-haiku-5-5",
    });
    const process = yield* fixture.world.wake(fixture.world.claude, thread.id);
    const env = {
      REGENT_THREAD: process.spec.env["REGENT_THREAD"]!,
      REGENT_TOKEN: process.spec.env["REGENT_TOKEN"]!,
      CLAUDE_CODE_SESSION_ID: process.sessionRef,
    };
    return { thread, cli: makeCli(fixture.world), env };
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
  // ADR-0020: any agent may stop the child. A Request is cancelled by its requester, a recipient
  // of its Reply, or the creator of its responder (#771); another Thread may not.
  it.effect("the creator and the parent can cancel its Request; another Thread cannot", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ projects: { beta: BETA } });
      yield* agent(fixture, "beta", "lead");
      const impl = yield* agent(fixture, "alpha", "impl");
      const other = yield* agent(fixture, "alpha", "other");
      const reply = yield* impl.link.delegate({ task: "Fix it.", parent: "beta:lead" });
      const requestId = field(reply.text, "request_id")!;
      yield* childProcess(fixture, "beta:implementor-1");
      const refused = yield* other.link.cancel({ request_id: requestId });
      expect(refused.isError, refused.text).toBe(true);
      expect((yield* fixture.regent.request(requestId)).state).toBe("open");
      const cancelled = yield* impl.link.cancel({ request_id: requestId });
      expect(cancelled.isError, cancelled.text).toBe(false);
      expect((yield* fixture.regent.request(requestId)).state).toBe("cancelled");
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
      const { thread, cli, env } = yield* agentShell(fixture);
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

describe("a delegate's Reply recipients (#771)", () => {
  it.effect(
    "parent X with reply [parent, creator]: the child sits under X, and both are woken with the Reply",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate();
        const lead = yield* agent(fixture, "alpha", "lead");
        const impl = yield* agent(fixture, "alpha", "impl");
        const reply = yield* impl.link.delegate({
          task: "Fix it.",
          parent: "lead",
          reply: ["parent", "creator"],
        });
        expect(reply.isError, reply.text).toBe(false);
        expect(field(reply.text, "next")).toContain("Its Reply will wake you.");
        const requestId = field(reply.text, "request_id")!;
        const { child, process } = yield* childProcess(fixture, "general-1");
        expect(child).toMatchObject({ parent: lead.thread.id, creator: impl.thread.id });
        expect(process.prompts[0]).toContain(
          'your final message is sent to "lead" and "impl" as your Reply',
        );
        // The parent's notice says the creator gets the Reply too.
        expect(lead.process.prompts).toHaveLength(1);
        yield* piTurn(process, "Fixed.");
        yield* fixture.world.drain();
        expect(lead.process.prompts).toHaveLength(2);
        expect(lead.process.prompts[1]).toContain(`replied to your Request ${requestId}`);
        expect(lead.process.prompts[1]).toContain('and to "impl"');
        expect(impl.process.prompts).toHaveLength(2);
        expect(impl.process.prompts[1]).toContain(`replied to your Request ${requestId}`);
        expect(impl.process.prompts[1]).toContain("Fixed.");
        expect(yield* fixture.regent.request(requestId)).toMatchObject({
          state: "replied",
          requester: "alpha:lead",
          recipients: ["alpha:lead", "alpha:impl"],
        });
      }).pipe(Effect.scoped),
  );

  it.effect(
    "reply [human] from an agent: the Reply lands in the inbox, the agent is not woken or held, and the child stays under it",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate();
        const impl = yield* agent(fixture, "alpha", "impl");
        const reply = yield* impl.link.delegate({ task: "Review it.", reply: ["human"] });
        expect(reply.isError, reply.text).toBe(false);
        expect(field(reply.text, "next")).toBe(
          "Its Reply goes to the human's inbox, not to you. Nothing comes back to you; carry on with your own work.",
        );
        const requestId = field(reply.text, "request_id")!;
        const { child, process } = yield* childProcess(fixture, "general-1");
        expect(child).toMatchObject({ parent: impl.thread.id, creator: impl.thread.id });
        // The open Request holds nothing of the agent's: it is idle, not waiting.
        expect((yield* fixture.world.regent.show(impl.thread.id)).turnState).toBe("idle");
        const implPrompts = impl.process.prompts.length;
        yield* piTurn(process, "Looks good.");
        yield* fixture.world.drain();
        expect(yield* fixture.regent.request(requestId)).toMatchObject({
          state: "replied",
          requester: "alpha:impl",
          recipients: ["human"],
        });
        const inbox = yield* fixture.regent.inbox();
        expect(inbox).toHaveLength(1);
        expect(inbox[0]!.body).toContain("Looks good.");
        expect(impl.process.prompts.length).toBe(implPrompts);
      }).pipe(Effect.scoped),
  );

  it.effect("reply []: nobody is woken, and the Reply stays on the child's Request", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const impl = yield* agent(fixture, "alpha", "impl");
      const reply = yield* impl.link.delegate({ task: "Note it.", reply: [] });
      expect(reply.isError, reply.text).toBe(false);
      expect(field(reply.text, "next")).toContain("Its Reply goes to nobody");
      const requestId = field(reply.text, "request_id")!;
      const { process } = yield* childProcess(fixture, "general-1");
      expect(process.prompts[0]).toContain(
        "your final message is your Reply, kept on your Thread and sent to nobody",
      );
      const implPrompts = impl.process.prompts.length;
      yield* piTurn(process, "Noted.");
      yield* fixture.world.drain();
      expect(yield* fixture.regent.request(requestId)).toMatchObject({
        state: "replied",
        outcome: "Noted.",
        recipients: [],
      });
      expect(yield* fixture.regent.inbox()).toHaveLength(0);
      expect(impl.process.prompts.length).toBe(implPrompts);
    }).pipe(Effect.scoped),
  );

  it.effect("a role's reply applies when the call sets none, and the call's own beats it", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({
        project:
          '[roles.reviewer]\ndescription = "Reviews."\noverridable = []\nreply = ["human"]\n',
      });
      const impl = yield* agent(fixture, "alpha", "impl");
      const byRole = yield* impl.link.delegate({ task: "Review.", role: "reviewer" });
      expect(byRole.isError, byRole.text).toBe(false);
      expect((yield* fixture.regent.request(field(byRole.text, "request_id")!)).recipients).toEqual(
        ["human"],
      );
      // overridable = [] does not keep a call from setting its own reply.
      const byCall = yield* impl.link.delegate({
        task: "Review again.",
        role: "reviewer",
        reply: ["creator"],
      });
      expect(byCall.isError, byCall.text).toBe(false);
      expect((yield* fixture.regent.request(field(byCall.text, "request_id")!)).recipients).toEqual(
        ["alpha:impl"],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("a target's reply beats the batch's", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const impl = yield* agent(fixture, "alpha", "impl");
      const reply = yield* impl.link.delegate({
        reply: ["human"],
        targets: [
          { task: "One.", name: "one" },
          { task: "Two.", name: "two", reply: ["parent"] },
        ],
      });
      expect(reply.isError, reply.text).toBe(false);
      const ids = fields(reply.text, "request_id");
      expect((yield* fixture.regent.request(ids[0]!)).recipients).toEqual(["human"]);
      expect((yield* fixture.regent.request(ids[1]!)).recipients).toEqual(["alpha:impl"]);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { order: "human's first", first: "one", last: "two" },
    { order: "creator's first", first: "two", last: "one" },
  ])(
    "an all batch whose targets reply to different recipients completes for each ($order)",
    ({ first, last }) =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate();
        const impl = yield* agent(fixture, "alpha", "impl");
        const reply = yield* impl.link.delegate({
          targets: [
            { task: "One.", name: "one", reply: ["human"] },
            { task: "Two.", name: "two", reply: ["creator"] },
            { task: "Three.", name: "three", reply: [] },
          ],
        });
        expect(reply.isError, reply.text).toBe(false);
        const children = {
          one: yield* childProcess(fixture, "one"),
          two: yield* childProcess(fixture, "two"),
          three: yield* childProcess(fixture, "three"),
        };
        yield* piTurn(children[first as "one"].process, "First done.");
        yield* fixture.world.drain();
        yield* piTurn(children[last as "one"].process, "Last done.");
        yield* fixture.world.drain();
        expect(yield* fixture.regent.inbox()).toHaveLength(0);
        expect(impl.process.prompts).toHaveLength(1);
        // The member that replies to nobody ends last, and completes the batch for both.
        yield* piTurn(children.three.process, "Three done.");
        yield* fixture.world.drain();
        const inbox = yield* fixture.regent.inbox();
        expect(inbox).toHaveLength(1);
        expect(inbox[0]!.body).toContain(first === "one" ? "First done." : "Last done.");
        expect(inbox[0]!.body).not.toContain("Three done.");
        expect(impl.process.prompts).toHaveLength(2);
        expect(impl.process.prompts[1]).toContain(first === "two" ? "First done." : "Last done.");
        expect(impl.process.prompts[1]).not.toContain("Three done.");
      }).pipe(Effect.scoped),
  );

  it.effect('parent "human" is refused with a pointer to reply, from the tool and the CLI', () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const lead = yield* agent(fixture, "alpha", "lead");
      const refused = yield* lead.link.delegate({ task: "Review it.", parent: "human" });
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain('give reply: ["human"]');
      const { cli, env } = yield* agentShell(fixture);
      const run = yield* cli.run(["delegate", "--parent", "human", "Review it."], {
        env,
        cwd: fixture.alpha,
      });
      expect(run.stderr).toContain("give --reply human");
      const threads = yield* fixture.world.query("thread.list", { all: true });
      expect(threads.threads.map((thread) => thread.name).sort()).toEqual(["impl", "lead"]);
    }).pipe(Effect.scoped),
  );
});

describe("a delegate with no parent (#771)", () => {
  it.effect(
    "parent: null makes a top-level child in the agent's project whose Reply reaches the human's inbox",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate();
        const impl = yield* agent(fixture, "alpha", "impl");
        const reply = yield* impl.link.delegate({ task: "Review it.", parent: null });
        expect(reply.isError, reply.text).toBe(false);
        expect(field(reply.text, "next")).toBe(
          "Its Reply goes to the human's inbox, not to you. Nothing comes back to you; carry on with your own work.",
        );
        const { child, process } = yield* childProcess(fixture, "general-1");
        expect(child).toMatchObject({ project: "alpha", creator: impl.thread.id });
        expect(child.parent ?? null).toBeNull();
        yield* piTurn(process, "Looks good.");
        yield* fixture.world.drain();
        const inbox = yield* fixture.regent.inbox();
        expect(inbox).toHaveLength(1);
        expect(inbox[0]!.body).toContain("Looks good.");
      }).pipe(Effect.scoped),
  );

  it.effect("with reply [creator], the agent that made it is woken", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const impl = yield* agent(fixture, "alpha", "impl");
      const reply = yield* impl.link.delegate({
        task: "Go.",
        parent: null,
        reply: ["creator"],
      });
      expect(reply.isError, reply.text).toBe(false);
      const { process } = yield* childProcess(fixture, "general-1");
      yield* piTurn(process, "Gone.");
      yield* fixture.world.drain();
      expect(impl.process.prompts).toHaveLength(2);
      expect(impl.process.prompts[1]).toContain("Gone.");
      expect(yield* fixture.regent.inbox()).toHaveLength(0);
    }).pipe(Effect.scoped),
  );

  it.effect("counts against its creator's max_live_children", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ project: "max_live_children = 1" });
      const impl = yield* agent(fixture, "alpha", "impl");
      const first = yield* impl.link.delegate({ task: "One.", parent: null });
      expect(first.isError, first.text).toBe(false);
      const second = yield* impl.link.delegate({ task: "Two.", parent: null });
      expect(second.isError).toBe(true);
      expect(second.text).toContain(
        "max_live_children (1) refuses this delegate: you already have 1 live children (general-1).",
      );
      const third = yield* impl.link.delegate({ task: "Three." });
      expect(third.isError).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("regent delegate --no-parent from an agent's shell does the same", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { thread, cli, env } = yield* agentShell(fixture);
      const run = yield* cli.run(["delegate", "--no-parent", "Review it."], {
        env,
        cwd: fixture.alpha,
      });
      expect(run.stderr).toBe("");
      expect(run.stdout).toContain("Its Reply goes to the human's inbox (`regent inbox`).");
      const child = yield* fixture.regent.show("general-1");
      expect(child).toMatchObject({ project: "alpha", creator: thread.id });
      expect(child.parent ?? null).toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("regent delegate --reply '' leaves the Reply on the child", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const { cli, env } = yield* agentShell(fixture);
      const run = yield* cli.run(["delegate", "--reply", "", "Note it.", "--json"], {
        env,
        cwd: fixture.alpha,
      });
      expect(run.stderr).toBe("");
      expect(JSON.parse(run.stdout)).toMatchObject({ replyTo: [] });
      const bad = yield* cli.run(["delegate", "--reply", "none", "Note it."], {
        env,
        cwd: fixture.alpha,
      });
      expect(bad.stderr).toContain("--reply takes parent, creator, and human");
    }).pipe(Effect.scoped),
  );
});

describe("a target's own parent (#773)", () => {
  it.effect(
    "targets {parent: lead} and {parent: null} make one child under lead and one top-level",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupDelegate({ projects: { beta: BETA } });
        const lead = yield* agent(fixture, "beta", "lead");
        const impl = yield* agent(fixture, "alpha", "impl");
        const reply = yield* impl.link.delegate({
          targets: [
            { task: "One.", name: "one", parent: "beta:lead" },
            { task: "Two.", name: "two", parent: null },
            { task: "Three.", name: "three" },
          ],
        });
        expect(reply.isError, reply.text).toBe(false);
        const one = yield* fixture.regent.show("beta:one");
        expect(one).toMatchObject({
          project: "beta",
          parent: lead.thread.id,
          creator: impl.thread.id,
        });
        const two = yield* fixture.regent.show("alpha:two");
        expect(two).toMatchObject({ project: "alpha", creator: impl.thread.id });
        expect(two.parent ?? null).toBeNull();
        const three = yield* fixture.regent.show("alpha:three");
        expect(three).toMatchObject({ parent: impl.thread.id });
        // Each child answers to its own parent, and its Reply goes there by default.
        const ids = fields(reply.text, "request_id");
        expect((yield* fixture.regent.request(ids[0]!)).recipients).toEqual(["beta:lead"]);
        expect((yield* fixture.regent.request(ids[1]!)).recipients).toEqual(["human"]);
        expect((yield* fixture.regent.request(ids[2]!)).recipients).toEqual(["alpha:impl"]);
      }).pipe(Effect.scoped),
  );

  it.effect("each target's parent gets its own notice, and the call's parent none", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ projects: { beta: BETA } });
      const lead = yield* agent(fixture, "beta", "lead");
      const impl = yield* agent(fixture, "alpha", "impl");
      // With no call parent, the command is addressed to no Thread: the notice must name its own.
      const orphanCall = yield* impl.link.delegate({
        parent: null,
        targets: [
          { task: "One.", name: "one", parent: "beta:lead" },
          { task: "Two.", name: "two" },
        ],
      });
      expect(orphanCall.isError, orphanCall.text).toBe(false);
      yield* fixture.world.drain();
      expect(yield* fixture.regent.show(lead.thread.id)).toMatchObject({ inboxCount: 1 });
      expect(yield* fixture.regent.show(impl.thread.id)).toMatchObject({ inboxCount: 0 });
      // Under the agent by default, the notice still goes to the target's parent, not the agent.
      const ownCall = yield* impl.link.delegate({
        targets: [
          { task: "Three.", name: "three", parent: "beta:lead" },
          { task: "Four.", name: "four" },
        ],
      });
      expect(ownCall.isError, ownCall.text).toBe(false);
      yield* fixture.world.drain();
      expect(yield* fixture.regent.show(lead.thread.id)).toMatchObject({ inboxCount: 2 });
      expect(yield* fixture.regent.show(impl.thread.id)).toMatchObject({ inboxCount: 0 });
    }).pipe(Effect.scoped),
  );

  it.effect("a target's parent counts its own limits, and a refusal names the target", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({
        projects: { beta: `max_live_children = 1\n${BETA}` },
      });
      yield* agent(fixture, "beta", "lead");
      const impl = yield* agent(fixture, "alpha", "impl");
      const reply = yield* impl.link.delegate({
        targets: [
          { task: "One.", parent: "beta:lead" },
          { task: "Two.", parent: "beta:lead" },
          { task: "Three." },
        ],
      });
      expect(reply.isError).toBe(true);
      expect(reply.text).toContain(
        "max_live_children (1) refuses this delegate: beta:lead already has 0 live children, and 2 of its 3 targets would make 2.",
      );
      const human = yield* impl.link.delegate({ targets: [{ task: "One.", parent: "human" }] });
      expect(human.isError).toBe(true);
      expect(human.text).toContain("targets[0].parent names a Thread, and the human is none.");
      const threads = yield* fixture.world.query("thread.list", { all: true });
      expect(threads.threads.map((thread) => thread.name).sort()).toEqual(["impl", "lead"]);
    }).pipe(Effect.scoped),
  );
});

describe("an agent's child with no parent in another project (#773)", () => {
  it.effect("is checked against the creator's own limits, whatever --project names", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({
        project: "max_live_children = 1",
        projects: { beta: `max_live_children = 5\n${BETA}` },
      });
      const { cli, env } = yield* agentShell(fixture);
      const delegate = (task: string) =>
        cli.run(["delegate", "--no-parent", "--project", "beta", task], {
          env,
          cwd: fixture.alpha,
        });
      const first = yield* delegate("One.");
      expect(first.stderr).toBe("");
      expect((yield* fixture.regent.show("beta:implementor-1")).project).toBe("beta");
      const second = yield* delegate("Two.");
      expect(second.stderr).toContain(
        "max_live_children (1) refuses this delegate: you already have 1 live children (implementor-1).",
      );
    }).pipe(Effect.scoped),
  );
});

describe("an agent's shell that cannot show its Thread (#773)", () => {
  it.effect("regent send and regent delegate are recorded as agent:unidentified", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate();
      const peer = yield* agent(fixture, "alpha", "peer");
      const { cli, env } = yield* agentShell(fixture);
      // The agent's variables, and no harness session to show which Thread it is.
      const unidentified = { REGENT_THREAD: env.REGENT_THREAD, REGENT_TOKEN: env.REGENT_TOKEN };
      const sent = yield* cli.run(["send", "peer", "Look at this."], {
        env: unidentified,
        cwd: fixture.alpha,
      });
      expect(sent.stderr).toBe("");
      yield* fixture.world.drain();
      expect(peer.process.prompts).toHaveLength(2);
      expect(peer.process.prompts[1]).toContain(
        "[regent: an agent Regent could not identify sent this Message, not the human. Its shell could not show which Thread it is, so it reads no answer.]",
      );
      const delegated = yield* cli.run(["delegate", "Review it."], {
        env: unidentified,
        cwd: fixture.alpha,
      });
      expect(delegated.stderr).toBe("");
      expect((yield* fixture.regent.show("general-1")).creator).toBe("agent:unidentified");
    }).pipe(Effect.scoped),
  );
});

describe("a batch whose targets all name their own parent (#777)", () => {
  it.effect("does not look up the call's parent, nor make it the batch's requester", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ projects: { beta: BETA } });
      const lead = yield* agent(fixture, "beta", "lead");
      // A missing default parent does not block the call: neither the client nor the daemon looks.
      const missing = yield* fixture.world.verbs.human.delegate({
        where: { project: "alpha" },
        task: "Go.",
        parent: { ref: "ghost" },
        targets: [
          { name: "one", parent: "beta:lead" },
          { name: "two", parent: null },
        ],
      });
      expect(missing.parentId).toBeUndefined();
      expect((yield* fixture.regent.show("beta:one")).parent).toBe(lead.thread.id);
      const ghostCall = yield* fixture.world.dispatch(
        "thread.delegate",
        {
          project: "alpha",
          task: "Go.",
          targets: [
            { name: "three", parent: null },
            { name: "four", parent: null },
          ],
        },
        "no-such-thread",
      );
      expect("batchId" in ghostCall).toBe(true);
      // A live default parent no target takes, given to the Daemon, cannot cancel the batch.
      const live = yield* fixture.world.dispatch(
        "thread.delegate",
        {
          project: "alpha",
          task: "Go.",
          targets: [
            { name: "five", parent: null },
            { name: "six", parent: null },
          ],
        },
        lead.thread.id,
      );
      const batchId = "batchId" in live ? live.batchId : undefined;
      expect(batchId).toBeDefined();
      const cancelled = yield* lead.link.cancel({ request_id: batchId! });
      expect(cancelled.isError, cancelled.text).toBe(true);
    }).pipe(Effect.scoped),
  );
});

describe("a batch's names, reserved per project (#777)", () => {
  it.effect("creates review in alpha and review in beta, but not two in one project", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ projects: { beta: BETA } });
      yield* agent(fixture, "beta", "lead");
      const impl = yield* agent(fixture, "alpha", "impl");
      const reply = yield* impl.link.delegate({
        task: "Review.",
        targets: [{ name: "review", parent: "beta:lead" }, { name: "review" }],
      });
      expect(reply.isError, reply.text).toBe(false);
      expect((yield* fixture.regent.show("alpha:review")).project).toBe("alpha");
      expect((yield* fixture.regent.show("beta:review")).project).toBe("beta");
      const twice = yield* impl.link.delegate({
        task: "Review.",
        targets: [
          { name: "audit", parent: "beta:lead" },
          { name: "audit" },
          { name: "audit", parent: "beta:lead" },
        ],
      });
      expect(twice).toEqual({
        isError: true,
        text: 'targets[0] ("audit") and targets[2] ("audit") share a name. Give each child its own.',
      });
    }).pipe(Effect.scoped),
  );
});

describe("a batch's workspace branches, claimed per project (#777)", () => {
  it.effect("gives review an isolated branch in alpha and in beta", () =>
    Effect.gen(function* () {
      const fixture = yield* setupDelegate({ git: true, projects: { beta: BETA } });
      initRepo(NodePath.join(NodePath.dirname(fixture.alpha), "beta"));
      yield* agent(fixture, "beta", "lead");
      const impl = yield* agent(fixture, "alpha", "impl");
      const reply = yield* impl.link.delegate({
        task: "Review.",
        isolation: "isolated",
        targets: [{ name: "review", parent: "beta:lead" }, { name: "review" }],
      });
      expect(reply.isError, reply.text).toBe(false);
      for (const ref of ["alpha:review", "beta:review"]) {
        const child = yield* fixture.regent.show(ref);
        expect(yield* fixture.regent.settled(child.id)).toMatchObject({ state: "ready" });
        expect((yield* fixture.regent.show(child.id)).workspace).toMatchObject({
          branch: "review",
        });
      }
    }).pipe(Effect.scoped),
  );
});
