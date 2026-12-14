/**
 * Roles (#47), driven over the daemon socket as the CLI and an agent's shell drive them:
 * `regent roles` with field provenance, `regent create --role`, the permission cap, and the
 * `<regent-role>` block in the first delivered prompt.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Fixtures write real config, role, and layout files.
import { describe, expect, it } from "@effect/vitest";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import type { PayloadOf } from "../src/engine/Operation.ts";
import { mergePathEntries } from "../src/env.ts";
import type { ThreadCreate } from "../src/threads/operations.ts";
import { rejected } from "./harness.ts";
import { makeWorld } from "./world.ts";
import { createdThread, flatCreate } from "./createFixture.ts";

/** The PATH of a launch whose role sets `rolePath`: the role's, then the in-process daemon's (#497). */
const launchPathWith = (rolePath: string) => mergePathEntries(rolePath, process.env["PATH"]);

const project = (extra = "") => `${extra}\n[defaults]\nharness = "pi"\nmodel = "pi-model"\n`;

const setup = Effect.gen(function* () {
  const world = yield* makeWorld({
    projects: { alpha: project() },
    drivers: ({ pi }) => ({ pi: pi.driver, claude: pi.driver }),
  });
  const { dispatch, query } = world;
  const fake = world.pi;
  const alpha = world.dir("alpha");
  const projectFile = NodePath.join(world.configDir, "projects", "alpha.toml");
  const writeProject = (extra = "") => world.writeProject("alpha", project(extra));
  const roleFile = (name: string) => NodePath.join(world.configDir, "roles", `${name}.toml`);
  const writeRole = world.writeRole;
  const roles = () => query("role.list", { project: "alpha" });
  /**
   * A Thread from the user, or with `from` from an agent's shell with no parent, so the role is
   * resolved as that agent's (or elsewhere, the user's).
   */
  const create = (
    payload: Omit<PayloadOf<typeof ThreadCreate>, "overrides"> & Parameters<typeof flatCreate>[0],
  ) =>
    dispatch(
      "thread.create",
      flatCreate({
        project: "alpha",
        ...payload,
        ...(payload.from === undefined ? {} : { noParent: true as const }),
      }),
    ).pipe(Effect.map(createdThread));

  /** A running Thread, and the credentials its shell would carry. */
  const agent = (payload: Parameters<typeof create>[0]) =>
    Effect.gen(function* () {
      const thread = yield* create(payload);
      yield* dispatch("message.send", { body: "Start." }, thread.id);
      // Its first prompt arrives only once its lease is held, so the token is the lease's.
      const process = yield* world.processOf(fake, thread.id);
      expect(process.prompts.length).toBeGreaterThan(0);
      return {
        thread,
        from: {
          threadId: thread.id,
          token: process.spec.env["REGENT_TOKEN"]!,
          session: process.sessionRef,
        },
      };
    });

  return {
    fake,
    alpha,
    projectFile,
    writeProject,
    roleFile,
    writeRole,
    roles,
    create,
    dispatch,
    query,
    agent,
    world,
  };
});

describe("regent roles", () => {
  it.effect("lists the built-in general role as the default when nothing defines roles", () =>
    Effect.gen(function* () {
      const { roles } = yield* setup;
      const list = yield* roles();
      expect(list.project).toBe("alpha");
      expect(list.defaultRole).toBe("general");
      expect(list.problems).toEqual([]);
      expect(list.roles).toHaveLength(1);
      expect(list.roles[0]).toMatchObject({
        name: "general",
        default: true,
        fields: {
          isolation: { value: "shared", source: "built-in" },
        },
      });
    }),
  );

  it.effect("shows which fields come from the global file and which from the project file", () =>
    Effect.gen(function* () {
      const { roles, writeRole, writeProject, roleFile, projectFile } = yield* setup;
      writeRole(
        "implementor",
        `description = "Builds tickets"\nharness = "claude"\nmodel = "opus"\npermission_mode = "acceptEdits"\n`,
      );
      writeProject(
        `default_role = "implementor"\n[roles.implementor]\nmodel = "sonnet"\n[roles.reviewer]\nmodel = "haiku"\n`,
      );
      const list = yield* roles();
      expect(list.defaultRole).toBe("implementor");
      expect(list.problems).toEqual([]);
      const byName = Object.fromEntries(list.roles.map((role) => [role.name, role]));
      expect(Object.keys(byName)).toEqual(["general", "implementor", "reviewer"]);
      expect(byName.implementor).toMatchObject({
        default: true,
        fields: {
          description: { value: "Builds tickets", source: "global", file: roleFile("implementor") },
          harness: { value: "claude", source: "global" },
          model: { value: "sonnet", source: "project", file: projectFile },
          permission_mode: { value: "acceptEdits", source: "global" },
        },
      });
      expect(byName["general"]!.default).toBe(false);
      expect(byName["reviewer"]!.fields).toEqual({
        model: { value: "haiku", source: "project", file: projectFile },
      });
    }),
  );

  it.effect("lists the events a role hooks, from either layer, and none for a role without", () =>
    Effect.gen(function* () {
      const { roles, writeRole, writeProject } = yield* setup;
      writeRole("reviewer", `[hooks]\npost-archive = ["true"]\n`);
      writeProject(
        `[hooks]\npost-create = ["true"]\n[roles.reviewer.hooks]\npre-start = ["true"]\n`,
      );
      const list = yield* roles();
      const byName = Object.fromEntries(list.roles.map((role) => [role.name, role]));
      expect(byName["reviewer"]!.hookEvents).toEqual(["pre-start", "post-archive"]);
      expect(byName["reviewer"]!.fields).toEqual({});
      expect(byName["general"]).not.toHaveProperty("hookEvents");
    }),
  );

  it.effect("a global general file replaces the built-in general role", () =>
    Effect.gen(function* () {
      const { roles, writeRole } = yield* setup;
      writeRole("general", `model = "m2"\n`);
      const list = yield* roles();
      expect(list.roles[0]!.fields).toEqual({
        model: expect.objectContaining({ value: "m2", source: "global" }),
      });
    }),
  );

  it.effect("a bad role disables only that role, naming the file, key, and problem", () =>
    Effect.gen(function* () {
      const { roles, writeRole, writeProject, roleFile, projectFile } = yield* setup;
      writeRole("good", `model = "m"\n`);
      writeRole("typo", `modle = "m"\n`);
      writeRole("retired", `overridable = ["model"]\n`);
      writeRole("nowhere", `harness = "nope"\n`);
      writeRole("launcher", `harness = "pi"\n[launch]\nargs = "--fast"\n`);
      writeRole("broken", `model = \n`);
      writeProject(`[roles.bad]\nisolation = "sideways"\n`);
      const list = yield* roles();
      expect(list.roles.map((role) => role.name)).toEqual(["general", "good"]);
      const problems = Object.fromEntries(list.problems.map((problem) => [problem.role, problem]));
      expect(problems.typo).toMatchObject({ file: roleFile("typo"), key: "modle" });
      expect(problems.retired).toMatchObject({ file: roleFile("retired"), key: "overridable" });
      expect(problems.nowhere).toMatchObject({
        key: "harness",
        problem: expect.stringContaining('Unknown harness "nope"'),
      });
      expect(problems.launcher).toMatchObject({ file: roleFile("launcher"), key: "launch.args" });
      expect(problems.broken).toMatchObject({
        file: roleFile("broken"),
        problem: expect.stringContaining("line 1"),
      });
      expect(problems.bad).toMatchObject({ file: projectFile, key: "roles.bad.isolation" });
    }),
  );

  it.effect("refuses [launch] args regent sets itself, naming the flag", () =>
    Effect.gen(function* () {
      const { roles, writeRole, roleFile } = yield* setup;
      writeRole("pi-session", `harness = "pi"\n[launch]\nargs = ["--session=/tmp/x"]\n`);
      writeRole(
        "pi-model",
        `harness = "pi"\n[launch]\nargs = ["--thinking", "high", "--model", "m"]\n`,
      );
      writeRole("claude-resume", `harness = "claude"\n[launch]\nargs = ["--resume", "abc"]\n`);
      writeRole("claude-mode", `harness = "claude"\n[launch]\nargs = ["--permission-mode=plan"]\n`);
      writeRole("claude-remote", `harness = "claude"\n[launch]\nargs = ["--remote"]\n`);
      writeRole("codex-listen", `harness = "codex"\n[launch]\nargs = ["--listen=stdio://"]\n`);
      writeRole("codex-cd", `harness = "codex"\n[launch]\nargs = ["-c", "a=1", "-C", "/tmp"]\n`);
      writeRole("codex-ok", `harness = "codex"\n[launch]\nargs = ["-c", "a=1", "-c", "b=2"]\n`);
      const problems = Object.fromEntries(
        (yield* roles()).problems.map((problem) => [problem.role, problem]),
      );
      for (const [role, flag, harness] of [
        ["pi-session", "--session", "pi"],
        ["pi-model", "--model", "pi"],
        ["claude-resume", "--resume", "claude"],
        ["claude-mode", "--permission-mode", "claude"],
        ["claude-remote", "--remote", "claude"],
        ["codex-listen", "--listen", "codex"],
        ["codex-cd", "-C", "codex"],
      ] as const) {
        expect(problems[role]).toMatchObject({
          file: roleFile(role),
          key: "launch.args",
          problem: expect.stringContaining(`"${flag}" is set by Regent on ${harness} launches`),
        });
      }
      // Codex's own overrides pass, and repeat.
      expect(problems["codex-ok"]).toBeUndefined();
    }),
  );

  it.effect("refuses [launch] settings a launch cannot carry", () =>
    Effect.gen(function* () {
      const { roles, writeRole } = yield* setup;
      writeRole("positional", `harness = "pi"\n[launch]\nargs = ["--thinking", "high", "do it"]\n`);
      writeRole("short", `harness = "claude"\n[launch]\nargs = ["-d"]\n`);
      writeRole(
        "twice",
        `harness = "claude"\n[launch]\nargs = ["--effort", "high", "--effort=low"]\n`,
      );
      writeRole("regent-env", `harness = "pi"\n[launch.env]\nREGENT_SOCKET = "/tmp/s"\n`);
      writeRole(
        "fine",
        `harness = "claude"\n[launch]\nargs = ["--add-dir", "/a", "--add-dir=/b", "--effort", "high", "--debug"]\nenv = { FOO = "1" }\n`,
      );
      const list = yield* roles();
      const problems = Object.fromEntries(
        list.problems.map((problem) => [problem.role, problem.problem]),
      );
      expect(problems.positional).toContain(`"do it" is not a flag or a flag's value`);
      expect(problems.short).toContain(`"-d" has no Agent SDK option`);
      expect(problems.twice).toContain(`"--effort" is set twice. claude launches take it once.`);
      expect(problems["regent-env"]).toContain(`"REGENT_SOCKET" is one of Regent's own variables`);
      expect(problems.fine).toBeUndefined();
      expect(list.roles.map((role) => role.name)).toContain("fine");
    }),
  );

  it.effect("a role's [launch] is checked against an inherited harness at creation", () =>
    Effect.gen(function* () {
      const { create, writeRole } = yield* setup;
      writeRole("short", `[launch]\nargs = ["-d"]\n`);
      // pi passes short flags through; the Agent SDK cannot.
      expect(yield* create({ role: "short" })).toMatchObject({ harness: "pi", role: "short" });
      const refused = yield* rejected(create({ role: "short", harness: "claude" }));
      expect(refused.error.message).toContain(`"-d" has no Agent SDK option`);
    }),
  );

  it.effect("passes the role's [launch] args and env to the Thread's headless process", () =>
    Effect.gen(function* () {
      const { agent, writeRole, fake } = yield* setup;
      writeRole(
        "launcher",
        `harness = "pi"\nmodel = "m"\n[launch]\nargs = ["--thinking", "high"]\nenv = { ROLE_VAR = "yes", PATH = "/role/bin" }\n`,
      );
      const processOf = (threadId: string) =>
        fake.processes.find((candidate) => candidate.spec.threadId === threadId)!;
      const plain = yield* agent({});
      expect(processOf(plain.thread.id).spec.launchArgs).toEqual([]);
      expect(processOf(plain.thread.id).spec.env).not.toHaveProperty("ROLE_VAR");

      const { thread } = yield* agent({ role: "launcher" });
      const { spec } = processOf(thread.id);
      expect(spec.launchArgs).toEqual(["--thinking", "high"]);
      // Over the host env, under regent's own variables. Its PATH goes before the daemon's, so
      // the harness is still found (#497).
      expect(spec.env).toMatchObject({
        ROLE_VAR: "yes",
        PATH: launchPathWith("/role/bin"),
        REGENT_THREAD: thread.id,
        REGENT_HEADLESS: "1",
      });
    }),
  );

  it.effect(
    "an edit to a role's [launch] env reaches its existing Thread's next launch (#497)",
    () =>
      Effect.gen(function* () {
        const { agent, writeRole, fake, world, dispatch } = yield* setup;
        const role = (env: string) =>
          writeRole("launcher", `harness = "pi"\nmodel = "m"\n[launch]\nenv = { ${env} }\n`);
        role(`ROLE_VAR = "before", PATH = "/x"`);
        const { thread } = yield* agent({ role: "launcher" });
        const first = yield* world.processOf(fake, thread.id);
        expect(first.spec.env["ROLE_VAR"]).toBe("before");

        role(`ROLE_VAR = "after", PATH = "/y"`);
        yield* first.exit(0);
        yield* first.released;
        yield* world.drain();
        yield* dispatch("message.send", { body: "Again." }, thread.id);
        const second = yield* world.processOf(fake, thread.id);
        expect(second).not.toBe(first);
        expect(second.spec.env["ROLE_VAR"]).toBe("after");
        expect(second.spec.env["PATH"]).toBe(launchPathWith("/y"));

        // While the role is disabled, the env the Thread was created with stands in.
        writeRole("launcher", `harness = "pi"\ncolour = "red"\n`);
        yield* second.exit(0);
        yield* second.released;
        yield* world.drain();
        yield* dispatch("message.send", { body: "Once more." }, thread.id);
        const third = yield* world.processOf(fake, thread.id);
        expect(third).not.toBe(second);
        expect(third.spec.env["ROLE_VAR"]).toBe("before");
      }),
  );

  it.effect("says when the project itself is disabled", () =>
    Effect.gen(function* () {
      const { roles, writeProject, projectFile } = yield* setup;
      writeProject(`colour = "red"`);
      const list = yield* roles();
      expect(list.project).toBe("alpha");
      expect(list.projectProblem).toContain(projectFile);
      expect(list.projectProblem).toContain("colour");
    }),
  );

  it.effect("a default_role that no role defines is reported", () =>
    Effect.gen(function* () {
      const { roles, writeProject, projectFile } = yield* setup;
      writeProject(`default_role = "ghost"\n`);
      const list = yield* roles();
      expect(list.problems).toEqual([
        expect.objectContaining({ role: "ghost", file: projectFile, key: "default_role" }),
      ]);
    }),
  );
});

describe("regent create --role", () => {
  it.effect("creates a Thread with the role's harness, model, permission mode, and layout", () =>
    Effect.gen(function* () {
      const { create, writeRole, alpha, query } = yield* setup;
      NodeFS.writeFileSync(NodePath.join(alpha, "layout.sh"), "#!/bin/sh\n");
      writeRole(
        "implementor",
        `harness = "claude"\nmodel = "opus"\npermission_mode = "acceptEdits"\nlayout = "layout.sh"\n`,
      );
      const thread = yield* create({ role: "implementor" });
      expect(thread).toMatchObject({
        name: "implementor-1",
        role: "implementor",
        harness: "claude",
        model: "opus",
        permissionMode: "acceptEdits",
        layout: [NodePath.join(NodeFS.realpathSync(alpha), "layout.sh")],
      });
      const second = yield* create({ role: "implementor" });
      expect(second.name).toBe("implementor-2");
      const shown = yield* query("thread.show", { ref: thread.id });
      expect(shown).toMatchObject({ role: "implementor", harness: "claude" });
    }),
  );

  it.effect("The user's flags override any field", () =>
    Effect.gen(function* () {
      const { create, writeRole } = yield* setup;
      writeRole("narrow", `harness = "pi"\nmodel = "m"\n`);
      const thread = yield* create({ role: "narrow", model: "other" });
      expect(thread).toMatchObject({ model: "other" });
    }),
  );

  it.effect("a role that still sets born is disabled, and says the hidden TUI was retired", () =>
    Effect.gen(function* () {
      const { create, roles, writeRole, writeProject, roleFile, projectFile } = yield* setup;
      writeRole("tui", `harness = "claude"\nborn = "tui"\n`);
      writeProject(`[roles.local]\nborn = "headless"\n`);
      const problems = Object.fromEntries(
        (yield* roles()).problems.map((problem) => [problem.role, problem]),
      );
      const retired = expect.stringContaining(
        "no longer runs a Claude Thread's first turn in a hidden TUI",
      );
      expect(problems.tui).toMatchObject({ file: roleFile("tui"), key: "born", problem: retired });
      expect(problems.local).toMatchObject({
        file: projectFile,
        key: "roles.local.born",
        problem: retired,
      });
      const refused = yield* rejected(create({ role: "tui" }));
      expect(refused.error.message).toContain("`born` was removed");
      expect(refused.error.message).toContain("Delete the key");
    }),
  );

  it.effect("refuses an unknown or disabled role", () =>
    Effect.gen(function* () {
      const { create, writeRole, roleFile } = yield* setup;
      writeRole("typo", `modle = "m"\n`);
      const unknown = yield* rejected(create({ role: "ghost" }));
      expect(unknown.error.message).toContain('No role named "ghost"');
      const disabled = yield* rejected(create({ role: "typo" }));
      expect(disabled.error.message).toContain(roleFile("typo"));
      expect(disabled.error.message).toContain("modle");
    }),
  );

  it.effect("without --role, starts from general with the project's defaults", () =>
    Effect.gen(function* () {
      const { create } = yield* setup;
      const thread = yield* create({});
      expect(thread).toMatchObject({
        name: "general-1",
        role: "general",
        harness: "pi",
        model: "pi-model",
        permissionMode: "auto",
        layout: null,
      });
    }),
  );
});

describe("permission modes from an agent's shell", () => {
  it.effect("general inherits the creating agent's harness, model, and mode", () =>
    Effect.gen(function* () {
      const { create, agent } = yield* setup;
      const { from } = yield* agent({
        name: "parent",
        model: "parent-model",
        permissionMode: "plan",
      });
      const child = yield* create({ from });
      expect(child).toMatchObject({ harness: "pi", model: "parent-model", permissionMode: "plan" });
    }),
  );

  // ADR-0020: the agent's mode caps nothing; elsewhere the project's defaults apply as they would
  // for the user.
  it.effect("in another project, takes that project's defaults, uncapped by the agent's mode", () =>
    Effect.gen(function* () {
      const { create, agent, world } = yield* setup;
      world.writeProject(
        "beta",
        `[defaults]\nharness = "claude"\nmodel = "beta-model"\npermission_mode = "bypassPermissions"\n`,
      );
      const { thread, from } = yield* agent({
        name: "parent",
        model: "parent-model",
        permissionMode: "acceptEdits",
      });
      const created = yield* create({ project: "beta", from });
      expect(created).toMatchObject({
        project: "beta",
        name: "general-1",
        harness: "claude",
        model: "beta-model",
        permissionMode: "bypassPermissions",
        creator: thread.id,
      });
      expect(created.steppedDownFrom).toBeUndefined();
    }),
  );

  it.effect("in another project, takes an explicit mode broader than its default", () =>
    Effect.gen(function* () {
      const { create, agent, world } = yield* setup;
      world.writeProject(
        "beta",
        `[defaults]\nharness = "pi"\nmodel = "beta-model"\npermission_mode = "manual"\n`,
      );
      const { from } = yield* agent({ name: "parent", permissionMode: "manual" });
      expect(
        yield* create({ project: "beta", from, permissionMode: "bypassPermissions" }),
      ).toMatchObject({ permissionMode: "bypassPermissions" });
    }),
  );

  it.effect("an agent's override beats the role's field, and the fields it leaves out stay", () =>
    Effect.gen(function* () {
      const { create, writeRole, agent } = yield* setup;
      writeRole("fixed", `model = "m"\neffort = "low"\npermission_mode = "plan"\n`);
      const { from } = yield* agent({ name: "parent" });
      expect(yield* create({ role: "fixed", from })).toMatchObject({
        model: "m",
        effort: "low",
        permissionMode: "plan",
      });
      expect(yield* create({ role: "fixed", from, effort: "high" })).toMatchObject({
        model: "m",
        effort: "high",
        permissionMode: "plan",
      });
    }),
  );
});

describe("effort (#808)", () => {
  it.effect("takes the role's effort, which a per-call override beats, and launches with it", () =>
    Effect.gen(function* () {
      const { create, writeRole, roles, roleFile, dispatch, world, fake } = yield* setup;
      writeRole("deep", `harness = "pi"\neffort = "high"\n`);
      const deep = yield* create({ role: "deep" });
      expect(deep).toMatchObject({ harness: "pi", effort: "high" });
      expect(yield* create({ role: "deep", effort: "low" })).toMatchObject({ effort: "low" });
      // A Thread with no effort anywhere has none, and runs at its harness's own default.
      expect(yield* create({})).toMatchObject({ effort: null });
      const listed = (yield* roles()).roles.find((role) => role.name === "deep");
      expect(listed?.fields.effort).toEqual({
        value: "high",
        source: "global",
        file: roleFile("deep"),
      });

      yield* dispatch("message.send", { body: "Start." }, deep.id);
      expect((yield* world.processOf(fake, deep.id)).spec.effort).toBe("high");
    }),
  );

  it.effect("an agent's override to another harness still has to fit that harness", () =>
    Effect.gen(function* () {
      const { create, writeRole, agent } = yield* setup;
      writeRole("pinned", `harness = "pi"\nmodel = "m"\neffort = "minimal"\n`);
      writeRole("short", `harness = "pi"\n[launch]\nargs = ["-d"]\n`);
      const { from } = yield* agent({ name: "parent" });
      const toClaude = { harness: "claude", model: "claude-opus-5-5" } as const;
      const effort = yield* rejected(create({ role: "pinned", from, ...toClaude }));
      expect(effort.error.message).toBe(
        'The claude harness takes effort low, medium, high, xhigh, or max, not "minimal" (role "pinned"\'s effort).',
      );
      const launch = yield* rejected(create({ role: "short", from, ...toClaude }));
      expect(launch.error.message).toContain('Role "short" does not fit the claude harness.');
      expect(yield* create({ role: "pinned", from, ...toClaude, effort: "medium" })).toMatchObject({
        ...toClaude,
        effort: "medium",
      });
    }),
  );

  it.effect("inherits a same-harness creator's effort, never another harness's", () =>
    Effect.gen(function* () {
      const { create, writeRole, agent, world } = yield* setup;
      world.writeProject("alpha", `[defaults]\nharness = "pi"\neffort = "medium"\n`);
      writeRole("claude-child", `harness = "claude"\n`);
      expect(yield* create({})).toMatchObject({ effort: "medium" });
      const { from } = yield* agent({ name: "parent", effort: "minimal" });
      expect(yield* create({ from })).toMatchObject({ harness: "pi", effort: "minimal" });
      // pi's `minimal` never reaches Claude: the child takes the project's default.
      expect(yield* create({ role: "claude-child", from })).toMatchObject({
        harness: "claude",
        effort: "medium",
      });
    }),
  );

  it.effect("checks Claude's and pi's levels, and passes Codex's through", () =>
    Effect.gen(function* () {
      const { create, world } = yield* setup;
      const typo = yield* rejected(create({ harness: "claude", effort: "hgih" }));
      expect(typo.error.message).toBe(
        'The claude harness takes effort low, medium, high, xhigh, or max, not "hgih".',
      );
      const piOnly = yield* rejected(create({ harness: "claude", effort: "minimal" }));
      expect(piOnly.error.message).toContain('not "minimal"');
      expect(yield* create({ harness: "pi", effort: "minimal" })).toMatchObject({
        effort: "minimal",
      });
      const pi = yield* rejected(create({ harness: "pi", effort: "ultra" }));
      expect(pi.error.message).toBe(
        'The pi harness takes effort off, minimal, low, medium, high, xhigh, or max, not "ultra".',
      );
      expect(yield* create({ harness: "codex", effort: "none" })).toMatchObject({
        harness: "codex",
        effort: "none",
      });
      world.writeProject("alpha", `[defaults]\nharness = "claude"\neffort = "off"\n`);
      const fromDefaults = yield* rejected(create({}));
      expect(fromDefaults.error.message).toContain(`not "off" (the project's [defaults].effort)`);
    }),
  );

  it.effect("refuses an effort on a role whose [launch] args set it too", () =>
    Effect.gen(function* () {
      const { create, writeRole } = yield* setup;
      writeRole("claude-args", `harness = "claude"\n[launch]\nargs = ["--effort", "high"]\n`);
      writeRole("pi-args", `harness = "pi"\n[launch]\nargs = ["--thinking=high"]\n`);
      // With no Thread effort, the role's args stand.
      expect(yield* create({ role: "claude-args" })).toMatchObject({ effort: null });
      const claude = yield* rejected(create({ role: "claude-args", effort: "low" }));
      expect(claude.error.message).toContain("The role's [launch] args pass --effort");
      const pi = yield* rejected(create({ role: "pi-args", effort: "low" }));
      expect(pi.error.message).toContain("The role's [launch] args pass --thinking");
    }),
  );
});

describe("Role instructions", () => {
  it.effect("open the first delivered prompt as a <regent-role> block, and only the first", () =>
    Effect.gen(function* () {
      const { create, writeRole, dispatch, fake, world } = yield* setup;
      writeRole("reviewer", `instructions = """\nReview carefully.\nBe brief.\n"""\n`);
      const thread = yield* create({ role: "reviewer" });
      yield* dispatch("message.send", { body: "Review PR 7." }, thread.id);
      yield* world.drain();
      expect(fake.prompts).toHaveLength(1);
      expect(fake.prompts[0]).toBe(
        `<regent-role name="reviewer">\nReview carefully.\nBe brief.\n</regent-role>\n\nReview PR 7.`,
      );
      const process = fake.latest;
      yield* process.startTurn;
      yield* process.endTurn("completed", "Done.");
      yield* process.handled;
      yield* dispatch("message.send", { body: "And PR 8." }, thread.id);
      yield* world.drain();
      expect(fake.prompts).toHaveLength(2);
      expect(fake.prompts[1]).toBe("And PR 8.");
    }),
  );

  it.effect("are the role's as the config sets them when the first prompt is sent (#497)", () =>
    Effect.gen(function* () {
      const { create, writeRole, dispatch, fake, world } = yield* setup;
      writeRole("reviewer", `instructions = "Review carefully."\n`);
      const thread = yield* create({ role: "reviewer" });
      writeRole("reviewer", `instructions = "Review quickly."\n`);
      yield* dispatch("message.send", { body: "Review PR 7." }, thread.id);
      yield* world.drain();
      expect(fake.prompts[0]).toBe(
        `<regent-role name="reviewer">\nReview quickly.\n</regent-role>\n\nReview PR 7.`,
      );
    }),
  );

  it.effect("fall back to the Thread's copy while its role is disabled (#497)", () =>
    Effect.gen(function* () {
      const { create, writeRole, dispatch, fake, world } = yield* setup;
      writeRole("reviewer", `instructions = "Review carefully."\n`);
      const thread = yield* create({ role: "reviewer" });
      writeRole("reviewer", `instructions = "Review quickly."\ncolour = "red"\n`);
      yield* dispatch("message.send", { body: "Review PR 7." }, thread.id);
      yield* world.drain();
      expect(fake.prompts[0]).toBe(
        `<regent-role name="reviewer">\nReview carefully.\n</regent-role>\n\nReview PR 7.`,
      );
    }),
  );
});
