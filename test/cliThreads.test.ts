/**
 * The Thread commands, `regent tui`, `regent delegate` with several targets, and Ben's attention and Inbox, run against a real Daemon process. These spawn
 * `bin/regent.ts` against a temp state directory and the real Daemon process it starts.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Runs the real CLI and Daemon as subprocesses against a temporary state directory.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { runCli } from "./cliProcess.ts";
import { stateDirPerTest } from "./cliFixture.ts";

const { newStateDir, stopFirst } = stateDirPerTest();

describe("regent Thread commands", () => {
  it("default to the Project of the cwd and print JSON with --json", async () => {
    const root = newStateDir();
    const project = NodePath.join(root, "proj");
    NodeFS.mkdirSync(NodePath.join(project, "sub"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(root, "config", "projects"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(root, "config", "projects", "demo.toml"),
      `root = "${project}"\n[defaults]\nmodel = "opus"\n`,
    );
    const env = {
      REGENT_STATE_DIR: NodePath.join(root, "state"),
      REGENT_CONFIG_DIR: NodePath.join(root, "config"),
    };
    // Stopped before `root`, which holds it, is removed.
    stopFirst(env.REGENT_STATE_DIR);
    const cwd = NodePath.join(project, "sub");
    const json = async (args: ReadonlyArray<string>) => {
      const run = await runCli([...args, "--json"], env, cwd);
      expect(run.stderr).toBe("");
      expect(run.code).toBe(0);
      return JSON.parse(run.stdout);
    };

    const created = await json(["new"]);
    expect(created).toMatchObject({ project: "demo", name: "claude-1", model: "opus" });
    expect(await json(["list"])).toMatchObject({
      project: "demo",
      threads: [{ id: created.id }],
      problems: [],
    });
    expect(await json(["show", "claude-1"])).toMatchObject({ id: created.id, lease: null });
    expect(await json(["budget", "claude-1"])).toEqual({
      thread: "demo/claude-1",
      threadId: created.id,
      left: 20,
      budget: 20,
      held: 0,
    });
    expect(await json(["budget", "claude-1", "--reset"])).toEqual({
      thread: "demo/claude-1",
      threadId: created.id,
      left: 20,
      released: 0,
    });
    expect(await json(["rename", "demo/claude-1", "lead"])).toMatchObject({
      id: created.id,
      name: "lead",
    });
    expect(await json(["archive", "lead"])).toMatchObject({
      archived: [{ id: created.id, archivedAt: expect.any(String) }],
    });

    const missing = await runCli(["show", "leda"], env, cwd);
    expect(missing.code).toBe(1);
    expect(missing.stdout).toBe("");
    expect(missing.stderr).toBe('regent: No live Thread named "leda" in Project "demo".\n');
  });
});

describe("regent outside every Project's directories", () => {
  it("makes a Thread with no Project there, and finds it as ~/name even when the shell expands ~", async () => {
    const root = NodeFS.realpathSync(newStateDir());
    const config = NodePath.join(root, "config");
    const home = NodePath.join(root, "home");
    const scratch = NodePath.join(root, "scratch");
    for (const dir of [
      NodePath.join(config, "projects"),
      home,
      scratch,
      NodePath.join(root, "demo"),
    ]) {
      NodeFS.mkdirSync(dir, { recursive: true });
    }
    NodeFS.writeFileSync(
      NodePath.join(config, "projects", "demo.toml"),
      `root = "${NodePath.join(root, "demo")}"\n[defaults]\nmodel = "opus"\n`,
    );
    const env = {
      REGENT_STATE_DIR: NodePath.join(root, "state"),
      REGENT_CONFIG_DIR: config,
      HOME: home,
    };
    stopFirst(env.REGENT_STATE_DIR);

    const created = await runCli(["new", "--name", "scratch", "--model", "opus"], env, scratch);
    expect(created.stderr).toBe("");
    expect(created.stdout.split("\n")[1]).toBe(
      `It belongs to no Project, so only global Roles, limits, and Hooks apply, and it runs in ${scratch} for life.`,
    );

    const list = await runCli(["list"], env, scratch);
    expect(list.stdout.split("\n")[1]).toMatch(/^scratch\s+~\s+claude\s/);

    // An unquoted ~/scratch reaches regent as $HOME/scratch.
    const shown = await runCli(
      ["show", NodePath.join(home, "scratch")],
      env,
      NodePath.join(root, "demo"),
    );
    expect(shown.stderr).toBe("");
    expect(shown.stdout).toContain("Thread ~/scratch\n");
    expect(shown.stdout).toContain("  Project          none\n");
    expect(shown.stdout).toContain(`  cwd              ${scratch}\n`);

    const empty = await runCli(["list", "--project", home], env, NodePath.join(root, "demo"));
    expect(empty.stdout).toMatch(/^NAME\s+PROJECT/);
  });
});

describe("regent tui", () => {
  it("shows the Project of the cwd, --project's, or with --all or outside any Project, every one", async () => {
    const root = newStateDir();
    const config = NodePath.join(root, "config");
    NodeFS.mkdirSync(NodePath.join(config, "projects"), { recursive: true });
    for (const name of ["demo", "other"]) {
      NodeFS.mkdirSync(NodePath.join(root, name), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(config, "projects", `${name}.toml`),
        `root = "${NodePath.join(root, name)}"\n[defaults]\nmodel = "opus"\n`,
      );
    }
    const env = { REGENT_STATE_DIR: NodePath.join(root, "state"), REGENT_CONFIG_DIR: config };
    // Stopped before `root`, which holds it, is removed.
    stopFirst(env.REGENT_STATE_DIR);
    const json = async (args: ReadonlyArray<string>, cwd: string) => {
      const run = await runCli([...args, "--json"], env, cwd);
      expect(run.stderr).toBe("");
      expect(run.code).toBe(0);
      return JSON.parse(run.stdout) as {
        project: string | null;
        threads: ReadonlyArray<{ project: string; name: string }>;
      };
    };
    const shown = async (args: ReadonlyArray<string>, cwd: string) => {
      const fleet = await json(["tui", ...args], cwd);
      return {
        project: fleet.project,
        threads: fleet.threads.map((t) => `${t.project}/${t.name}`),
      };
    };
    const demo = NodePath.join(root, "demo");
    await json(["new", "--name", "ours"], demo);
    await json(["new", "--name", "theirs", "--project", "other"], demo);

    expect(await shown([], demo)).toEqual({ project: "demo", threads: ["demo/ours"] });
    expect(await shown(["--project", "other"], demo)).toEqual({
      project: "other",
      threads: ["other/theirs"],
    });
    const every = { project: null, threads: ["demo/ours", "other/theirs"] };
    expect(await shown(["--all"], demo)).toEqual(every);
    expect(await shown([], root)).toEqual(every);

    const unknown = await runCli(["tui", "--project", "nope", "--json"], env, demo);
    expect(unknown.code).toBe(1);
    expect(JSON.parse(unknown.stdout).error.message).toContain('"nope"');
  });

  it("refuses to open Threads from an agent's shell, but prints --json there", async () => {
    const env = { REGENT_STATE_DIR: newStateDir() };
    const agent = { ...env, REGENT_THREAD: "thread-1", REGENT_TOKEN: "token" };
    const refused = await runCli(["tui"], agent);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("Only the human can open Threads from regent tui");
    const json = await runCli(["tui", "--json"], agent);
    expect(json.stderr).toBe("");
    expect(JSON.parse(json.stdout)).toEqual({ project: null, threads: [], attention: [] });
  });
});

describe("regent delegate with several targets", () => {
  /** A Project, and `regent delegate ... --json` in it, expected to fail: its message. */
  const delegateProject = () => {
    const root = newStateDir();
    const project = NodePath.join(root, "proj");
    NodeFS.mkdirSync(project, { recursive: true });
    NodeFS.mkdirSync(NodePath.join(root, "config", "projects"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(root, "config", "projects", "demo.toml"),
      `root = "${project}"\n[defaults]\nmodel = "opus"\n`,
    );
    const env = {
      REGENT_STATE_DIR: NodePath.join(root, "state"),
      REGENT_CONFIG_DIR: NodePath.join(root, "config"),
    };
    stopFirst(env.REGENT_STATE_DIR);
    const fail = async (args: ReadonlyArray<string>) => {
      const run = await runCli(["delegate", ...args, "--json"], env, project);
      expect(run.code).toBe(1);
      return (JSON.parse(run.stdout) as { error: { message: string } }).error.message;
    };
    return { root, fail };
  };

  it("checks the tasks and a --targets file before it asks the Daemon", async () => {
    const { root, fail } = delegateProject();
    expect(await fail([])).toBe("Give a task, or --targets.");
    const bad = NodePath.join(root, "bad.json");
    NodeFS.writeFileSync(bad, "[{");
    expect(await fail(["--targets", bad])).toContain(`--targets ${bad} is not JSON`);
    const targets = NodePath.join(root, "targets.json");
    NodeFS.writeFileSync(
      targets,
      JSON.stringify([{ task: "One." }, { overrides: { colour: "red" } }]),
    );
    expect(await fail(["--targets", targets])).toBe(
      "targets[1] cannot override colour. Overridable fields: harness, model, permission_mode, layout (if the Role allows them).",
    );
    NodeFS.writeFileSync(targets, JSON.stringify([{ task: "One." }]));
    expect(await fail(["--targets", targets, "One.", "Two."])).toBe(
      "Give the targets either as tasks or in --targets, not both.",
    );
  });

  // The Daemon names the target that fails a check, so each task reached it as a target.
  it("sends several tasks, or a --targets file, to the Daemon as targets", async () => {
    const { root, fail } = delegateProject();
    expect(await fail(["--name", "x", "One.", "Two."])).toBe(
      "name names one Child. Give each target its own name instead.",
    );
    expect(await fail(["One.", "Two.", "--role", "nobody", "--wake", "each"])).toMatch(
      /^targets\[0\]: No Role/,
    );
    const targets = NodePath.join(root, "targets.json");
    NodeFS.writeFileSync(
      targets,
      JSON.stringify([{ task: "One." }, { task: "Two.", name: "two", role: "nobody" }]),
    );
    expect(await fail(["--targets", targets, "--wake", "all"])).toMatch(
      /^targets\[1\] \("two"\): No Role/,
    );
  });
});

describe("regent attention and inbox", () => {
  it("show nothing needs Ben on a new Daemon", async () => {
    const env = { REGENT_STATE_DIR: newStateDir(), REGENT_CONFIG_DIR: newStateDir() };
    const attention = await runCli(["attention", "--json"], env);
    expect(attention.stderr).toBe("");
    expect(JSON.parse(attention.stdout)).toEqual({ items: [] });
    expect((await runCli(["attention"], env)).stdout).toBe("Nothing needs your attention.\n");
    expect(JSON.parse((await runCli(["inbox", "--json"], env)).stdout)).toEqual({ messages: [] });
    expect((await runCli(["inbox"], env)).stdout).toBe("Your Inbox is empty.\n");
  });
});
