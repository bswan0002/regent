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
import { makeAdapterModule } from "../src/adapters/AdapterModule.ts";
import { makeHarnessRegistry } from "../src/harness/HarnessRegistry.ts";
import { makeHeadlessModule } from "../src/headless/HeadlessModule.ts";
import { makeThreadsModule } from "../src/threads/ThreadsModule.ts";
import { makeFakeDriver } from "./fakeDriver.ts";
import { unusedHiddenTui } from "./fakeHiddenTui.ts";
import { bootDaemon, connect, tempStateDir } from "./harness.ts";
import { waitFor } from "./probe.ts";

let counter = 0;
const nextId = () => `roles-cmd-${++counter}`;

const setup = Effect.gen(function* () {
  const root = yield* tempStateDir;
  const configDir = NodePath.join(root, "config");
  const alpha = NodePath.join(root, "alpha");
  for (const dir of [
    alpha,
    NodePath.join(configDir, "projects"),
    NodePath.join(configDir, "roles"),
  ]) {
    NodeFS.mkdirSync(dir, { recursive: true });
  }
  const projectFile = NodePath.join(configDir, "projects", "alpha.toml");
  const writeProject = (extra = "") =>
    NodeFS.writeFileSync(
      projectFile,
      `root = "${alpha}"\n${extra}\n[defaults]\nharness = "pi"\nmodel = "pi-model"\n`,
    );
  writeProject();
  const roleFile = (name: string) => NodePath.join(configDir, "roles", `${name}.toml`);
  const writeRole = (name: string, toml: string) => NodeFS.writeFileSync(roleFile(name), toml);

  const fake = makeFakeDriver();
  const daemon = yield* bootDaemon({
    stateDir: yield* tempStateDir,
    modules: [
      makeThreadsModule({ configDir }),
      makeHeadlessModule({
        configDir,
        harnesses: makeHarnessRegistry({ drivers: { pi: fake.driver, claude: fake.driver } }),
        hiddenTui: unusedHiddenTui,
      }),
      makeAdapterModule,
    ],
  });
  const client = yield* connect(daemon.socketPath);
  const dispatch = (type: string, payload: unknown, threadId?: string) =>
    client
      .dispatch({
        commandId: nextId(),
        type,
        ...(threadId === undefined ? {} : { threadId }),
        payload,
      })
      .pipe(
        Effect.map((reply) =>
          "error" in (reply as object) ? reply : (reply as { result: unknown }).result,
        ),
        Effect.map((value) => value as any),
      );
  const query = (name: string, input: unknown) =>
    client.call({ type: "query", name, input }).pipe(Effect.map((value) => value as any));
  const roles = () => query("role.list", { project: "alpha" });
  const create = (payload: Record<string, unknown>) =>
    dispatch("thread.create", { project: "alpha", ...payload });

  /** A running Thread, and the credentials its shell would carry. */
  const agent = (payload: Record<string, unknown>) =>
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
      const byName = Object.fromEntries(list.roles.map((role: any) => [role.name, role]));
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
      expect(byName.general.default).toBe(false);
      expect(byName.reviewer.fields).toEqual({
        model: { value: "haiku", source: "project", file: projectFile },
      });
    }),
  );

  it.effect("a global general file replaces the built-in general Role", () =>
    Effect.gen(function* () {
      const { roles, writeRole } = yield* setup;
      writeRole("general", `model = "m2"\n`);
      const list = yield* roles();
      expect(list.roles[0].fields).toEqual({
        model: expect.objectContaining({ value: "m2", source: "global" }),
      });
    }),
  );

  it.effect("a bad Role disables only that Role, naming the file, key, and problem", () =>
    Effect.gen(function* () {
      const { roles, writeRole, writeProject, roleFile, projectFile } = yield* setup;
      writeRole("good", `model = "m"\n`);
      writeRole("typo", `modle = "m"\n`);
      writeRole("tui-pi", `harness = "pi"\nborn = "tui"\n`);
      writeRole("nowhere", `harness = "nope"\n`);
      writeRole("launcher", `harness = "pi"\n[launch]\nargs = "--fast"\n`);
      writeRole("broken", `model = \n`);
      writeProject(`[roles.bad]\nisolation = "sideways"\n`);
      const list = yield* roles();
      expect(list.roles.map((role: any) => role.name)).toEqual(["general", "good"]);
      const problems = Object.fromEntries(
        list.problems.map((problem: any) => [problem.role, problem]),
      );
      expect(problems.typo).toMatchObject({ file: roleFile("typo"), key: "modle" });
      expect(problems["tui-pi"]).toMatchObject({
        file: roleFile("tui-pi"),
        key: "born",
        problem: expect.stringContaining("pi Threads cannot be born"),
      });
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
        (yield* roles()).problems.map((problem: any) => [problem.role, problem]),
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
        list.problems.map((problem: any) => [problem.role, problem.problem]),
      );
      expect(problems.positional).toContain(`"do it" is not a flag or a flag's value`);
      expect(problems.short).toContain(`"-d" has no Agent SDK option`);
      expect(problems.twice).toContain(`"--effort" is set twice. claude launches take it once.`);
      expect(problems["regent-env"]).toContain(`"REGENT_SOCKET" is one of regent's own variables`);
      expect(problems.fine).toBeUndefined();
      expect(list.roles.map((role: any) => role.name)).toContain("fine");
    }),
  );

  it.effect("a Role's [launch] is checked against an inherited Harness at creation", () =>
    Effect.gen(function* () {
      const { create, writeRole } = yield* setup;
      writeRole("short", `[launch]\nargs = ["-d"]\n`);
      // pi passes short flags through; the Agent SDK cannot.
      expect(yield* create({ role: "short" })).toMatchObject({ harness: "pi", role: "short" });
      const refused = yield* create({ role: "short", harness: "claude" });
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
  it.effect(
    "creates a Thread with the Role's Harness, model, Permission mode, born, and Layout",
    () =>
      Effect.gen(function* () {
        const { create, writeRole, alpha, query } = yield* setup;
        NodeFS.writeFileSync(NodePath.join(alpha, "layout.sh"), "#!/bin/sh\n");
        writeRole(
          "implementor",
          `harness = "claude"\nmodel = "opus"\npermission_mode = "acceptEdits"\nborn = "headless"\nlayout = "layout.sh"\n`,
        );
        const thread = yield* create({ role: "implementor" });
        expect(thread).toMatchObject({
          name: "implementor-1",
          role: "implementor",
          harness: "claude",
          model: "opus",
          permissionMode: "acceptEdits",
          layout: NodePath.join(NodeFS.realpathSync(alpha), "layout.sh"),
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

  it.effect("a Role's born is checked against an inherited Harness at creation", () =>
    Effect.gen(function* () {
      const { create, writeRole } = yield* setup;
      writeRole("tui", `born = "tui"\n`);
      const refused = yield* create({ role: "tui" });
      expect(refused.error.message).toContain("pi Threads cannot be born");
      const claude = yield* create({ role: "tui", harness: "claude" });
      expect(claude).toMatchObject({ harness: "claude", role: "tui" });
    }),
  );

  it.effect("refuses an unknown or disabled Role", () =>
    Effect.gen(function* () {
      const { create, writeRole, roleFile } = yield* setup;
      writeRole("typo", `modle = "m"\n`);
      const unknown = yield* create({ role: "ghost" });
      expect(unknown.error.message).toContain('No Role named "ghost"');
      const disabled = yield* create({ role: "typo" });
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

      const refused = yield* create({ role: "wide", from, permissionMode: "auto" });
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

  it.effect("refuses an agent's override the Role does not allow", () =>
    Effect.gen(function* () {
      const { create, writeRole, agent } = yield* setup;
      writeRole("fixed", `model = "m"\noverridable = ["isolation"]\n`);
      const { from } = yield* agent({ name: "parent" });
      const refused = yield* create({ role: "fixed", from, model: "other" });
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
