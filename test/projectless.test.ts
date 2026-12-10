/**
 * Threads outside any project (#240, spec #239, ADR-0016), driven over the daemon socket as the
 * CLI and the adapters drive them: creation outside every project's directories, `:name`
 * addresses, children that share the parent's directory, the cross-project rules of #229 and
 * #236 with "no project" as one more project, and the text an agent outside any project reads.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Fixtures make real directories and git worktrees.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type { CreateInput } from "../src/client/Verbs.ts";
import { rejected } from "./harness.ts";
import { type CreateFixture, gitIn, piTurn, setupCreate, single } from "./createFixture.ts";

const PI = { harness: "pi" as const, model: "openai-codex/scratch-model" };
const HELPER_MODEL = "openai-codex/helper-model";

/** A global role: no project's defaults apply outside any project. */
const HELPER = `harness = "pi"\nmodel = "${HELPER_MODEL}"\npermission_mode = "manual"\n`;

const setup = (options: Parameters<typeof setupCreate>[0] = {}) =>
  Effect.gen(function* () {
    const fixture = yield* setupCreate({
      ...options,
      roles: { helper: HELPER, ...options.roles },
    });
    const root = NodePath.dirname(fixture.alpha);
    /** A new directory outside every project's, its real path. */
    const outside = (name: string) => {
      const path = NodePath.join(root, name);
      NodeFS.mkdirSync(path, { recursive: true });
      return NodeFS.realpathSync(path);
    };
    return { fixture, outside };
  });

/** A running pi Thread with a live process and adapter, idle after its first turn. */
const agent = (fixture: CreateFixture, input: CreateInput) =>
  Effect.gen(function* () {
    const { thread } = single(yield* fixture.world.verbs.human.create(input));
    const process = yield* fixture.world.wake(fixture.world.pi, thread.id);
    const link = yield* fixture.world.linkOf(process);
    yield* piTurn(process, "Ready.");
    return { thread, process, link };
  });

/** Field `key` of a tool reply's `key: value` lines. */
const field = (text: string, key: string) =>
  text
    .split("\n")
    .find((line) => line.startsWith(`${key}: `))
    ?.slice(key.length + 2);

describe("regent create outside every project's directories", () => {
  it.effect("makes a Thread with no project, in that directory, named among such Threads", () =>
    Effect.gen(function* () {
      const { fixture, outside } = yield* setup();
      const scratch = outside("scratch");
      const first = (yield* fixture.world.verbs.human.create({
        where: { cwd: scratch },
        overrides: PI,
      })).thread;
      expect(first).toMatchObject({
        project: "~",
        name: "general-1",
        cwd: scratch,
        workspace: { path: scratch, provider: "shared" },
      });
      // From another directory, the next free name among Threads outside any project.
      const second = (yield* fixture.world.verbs.human.create({
        where: { cwd: outside("other") },
        overrides: PI,
      })).thread;
      expect(second).toMatchObject({ project: "~", name: "general-2" });
      // A project's Thread may share the name.
      const inAlpha = (yield* fixture.world.verbs.human.create({
        where: { project: "alpha" },
        name: "general-1",
      })).thread;
      expect(inAlpha).toMatchObject({ project: "alpha", name: "general-1" });

      expect(
        yield* rejected(
          fixture.world.verbs.human.create({
            where: { cwd: scratch },
            name: "general-2",
            overrides: PI,
          }),
        ),
      ).toMatchObject({
        error: {
          message:
            'A live Thread outside any project is already named "general-2". Pick another name, or rename or archive that Thread first.',
        },
      });
    }).pipe(Effect.scoped),
  );

  it.effect("cannot be chosen from inside a project with --project ~", () =>
    Effect.gen(function* () {
      const { fixture } = yield* setup();
      const refused = yield* rejected(
        fixture.world.verbs.human.create({
          where: { cwd: fixture.alpha, project: "~" },
          overrides: PI,
        }),
      );
      expect(refused.error.message).toContain("outside every project's directories");
    }).pipe(Effect.scoped),
  );

  it.effect("in a git worktree of a declared repo, makes the Thread in that repo's project", () =>
    Effect.gen(function* () {
      const { fixture, outside } = yield* setup({ git: true });
      const worktree = NodePath.join(outside("wt"), "alpha.feature");
      gitIn(fixture.alpha, "worktree", "add", "-q", "-b", "feature", worktree);
      const sub = NodePath.join(worktree, "sub");
      NodeFS.mkdirSync(sub);
      // A shared Thread there would run in alpha's root, so it is refused (#756).
      expect(
        yield* rejected(fixture.world.verbs.human.create({ where: { cwd: sub } })),
      ).toMatchObject({
        error: { message: expect.stringContaining("is a worktree of project alpha") },
      });
      const created = (yield* fixture.world.verbs.human.create({
        where: { cwd: sub },
        isolation: "isolated",
        branch: "feature",
      })).thread;
      expect(created).toMatchObject({ project: "alpha" });
      // A disabled project still claims its worktrees, so the command is refused, not widened.
      const file = NodePath.join(fixture.world.configDir, "projects", "alpha.toml");
      const valid = NodeFS.readFileSync(file, "utf8");
      NodeFS.writeFileSync(file, `${valid}\nbogus = 1\n`);
      expect(
        yield* rejected(
          fixture.world.verbs.human.create({ where: { cwd: worktree }, overrides: PI }),
        ),
      ).toMatchObject({
        error: { message: expect.stringContaining('Project "alpha" is disabled') },
      });
      NodeFS.writeFileSync(file, valid);
      // Another repository is no project's.
      const other = outside("other-repo");
      gitIn(other, "init", "-q");
      expect(
        (yield* fixture.world.verbs.human.create({ where: { cwd: other }, overrides: PI })).thread,
      ).toMatchObject({
        project: "~",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("takes only global roles, and refuses a role whose layout is relative", () =>
    Effect.gen(function* () {
      const { fixture, outside } = yield* setup({
        roles: { placed: `layout = "layouts/beside.sh"\nmodel = "m"\nharness = "pi"\n` },
      });
      const scratch = outside("scratch");
      const helper = (yield* fixture.world.verbs.human.create({
        where: { cwd: scratch },
        role: "helper",
      })).thread;
      expect(helper).toMatchObject({
        project: "~",
        harness: "pi",
        model: HELPER_MODEL,
        permissionMode: "manual",
      });
      const refused = yield* rejected(
        fixture.world.verbs.human.create({ where: { cwd: scratch }, role: "placed" }),
      );
      expect(refused.error.message).toBe(
        'Role "placed"\'s layout layouts/beside.sh is a relative path, and a Thread outside any project has no project root to resolve it against. Make it absolute or start it with ~/.',
      );
    }).pipe(Effect.scoped),
  );
});

describe("addressing Threads outside any project", () => {
  it.effect(":name from anywhere; a bare name from outside looks there first", () =>
    Effect.gen(function* () {
      const { fixture, outside } = yield* setup();
      const scratch = outside("scratch");
      const loose = (yield* fixture.world.verbs.human.create({
        where: { cwd: scratch },
        name: "dev",
        overrides: PI,
      })).thread;
      const inAlpha = (yield* fixture.world.verbs.human.create({
        where: { project: "alpha" },
        name: "dev",
      })).thread;
      const only = (yield* fixture.world.verbs.human.create({
        where: { project: "alpha" },
        name: "only",
      })).thread;
      const resolve = (input: Record<string, string>) =>
        fixture.world
          .query("thread.resolve", input as { ref: string })
          .pipe(Effect.map((t) => t.id));

      expect(yield* resolve({ ref: ":dev", cwd: fixture.alpha })).toBe(loose.id);
      expect(yield* resolve({ ref: "dev", cwd: fixture.alpha })).toBe(inAlpha.id);
      expect(yield* resolve({ ref: "dev", cwd: scratch })).toBe(loose.id);
      // None outside any project: the unique match in any project, as before.
      expect(yield* resolve({ ref: "only", cwd: scratch })).toBe(only.id);
      expect(yield* resolve({ ref: "only", project: "~" })).toBe(only.id);

      expect(
        yield* rejected(
          fixture.world.query("thread.resolve", { ref: ":nope", cwd: fixture.alpha }),
        ),
      ).toMatchObject({ error: { message: 'No live Thread named "nope" outside any project.' } });

      // The forms before #750 are refused, and the refusal names the new one.
      const refusal = (ref: string) =>
        rejected(fixture.world.query("thread.resolve", { ref, cwd: fixture.alpha })).pipe(
          Effect.map((r) => r.error.message),
        );
      expect(yield* refusal("~/dev")).toBe(
        '"~/dev" is the old address form. Use ":dev". Address a Thread as name in your own project, project:name in another, or :name outside any project.',
      );
      expect(yield* refusal("alpha/dev")).toContain(
        'If you meant Thread "dev" in project "alpha", address it as alpha:dev.',
      );
    }).pipe(Effect.scoped),
  );

  it.effect("a Thread name may hold /, and project:name finds it (#750)", () =>
    Effect.gen(function* () {
      const { fixture, outside } = yield* setup();
      const login = (yield* fixture.world.verbs.human.create({
        where: { project: "alpha" },
        name: "feat/login",
      })).thread;
      const loose = (yield* fixture.world.verbs.human.create({
        where: { cwd: outside("scratch") },
        name: "scratch",
        overrides: PI,
      })).thread;
      const resolve = (ref: string) =>
        fixture.world
          .query("thread.resolve", { ref, cwd: outside("elsewhere") })
          .pipe(Effect.map((t) => t.id));
      expect(yield* resolve("alpha:feat/login")).toBe(login.id);
      expect(yield* resolve("feat/login")).toBe(login.id);
      expect(yield* resolve(":scratch")).toBe(loose.id);
      const refused = yield* rejected(
        fixture.world.verbs.human.create({ where: { project: "alpha" }, name: "a:b" }),
      );
      expect(refused.error.message).toContain('"a:b" is not a valid Thread name: it holds ":"');
    }).pipe(Effect.scoped),
  );
});

describe("regent create from a role whose isolation is isolated, outside any project (#720)", () => {
  it.effect("runs in that directory and says so; asking for isolated is refused", () =>
    Effect.gen(function* () {
      const { fixture, outside } = yield* setup({
        roles: { apart: `isolation = "isolated"\n${HELPER}` },
      });
      const scratch = outside("scratch");
      const made = yield* fixture.world.verbs.human.create({
        where: { cwd: scratch },
        role: "apart",
      });
      expect(made.thread).toMatchObject({
        project: "~",
        cwd: scratch,
        workspace: { path: scratch, provider: "shared", state: "ready" },
      });
      expect(made.workspace.note).toBe(
        "A Thread outside any project has no workspace provider, so the Thread runs in this directory.",
      );

      const refused = yield* rejected(
        fixture.world.verbs.human.create({ where: { cwd: scratch }, isolation: "isolated" }),
      );
      expect(refused).toMatchObject({
        error: {
          message:
            "A Thread outside any project has no workspace provider, so the Thread can only run in the directory it is created in. Leave isolation out, or ask for shared.",
        },
      });
    }).pipe(Effect.scoped),
  );
});

describe("a Thread outside any project as parent", () => {
  it.effect("its child has no project and shares its directory; isolated is refused", () =>
    Effect.gen(function* () {
      const { fixture, outside } = yield* setup({
        roles: { apart: `isolation = "isolated"\noverridable = ["isolation"]\n` },
      });
      const scratch = outside("scratch");
      const lead = yield* agent(fixture, { where: { cwd: scratch }, name: "lead", overrides: PI });
      const reply = yield* lead.link.create({ task: "Look around." });
      expect(reply.isError, reply.text).toBe(false);
      expect(field(reply.text, "thread")).toBe("general-1");
      expect(yield* fixture.world.query("thread.show", { ref: ":general-1" })).toMatchObject({
        project: "~",
        parent: lead.thread.id,
        cwd: scratch,
        harness: "pi",
        model: PI.model,
      });

      const isolated = yield* lead.link.create({ task: "Go.", isolation: "isolated" });
      expect(isolated.isError).toBe(true);
      expect(isolated.text).toBe(
        "A Thread outside any project has no workspace provider, so the Thread can only run in the directory it is created in. Leave isolation out, or ask for shared.",
      );

      // A role that defaults to isolated shares instead, and says so.
      const apart = yield* lead.link.create({ task: "Go.", role: "apart" });
      expect(apart.isError, apart.text).toBe(false);
      expect(field(apart.text, "workspace")).toBe(`${scratch} (shared)`);
      expect(field(apart.text, "workspace_note")).toBe(
        "A Thread outside any project has no workspace provider, so the Thread runs in this directory.",
      );
    }).pipe(Effect.scoped),
  );

  it.effect(
    "an agent in a project names it with :name, and the child takes no project's defaults",
    () =>
      Effect.gen(function* () {
        const { fixture, outside } = yield* setup();
        const scratch = outside("scratch");
        const lead = yield* agent(fixture, {
          where: { cwd: scratch },
          name: "lead",
          overrides: PI,
        });
        const impl = yield* agent(fixture, { where: { project: "alpha" }, name: "impl" });
        const reply = yield* impl.link.create({
          task: "Fix it.",
          parent: ":lead",
          role: "helper",
        });
        expect(reply.isError, reply.text).toBe(false);
        expect(field(reply.text, "thread")).toBe(":helper-1");
        expect(field(reply.text, "next")).toBe(
          "Its Reply goes to :lead, its parent, not to you. Nothing comes back to you; carry on with your own work.",
        );
        const child = yield* fixture.world.query("thread.show", { ref: ":helper-1" });
        expect(child).toMatchObject({
          project: "~",
          parent: lead.thread.id,
          creator: impl.thread.id,
          cwd: scratch,
          model: HELPER_MODEL,
          permissionMode: "manual",
        });
        // The parent's quiet notice names the creator's project.
        const process = yield* fixture.world.processOf(fixture.world.pi, child.id);
        expect(process.prompts).toHaveLength(1);
        yield* piTurn(process, "Fixed.");
        yield* fixture.world.drain();
        expect(lead.process.prompts).toHaveLength(2);
        expect(lead.process.prompts[1]).toContain(
          '[regent: Thread "impl" in project "alpha" created your child "helper-1"',
        );
        expect(lead.process.prompts[1]).toContain('not to "alpha:impl"');
      }).pipe(Effect.scoped),
  );

  it.effect(
    "an agent outside any project creating in a project takes that project's defaults",
    () =>
      Effect.gen(function* () {
        const { fixture, outside } = yield* setup();
        const lead = yield* agent(fixture, {
          where: { cwd: outside("scratch") },
          name: "lead",
          overrides: { ...PI, permissionMode: "bypassPermissions" },
        });
        // Its default parent is itself, outside any project: the call must say where it sits.
        const refused = yield* rejected(
          fixture.world.verbs.of(lead.process).create({ where: { project: "alpha" } }),
        );
        expect(refused.error.message).toBe(
          "A child is created in its parent's project, and its parent, you, is outside any project. To create a Thread in project alpha, give it no parent (--no-parent, or parent null), or a parent there.",
        );
        const created = (yield* fixture.world.verbs
          .of(lead.process)
          .create({ where: { project: "alpha" }, parent: null })).thread;
        expect(created).toMatchObject({
          project: "alpha",
          model: "openai-codex/gpt-6.2-sol",
          creator: lead.thread.id,
        });
      }).pipe(Effect.scoped),
  );
});

describe("what an agent outside any project reads", () => {
  it.effect("regent_threads lists Threads outside any project; envelopes say (no project)", () =>
    Effect.gen(function* () {
      const { fixture, outside } = yield* setup();
      const scratch = outside("scratch");
      const lead = yield* agent(fixture, { where: { cwd: scratch }, name: "lead", overrides: PI });
      yield* fixture.world.verbs.human.create({
        where: { cwd: scratch },
        name: "peer",
        overrides: PI,
      });
      const impl = yield* agent(fixture, { where: { project: "alpha" }, name: "impl" });

      const listed = yield* lead.link.threads;
      expect(listed.text.split("\n")[0]).toBe("Threads outside any project:");
      expect(listed.text).toContain("- peer: pi");

      const roles = yield* lead.link.roles;
      expect(roles.text.split("\n")[0]).toBe("Roles outside any project (default: general):");

      const sent = yield* impl.link.send({ to: ":lead", body: "Hello." });
      expect(sent.isError, sent.text).toBe(false);
      yield* fixture.world.drain();
      expect(lead.process.prompts).toHaveLength(2);
      expect(lead.process.prompts[1]).toContain('Thread "impl" in project "alpha"');
      expect(lead.process.prompts[1]).toContain('regent_send to "alpha:impl"');

      const back = yield* lead.link.send({ to: "alpha:impl", body: "Hi." });
      expect(back.isError, back.text).toBe(false);
      yield* fixture.world.drain();
      expect(impl.process.prompts).toHaveLength(2);
      expect(impl.process.prompts[1]).toContain('Thread "lead" (no project)');
      expect(impl.process.prompts[1]).toContain('regent_send to ":lead"');

      const toHuman = yield* lead.link.send({ to: "human", body: "Done here." });
      expect(toHuman.isError, toHuman.text).toBe(false);
      const items = yield* fixture.world.regent.attention(true);
      expect(items).toContainEqual(
        expect.objectContaining({
          summary: ":lead sent you a Message: Done here.",
          hint: 'Read it with `regent inbox`, or answer with `regent send :lead "..."`.',
        }),
      );
    }).pipe(Effect.scoped),
  );
});

describe("archiving a Thread outside any project", () => {
  it.effect("leaves its directory alone", () =>
    Effect.gen(function* () {
      const { fixture, outside } = yield* setup();
      const scratch = outside("scratch");
      NodeFS.writeFileSync(NodePath.join(scratch, "notes.md"), "keep\n");
      const thread = (yield* fixture.world.verbs.human.create({
        where: { cwd: scratch },
        overrides: PI,
      })).thread;
      yield* fixture.world.regent.archive(thread.id);
      expect(NodeFS.readFileSync(NodePath.join(scratch, "notes.md"), "utf8")).toBe("keep\n");
      expect(
        (yield* fixture.world.query("thread.list", { project: "~", archived: true })).threads,
      ).toMatchObject([{ name: "general-1", archivedAt: expect.any(String) }]);
    }).pipe(Effect.scoped),
  );
});

describe("a Thread outside any project whose directory is missing", () => {
  it.effect(
    "raises an attention item, holds its inbox, and resumes when the directory is back",
    () =>
      Effect.gen(function* () {
        const { fixture, outside } = yield* setup();
        const scratch = outside("scratch");
        const { thread, process } = yield* agent(fixture, {
          where: { cwd: scratch },
          overrides: PI,
        });
        NodeFS.rmSync(scratch, { recursive: true });

        expect(
          (yield* fixture.world.verbs.human.send({
            to: { ref: thread.id },
            body: "Are you there?",
          })).sent.outcome,
        ).toBe("woke");
        yield* fixture.world.drain();
        const raised = yield* fixture.world.regent.attention(true);
        expect(raised.filter((item) => item.resolvedAt === null)).toEqual([
          expect.objectContaining({
            kind: "directory-missing",
            threadId: thread.id,
            thread: ":general-1",
            summary: expect.stringContaining(scratch),
          }),
        ]);
        // The process that ran in the old directory goes, so the next turn starts afresh.
        expect(process.exited).toBe(true);
        expect(process.prompts).toHaveLength(1);

        // An agent's Message waits too. The user's tries again: the directory is still gone, so a new
        // item opens.
        const peer = yield* agent(fixture, { where: { project: "alpha" }, name: "peer" });
        const fromPeer = yield* peer.link.send({ to: ":general-1", body: "From a peer." });
        expect(fromPeer.isError, fromPeer.text).toBe(false);
        expect(
          (yield* fixture.world.verbs.human.send({ to: { ref: thread.id }, body: "Still there?" }))
            .sent.outcome,
        ).toBe("woke");
        yield* fixture.world.drain();
        const again = yield* fixture.world.regent.attention(true);
        expect(again).toHaveLength(2);
        expect(again.filter((item) => item.resolvedAt === null)).toHaveLength(1);
        expect(
          fixture.world.pi.processes.filter((p) => p.spec.threadId === thread.id),
        ).toHaveLength(1);

        NodeFS.mkdirSync(scratch);
        expect(
          (yield* fixture.world.verbs.human.send({ to: { ref: thread.id }, body: "Back now." }))
            .sent.outcome,
        ).toBe("woke");
        yield* fixture.world.drain();
        const resumed = fixture.world.pi.latest;
        expect(resumed.spec.threadId).toBe(thread.id);
        expect(resumed.prompts).toHaveLength(1);
        expect(resumed.spec.cwd).toBe(scratch);
        for (const body of ["Are you there?", "From a peer.", "Still there?", "Back now."]) {
          expect(resumed.prompts[0]).toContain(body);
        }
        const items = yield* fixture.world.regent.attention(true);
        expect(items.filter((item) => item.resolvedAt === null)).toEqual([]);
        expect(items).toHaveLength(2);
        for (const item of items) {
          expect(item).toMatchObject({
            kind: "directory-missing",
            resolution: "The human spoke to the Thread, so Regent tries it again.",
          });
        }
      }).pipe(Effect.scoped),
  );

  it.effect("a child's create waits, and any Message runs it once the directory is back", () =>
    Effect.gen(function* () {
      const { fixture, outside } = yield* setup();
      const scratch = outside("scratch");
      const lead = yield* agent(fixture, { where: { cwd: scratch }, name: "lead", overrides: PI });
      const peer = yield* agent(fixture, { where: { project: "alpha" }, name: "peer" });
      NodeFS.rmSync(scratch, { recursive: true });

      // The lead's process still runs, and its child shares the directory that is now gone.
      const reply = yield* lead.link.create({ task: "Look around." });
      expect(reply.isError, reply.text).toBe(false);
      yield* fixture.world.drain();
      const items = yield* fixture.world.regent.attention(true);
      expect(items).toEqual([
        expect.objectContaining({ kind: "directory-missing", thread: ":general-1" }),
      ]);
      expect(yield* fixture.regent.requests()).toEqual([
        expect.objectContaining({ state: "open" }),
      ]);

      NodeFS.mkdirSync(scratch);
      const sent = yield* peer.link.send({ to: ":general-1", body: "Any luck?" });
      expect(sent.isError, sent.text).toBe(false);
      const child = yield* fixture.world.query("thread.show", { ref: ":general-1" });
      yield* fixture.world.drain();
      const resumed = fixture.world.pi.latest;
      expect(resumed.spec.threadId).toBe(child.id);
      expect(resumed.prompts).toHaveLength(1);
      expect(resumed.prompts[0]).toContain("Look around.");
      expect(resumed.prompts[0]).toContain("Any luck?");
      const resolved = yield* fixture.world.regent.attention(true);
      expect(resolved).toEqual([
        expect.objectContaining({
          kind: "directory-missing",
          resolution: "A later delivery reached the Thread.",
        }),
      ]);
    }).pipe(Effect.scoped),
  );
});
