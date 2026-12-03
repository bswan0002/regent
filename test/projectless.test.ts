/**
 * Threads outside any Project (#240, spec #239, ADR-0016), driven over the Daemon socket as the
 * CLI and the Adapters drive them: creation outside every Project's directories, `~/name`
 * addresses, Children that share the Parent's directory, the cross-Project rules of #229 and
 * #236 with "no Project" as one more Project, and the text an agent outside any Project reads.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Fixtures make real directories and git worktrees.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type { CreateInput } from "../src/client/Verbs.ts";
import { rejected } from "./harness.ts";
import { type DelegateFixture, gitIn, piTurn, setupDelegate } from "./delegateFixture.ts";
import { eventually, settle, waitFor } from "./probe.ts";

const PI = { harness: "pi" as const, model: "openai-codex/scratch-model" };
const HELPER_MODEL = "openai-codex/helper-model";

/** A global Role: no Project's defaults apply outside any Project. */
const HELPER = `harness = "pi"\nmodel = "${HELPER_MODEL}"\npermission_mode = "manual"\n`;

const setup = (options: Parameters<typeof setupDelegate>[0] = {}) =>
  Effect.gen(function* () {
    const fixture = yield* setupDelegate({
      ...options,
      roles: { helper: HELPER, ...options.roles },
    });
    const root = NodePath.dirname(fixture.alpha);
    /** A new directory outside every Project's, its real path. */
    const outside = (name: string) => {
      const path = NodePath.join(root, name);
      NodeFS.mkdirSync(path, { recursive: true });
      return NodeFS.realpathSync(path);
    };
    return { fixture, outside };
  });

/** A running pi Thread with a live process and Adapter, idle after its first turn. */
const agent = (fixture: DelegateFixture, input: CreateInput) =>
  Effect.gen(function* () {
    const { thread } = yield* fixture.verbs.ben.create(input);
    const process = yield* fixture.wake(fixture.pi, thread.id);
    const link = yield* fixture.linkOf(process);
    yield* piTurn(process, "Ready.");
    return { thread, process, link };
  });

/** Field `key` of a tool reply's `key: value` lines. */
const field = (text: string, key: string) =>
  text
    .split("\n")
    .find((line) => line.startsWith(`${key}: `))
    ?.slice(key.length + 2);

describe("regent new outside every Project's directories", () => {
  it.effect("makes a Thread with no Project, in that directory, named among such Threads", () =>
    Effect.gen(function* () {
      const { fixture, outside } = yield* setup();
      const scratch = outside("scratch");
      const first = (yield* fixture.verbs.ben.create({ where: { cwd: scratch }, ...PI })).thread;
      expect(first).toMatchObject({
        project: "~",
        name: "pi-1",
        cwd: scratch,
        workspace: { path: scratch, provider: "shared" },
      });
      // From another directory, the next free name among Threads outside any Project.
      const second = (yield* fixture.verbs.ben.create({ where: { cwd: outside("other") }, ...PI }))
        .thread;
      expect(second).toMatchObject({ project: "~", name: "pi-2" });
      // A Project's Thread may share the name.
      const inAlpha = (yield* fixture.verbs.ben.create({
        where: { project: "alpha" },
        name: "pi-1",
      })).thread;
      expect(inAlpha).toMatchObject({ project: "alpha", name: "pi-1" });

      expect(
        yield* rejected(fixture.verbs.ben.create({ where: { cwd: scratch }, name: "pi-2", ...PI })),
      ).toMatchObject({
        error: {
          message:
            'A live Thread outside any Project is already named "pi-2". Pick another name, or rename or archive that Thread first.',
        },
      });
    }).pipe(Effect.scoped),
  );

  it.effect("cannot be chosen from inside a Project with --project ~", () =>
    Effect.gen(function* () {
      const { fixture } = yield* setup();
      const refused = yield* rejected(
        fixture.verbs.ben.create({ where: { cwd: fixture.alpha, project: "~" }, ...PI }),
      );
      expect(refused.error.message).toContain("outside every Project's directories");
    }).pipe(Effect.scoped),
  );

  it.effect("in a git worktree of a declared Repo, makes the Thread in that Repo's Project", () =>
    Effect.gen(function* () {
      const { fixture, outside } = yield* setup({ git: true });
      const worktree = NodePath.join(outside("wt"), "alpha.feature");
      gitIn(fixture.alpha, "worktree", "add", "-q", "-b", "feature", worktree);
      const created = (yield* fixture.verbs.ben.create({ where: { cwd: worktree } })).thread;
      expect(created).toMatchObject({ project: "alpha" });
      const sub = NodePath.join(worktree, "sub");
      NodeFS.mkdirSync(sub);
      expect((yield* fixture.verbs.ben.create({ where: { cwd: sub } })).thread).toMatchObject({
        project: "alpha",
      });
      // A disabled Project still claims its worktrees, so the command is refused, not widened.
      const file = NodePath.join(fixture.configDir, "projects", "alpha.toml");
      const valid = NodeFS.readFileSync(file, "utf8");
      NodeFS.writeFileSync(file, `${valid}\nbogus = 1\n`);
      expect(
        yield* rejected(fixture.verbs.ben.create({ where: { cwd: worktree }, ...PI })),
      ).toMatchObject({
        error: { message: expect.stringContaining('Project "alpha" is disabled') },
      });
      NodeFS.writeFileSync(file, valid);
      // Another repository is no Project's.
      const other = outside("other-repo");
      gitIn(other, "init", "-q");
      expect(
        (yield* fixture.verbs.ben.create({ where: { cwd: other }, ...PI })).thread,
      ).toMatchObject({
        project: "~",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("takes only global Roles, and refuses a Role whose layout is relative", () =>
    Effect.gen(function* () {
      const { fixture, outside } = yield* setup({
        roles: { placed: `layout = "layouts/beside.sh"\nmodel = "m"\nharness = "pi"\n` },
      });
      const scratch = outside("scratch");
      const helper = (yield* fixture.verbs.ben.create({ where: { cwd: scratch }, role: "helper" }))
        .thread;
      expect(helper).toMatchObject({
        project: "~",
        harness: "pi",
        model: HELPER_MODEL,
        permissionMode: "manual",
      });
      const refused = yield* rejected(
        fixture.verbs.ben.create({ where: { cwd: scratch }, role: "placed" }),
      );
      expect(refused.error.message).toBe(
        'Role "placed"\'s layout layouts/beside.sh is a relative path, and a Thread outside any Project has no Project root to resolve it against. Make it absolute or start it with ~/.',
      );
    }).pipe(Effect.scoped),
  );
});

describe("addressing Threads outside any Project", () => {
  it.effect("~/name from anywhere; a bare name from outside looks there first", () =>
    Effect.gen(function* () {
      const { fixture, outside } = yield* setup();
      const scratch = outside("scratch");
      const loose = (yield* fixture.verbs.ben.create({
        where: { cwd: scratch },
        name: "dev",
        ...PI,
      })).thread;
      const inAlpha = (yield* fixture.verbs.ben.create({
        where: { project: "alpha" },
        name: "dev",
      })).thread;
      const only = (yield* fixture.verbs.ben.create({ where: { project: "alpha" }, name: "only" }))
        .thread;
      const resolve = (input: Record<string, string>) =>
        fixture.query("thread.resolve", input as { ref: string }).pipe(Effect.map((t) => t.id));

      expect(yield* resolve({ ref: "~/dev", cwd: fixture.alpha })).toBe(loose.id);
      expect(yield* resolve({ ref: "dev", cwd: fixture.alpha })).toBe(inAlpha.id);
      expect(yield* resolve({ ref: "dev", cwd: scratch })).toBe(loose.id);
      // None outside any Project: the unique match in any Project, as before.
      expect(yield* resolve({ ref: "only", cwd: scratch })).toBe(only.id);
      expect(yield* resolve({ ref: "only", project: "~" })).toBe(only.id);

      expect(
        yield* rejected(fixture.query("thread.resolve", { ref: "~/nope", cwd: fixture.alpha })),
      ).toMatchObject({ error: { message: 'No live Thread named "nope" outside any Project.' } });
    }).pipe(Effect.scoped),
  );
});

describe("a Thread outside any Project as Parent", () => {
  it.effect("its Child has no Project and shares its directory; isolated is refused", () =>
    Effect.gen(function* () {
      const { fixture, outside } = yield* setup({
        roles: { apart: `isolation = "isolated"\noverridable = ["isolation"]\n` },
      });
      const scratch = outside("scratch");
      const lead = yield* agent(fixture, { where: { cwd: scratch }, name: "lead", ...PI });
      const reply = yield* lead.link.delegate({ task: "Look around." });
      expect(reply.isError, reply.text).toBe(false);
      expect(field(reply.text, "thread")).toBe("general-1");
      expect(yield* fixture.query("thread.show", { ref: "~/general-1" })).toMatchObject({
        project: "~",
        parent: lead.thread.id,
        cwd: scratch,
        harness: "pi",
        model: PI.model,
      });

      const isolated = yield* lead.link.delegate({ task: "Go.", isolation: "isolated" });
      expect(isolated.isError).toBe(true);
      expect(isolated.text).toBe(
        "A Thread outside any Project has no Workspace provider, so its Child can only share its directory. Leave isolation out, or ask for shared.",
      );

      // A Role that defaults to isolated shares instead, and says so.
      const apart = yield* lead.link.delegate({ task: "Go.", role: "apart" });
      expect(apart.isError, apart.text).toBe(false);
      expect(field(apart.text, "workspace")).toBe(`${scratch} (shared)`);
      expect(field(apart.text, "workspace_note")).toBe(
        "A Thread outside any Project has no Workspace provider, so the Child shares this directory.",
      );
    }).pipe(Effect.scoped),
  );

  it.effect(
    "an agent in a Project names it with ~/name, and the Child takes no Project's defaults",
    () =>
      Effect.gen(function* () {
        const { fixture, outside } = yield* setup();
        const scratch = outside("scratch");
        const lead = yield* agent(fixture, { where: { cwd: scratch }, name: "lead", ...PI });
        const impl = yield* agent(fixture, { where: { project: "alpha" }, name: "impl" });
        const reply = yield* impl.link.delegate({
          task: "Fix it.",
          parent: "~/lead",
          role: "helper",
        });
        expect(reply.isError, reply.text).toBe(false);
        expect(field(reply.text, "thread")).toBe("~/helper-1");
        expect(field(reply.text, "next")).toBe(
          "Its Reply goes to ~/lead, its Parent, not to you. Nothing comes back to you; carry on with your own work.",
        );
        const child = yield* fixture.query("thread.show", { ref: "~/helper-1" });
        expect(child).toMatchObject({
          project: "~",
          parent: lead.thread.id,
          creator: impl.thread.id,
          cwd: scratch,
          model: HELPER_MODEL,
          permissionMode: "manual",
        });
        // The Parent's quiet notice names the Creator's Project.
        const process = yield* fixture.processOf(fixture.pi, child.id);
        yield* waitFor(() => process.prompts.length === 1);
        yield* piTurn(process, "Fixed.");
        yield* waitFor(() => lead.process.prompts.length === 2);
        expect(lead.process.prompts[1]).toContain(
          '[regent: Thread "impl" in Project "alpha" created your Child "helper-1"',
        );
        expect(lead.process.prompts[1]).toContain('not to "alpha/impl"');
      }).pipe(Effect.scoped),
  );

  it.effect(
    "an agent outside any Project creating in a Project takes that Project's defaults",
    () =>
      Effect.gen(function* () {
        const { fixture, outside } = yield* setup();
        const lead = yield* agent(fixture, {
          where: { cwd: outside("scratch") },
          name: "lead",
          ...PI,
          permissionMode: "bypassPermissions",
        });
        const created = (yield* fixture.verbs
          .of(lead.process)
          .create({ where: { project: "alpha" } })).thread;
        expect(created).toMatchObject({
          project: "alpha",
          model: "openai-codex/gpt-6.2-sol",
          creator: lead.thread.id,
        });
      }).pipe(Effect.scoped),
  );
});

describe("what an agent outside any Project reads", () => {
  it.effect("regent_threads lists Threads outside any Project; envelopes say (no Project)", () =>
    Effect.gen(function* () {
      const { fixture, outside } = yield* setup();
      const scratch = outside("scratch");
      const lead = yield* agent(fixture, { where: { cwd: scratch }, name: "lead", ...PI });
      yield* fixture.verbs.ben.create({ where: { cwd: scratch }, name: "peer", ...PI });
      const impl = yield* agent(fixture, { where: { project: "alpha" }, name: "impl" });

      const listed = yield* lead.link.threads;
      expect(listed.text.split("\n")[0]).toBe("Threads outside any Project:");
      expect(listed.text).toContain("- peer: pi");

      const roles = yield* lead.link.roles;
      expect(roles.text.split("\n")[0]).toBe("Roles outside any Project (default: general):");

      const sent = yield* impl.link.send({ to: "~/lead", body: "Hello." });
      expect(sent.isError, sent.text).toBe(false);
      yield* waitFor(() => lead.process.prompts.length === 2);
      expect(lead.process.prompts[1]).toContain('Thread "impl" in Project "alpha"');
      expect(lead.process.prompts[1]).toContain('regent_send to "alpha/impl"');

      const back = yield* lead.link.send({ to: "alpha/impl", body: "Hi." });
      expect(back.isError, back.text).toBe(false);
      yield* waitFor(() => impl.process.prompts.length === 2);
      expect(impl.process.prompts[1]).toContain('Thread "lead" (no Project)');
      expect(impl.process.prompts[1]).toContain('regent_send to "~/lead"');

      const toBen = yield* lead.link.send({ to: "human", body: "Done here." });
      expect(toBen.isError, toBen.text).toBe(false);
      const items = yield* fixture.regent.attention();
      expect(items).toContainEqual(
        expect.objectContaining({
          summary: "~/lead sent you a Message: Done here.",
          hint: 'Read it with `regent inbox`, or answer with `regent send ~/lead "..."`.',
        }),
      );
    }).pipe(Effect.scoped),
  );
});

describe("archiving a Thread outside any Project", () => {
  it.effect("leaves its directory alone", () =>
    Effect.gen(function* () {
      const { fixture, outside } = yield* setup();
      const scratch = outside("scratch");
      NodeFS.writeFileSync(NodePath.join(scratch, "notes.md"), "keep\n");
      const thread = (yield* fixture.verbs.ben.create({ where: { cwd: scratch }, ...PI })).thread;
      yield* fixture.regent.archive(thread.id);
      expect(NodeFS.readFileSync(NodePath.join(scratch, "notes.md"), "utf8")).toBe("keep\n");
      expect(
        (yield* fixture.query("thread.list", { project: "~", archived: true })).threads,
      ).toMatchObject([{ name: "pi-1", archivedAt: expect.any(String) }]);
    }).pipe(Effect.scoped),
  );
});

describe("a Thread outside any Project whose directory is missing", () => {
  it.effect(
    "raises an Attention item, holds its Inbox, and resumes when the directory is back",
    () =>
      Effect.gen(function* () {
        const { fixture, outside } = yield* setup();
        const scratch = outside("scratch");
        const { thread, process } = yield* agent(fixture, { where: { cwd: scratch }, ...PI });
        NodeFS.rmSync(scratch, { recursive: true });

        expect(
          (yield* fixture.verbs.ben.send({ to: { ref: thread.id }, body: "Are you there?" })).sent
            .outcome,
        ).toBe("woke");
        const raised = yield* eventually(fixture.regent.attention(), (items) =>
          items.some((item) => item.kind === "directory-missing"),
        );
        expect(raised.filter((item) => item.resolvedAt === null)).toEqual([
          expect.objectContaining({
            kind: "directory-missing",
            threadId: thread.id,
            thread: "~/pi-1",
            summary: expect.stringContaining(scratch),
          }),
        ]);
        // The process that ran in the old directory goes, so the next turn starts afresh.
        yield* waitFor(() => process.exited);
        expect(process.prompts).toHaveLength(1);

        // An agent's Message waits too. Ben's tries again: the directory is still gone, so a new
        // item opens.
        const peer = yield* agent(fixture, { where: { project: "alpha" }, name: "peer" });
        const fromPeer = yield* peer.link.send({ to: "~/pi-1", body: "From a peer." });
        expect(fromPeer.isError, fromPeer.text).toBe(false);
        expect(
          (yield* fixture.verbs.ben.send({ to: { ref: thread.id }, body: "Still there?" })).sent
            .outcome,
        ).toBe("woke");
        const again = yield* eventually(fixture.regent.attention(), (all) => all.length === 2);
        expect(again.filter((item) => item.resolvedAt === null)).toHaveLength(1);
        yield* settle;
        expect(fixture.pi.processes.filter((p) => p.spec.threadId === thread.id)).toHaveLength(1);

        NodeFS.mkdirSync(scratch);
        expect(
          (yield* fixture.verbs.ben.send({ to: { ref: thread.id }, body: "Back now." })).sent
            .outcome,
        ).toBe("woke");
        yield* waitFor(() => fixture.pi.latest.spec.threadId === thread.id);
        const resumed = fixture.pi.latest;
        yield* waitFor(() => resumed.prompts.length === 1);
        expect(resumed.spec.cwd).toBe(scratch);
        for (const body of ["Are you there?", "From a peer.", "Still there?", "Back now."]) {
          expect(resumed.prompts[0]).toContain(body);
        }
        const items = yield* eventually(fixture.regent.attention(), (all) =>
          all.every((item) => item.resolvedAt !== null),
        );
        expect(items).toHaveLength(2);
        for (const item of items) {
          expect(item).toMatchObject({
            kind: "directory-missing",
            resolution: "The human spoke to the Thread, so regent tries it again.",
          });
        }
      }).pipe(Effect.scoped),
  );

  it.effect("a Child's Delegate waits, and any Message runs it once the directory is back", () =>
    Effect.gen(function* () {
      const { fixture, outside } = yield* setup();
      const scratch = outside("scratch");
      const lead = yield* agent(fixture, { where: { cwd: scratch }, name: "lead", ...PI });
      const peer = yield* agent(fixture, { where: { project: "alpha" }, name: "peer" });
      NodeFS.rmSync(scratch, { recursive: true });

      // The lead's process still runs, and its Child shares the directory that is now gone.
      const reply = yield* lead.link.delegate({ task: "Look around." });
      expect(reply.isError, reply.text).toBe(false);
      const items = yield* eventually(fixture.regent.attention(), (all) =>
        all.some((item) => item.kind === "directory-missing"),
      );
      expect(items).toEqual([
        expect.objectContaining({ kind: "directory-missing", thread: "~/general-1" }),
      ]);
      expect(yield* fixture.regent.requests()).toEqual([
        expect.objectContaining({ state: "open" }),
      ]);

      NodeFS.mkdirSync(scratch);
      const sent = yield* peer.link.send({ to: "~/general-1", body: "Any luck?" });
      expect(sent.isError, sent.text).toBe(false);
      const child = yield* fixture.query("thread.show", { ref: "~/general-1" });
      yield* waitFor(() => fixture.pi.latest.spec.threadId === child.id);
      const resumed = fixture.pi.latest;
      yield* waitFor(() => resumed.prompts.length === 1);
      expect(resumed.prompts[0]).toContain("Look around.");
      expect(resumed.prompts[0]).toContain("Any luck?");
      const resolved = yield* eventually(fixture.regent.attention(), (all) =>
        all.every((item) => item.resolvedAt !== null),
      );
      expect(resolved).toEqual([
        expect.objectContaining({
          kind: "directory-missing",
          resolution: "A later delivery reached the Thread.",
        }),
      ]);
    }).pipe(Effect.scoped),
  );
});
