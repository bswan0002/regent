/**
 * Roles (#47), driven over the Daemon socket as the CLI and an agent's shell drive them:
 * `regent roles` with field provenance, `regent new --role`, the Permission cap, and the
 * `<regent-role>` block in the first delivered prompt.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Fixtures write real config, Role, and Layout files.
import { describe, expect, it } from "@effect/vitest";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import type { PayloadOf } from "../src/engine/Operation.ts";
import type { ThreadCreate } from "../src/threads/operations.ts";
import { rejected } from "./harness.ts";
import { waitFor } from "./probe.ts";
import { makeWorld } from "./world.ts";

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
  const create = (payload: PayloadOf<typeof ThreadCreate>) =>
    dispatch("thread.create", { project: "alpha", ...payload });

  /** A running Thread, and the credentials its shell would carry. */
  const agent = (payload: PayloadOf<typeof ThreadCreate>) =>
    Effect.gen(function* () {
      const thread = yield* create(payload);
      yield* dispatch("message.send", { body: "Start." }, thread.id);
      // Its first prompt arrives only once its Lease is held, so the token is the Lease's.
      const processOf = () =>
        fake.processes.find((candidate) => candidate.spec.threadId === thread.id);
      yield* waitFor(() => (processOf()?.prompts.length ?? 0) > 0);
      const process = processOf()!;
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
  it.effect("lists the built-in general Role as the default when nothing defines Roles", () =>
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
          overridable: { source: "built-in" },
        },
      });
    }),
  );

  it.effect("shows which fields come from the global file and which from the Project file", () =>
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

  it.effect("a global general file replaces the built-in general Role", () =>
    Effect.gen(function* () {
      const { roles, writeRole } = yield* setup;
      writeRole("general", `model = "m2"\n`);
      const list = yield* roles();
      expect(list.roles[0]!.fields).toEqual({
        model: expect.objectContaining({ value: "m2", source: "global" }),
      });
    }),
  );

  it.effect("a bad Role disables only that Role, naming the file, key, and problem", () =>
    Effect.gen(function* () {
      const { roles, writeRole, writeProject, roleFile, projectFile } = yield* setup;
      writeRole("good", `model = "m"\n`);
      writeRole("typo", `modle = "m"\n`);
      writeRole("nowhere", `harness = "nope"\n`);
      writeRole("launcher", `harness = "pi"\n[launch]\nargs = "--fast"\n`);
      writeRole("broken", `model = \n`);
      writeProject(`[roles.bad]\nisolation = "sideways"\n`);
      const list = yield* roles();
      expect(list.roles.map((role) => role.name)).toEqual(["general", "good"]);
      const problems = Object.fromEntries(list.problems.map((problem) => [problem.role, problem]));
      expect(problems.typo).toMatchObject({ file: roleFile("typo"), key: "modle" });
      expect(problems.nowhere).toMatchObject({
        key: "harness",
        problem: expect.stringContaining('Unknown Harness "nope"'),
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
          problem: expect.stringContaining(`"${flag}" is set by regent on ${harness} launches`),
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
      expect(problems["regent-env"]).toContain(`"REGENT_SOCKET" is one of regent's own variables`);
      expect(problems.fine).toBeUndefined();
      expect(list.roles.map((role) => role.name)).toContain("fine");
    }),
  );

  it.effect("a Role's [launch] is checked against an inherited Harness at creation", () =>
    Effect.gen(function* () {
      const { create, writeRole } = yield* setup;
      writeRole("short", `[launch]\nargs = ["-d"]\n`);
      // pi passes short flags through; the Agent SDK cannot.
      expect(yield* create({ role: "short" })).toMatchObject({ harness: "pi", role: "short" });
      const refused = yield* rejected(create({ role: "short", harness: "claude" }));
      expect(refused.error.message).toContain(`"-d" has no Agent SDK option`);
    }),
  );

  it.effect("passes the Role's [launch] args and env to the Thread's Headless process", () =>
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
      // Over the host env, under regent's own variables.
      expect(spec.env).toMatchObject({
        ROLE_VAR: "yes",
        PATH: "/role/bin",
        REGENT_THREAD: thread.id,
        REGENT_HEADLESS: "1",
      });
    }),
  );

  it.effect("says when the Project itself is disabled", () =>
    Effect.gen(function* () {
      const { roles, writeProject, projectFile } = yield* setup;
      writeProject(`colour = "red"`);
      const list = yield* roles();
      expect(list.project).toBe("alpha");
      expect(list.projectProblem).toContain(projectFile);
      expect(list.projectProblem).toContain("colour");
    }),
  );

  it.effect("a default_role that no Role defines is reported", () =>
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

describe("regent new --role", () => {
  it.effect("creates a Thread with the Role's Harness, model, Permission mode, and Layout", () =>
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

  it.effect("Ben's flags override any field, and he is uncapped", () =>
    Effect.gen(function* () {
      const { create, writeRole } = yield* setup;
      writeRole("narrow", `harness = "pi"\nmodel = "m"\npermission_mode = "plan"\n`);
      const thread = yield* create({
        role: "narrow",
        model: "other",
        permissionMode: "bypassPermissions",
      });
      expect(thread).toMatchObject({ model: "other", permissionMode: "bypassPermissions" });
    }),
  );

  it.effect("a Role that still sets born is disabled, and says the hidden TUI was retired", () =>
    Effect.gen(function* () {
      const { create, roles, writeRole, writeProject, roleFile, projectFile } = yield* setup;
      writeRole("tui", `harness = "claude"\nborn = "tui"\n`);
      writeRole("lets", `overridable = ["model", "born"]\n`);
      writeProject(`[roles.local]\nborn = "headless"\n`);
      const problems = Object.fromEntries(
        (yield* roles()).problems.map((problem) => [problem.role, problem]),
      );
      const retired = expect.stringContaining(
        "no longer runs a Claude Thread's first turn in a hidden TUI",
      );
      expect(problems.tui).toMatchObject({ file: roleFile("tui"), key: "born", problem: retired });
      expect(problems.lets).toMatchObject({
        file: roleFile("lets"),
        key: "overridable",
        problem: retired,
      });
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

  it.effect("refuses an unknown or disabled Role", () =>
    Effect.gen(function* () {
      const { create, writeRole, roleFile } = yield* setup;
      writeRole("typo", `modle = "m"\n`);
      const unknown = yield* rejected(create({ role: "ghost" }));
      expect(unknown.error.message).toContain('No Role named "ghost"');
      const disabled = yield* rejected(create({ role: "typo" }));
      expect(disabled.error.message).toContain(roleFile("typo"));
      expect(disabled.error.message).toContain("modle");
    }),
  );

  it.effect("without --role, starts from general with the Project's defaults", () =>
    Effect.gen(function* () {
      const { create } = yield* setup;
      const thread = yield* create({});
      expect(thread).toMatchObject({
        name: "pi-1",
        role: "general",
        harness: "pi",
        model: "pi-model",
        permissionMode: "auto",
        layout: null,
      });
    }),
  );
});

describe("the Permission cap from an agent's shell", () => {
  it.effect("steps an inherited broader mode down, and refuses an explicit one", () =>
    Effect.gen(function* () {
      const { create, writeRole, agent } = yield* setup;
      writeRole(
        "wide",
        `permission_mode = "bypassPermissions"\noverridable = ["permission_mode"]\n`,
      );
      const { from } = yield* agent({ name: "parent", permissionMode: "acceptEdits" });

      const stepped = yield* create({ role: "wide", from });
      expect(stepped).toMatchObject({
        permissionMode: "acceptEdits",
        steppedDownFrom: "bypassPermissions",
      });

      const refused = yield* rejected(create({ role: "wide", from, permissionMode: "auto" }));
      expect(refused.error.message).toContain("broader than acceptEdits");

      const narrower = yield* create({ role: "wide", from, permissionMode: "manual" });
      expect(narrower).toMatchObject({ permissionMode: "manual" });
    }),
  );

  it.effect("general inherits the creating agent's Harness, model, and mode", () =>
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

  it.effect("in another Project, takes that Project's defaults, capped by the agent's mode", () =>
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
      // beta's Harness and model, not the agent's; beta's mode, stepped down to the agent's.
      expect(created).toMatchObject({
        project: "beta",
        name: "claude-1",
        harness: "claude",
        model: "beta-model",
        permissionMode: "acceptEdits",
        steppedDownFrom: "bypassPermissions",
        creator: thread.id,
      });
    }),
  );

  it.effect(
    "in another Project, refuses a mode broader than its default, though the agent's allows it",
    () =>
      Effect.gen(function* () {
        const { create, agent, world } = yield* setup;
        world.writeProject(
          "beta",
          `[defaults]\nharness = "pi"\nmodel = "beta-model"\npermission_mode = "manual"\n`,
        );
        const { from } = yield* agent({ name: "parent", permissionMode: "bypassPermissions" });
        const refused = yield* rejected(create({ project: "beta", from, permissionMode: "auto" }));
        expect(refused.error.message).toContain(
          'Permission mode auto is broader than manual, the narrower of your mode (bypassPermissions) and Role "general"\'s default (manual), so it is refused.',
        );
        expect(yield* create({ project: "beta", from })).toMatchObject({
          permissionMode: "manual",
        });
      }),
  );

  it.effect("refuses an agent's override the Role does not allow", () =>
    Effect.gen(function* () {
      const { create, writeRole, agent } = yield* setup;
      writeRole("fixed", `model = "m"\noverridable = ["isolation"]\n`);
      const { from } = yield* agent({ name: "parent" });
      const refused = yield* rejected(create({ role: "fixed", from, model: "other" }));
      expect(refused.error.message).toContain('Role "fixed" does not let an agent override model');
    }),
  );
});

describe("Role instructions", () => {
  it.effect("open the first delivered prompt as a <regent-role> block, and only the first", () =>
    Effect.gen(function* () {
      const { create, writeRole, dispatch, fake } = yield* setup;
      writeRole("reviewer", `instructions = """\nReview carefully.\nBe brief.\n"""\n`);
      const thread = yield* create({ role: "reviewer" });
      yield* dispatch("message.send", { body: "Review PR 7." }, thread.id);
      yield* waitFor(() => fake.prompts.length === 1);
      expect(fake.prompts[0]).toBe(
        `<regent-role name="reviewer">\nReview carefully.\nBe brief.\n</regent-role>\n\nReview PR 7.`,
      );
      const process = fake.latest;
      yield* process.startTurn;
      yield* process.endTurn("completed", "Done.");
      yield* process.handled;
      yield* dispatch("message.send", { body: "And PR 8." }, thread.id);
      yield* waitFor(() => fake.prompts.length === 2);
      expect(fake.prompts[1]).toBe("And PR 8.");
    }),
  );
});
