/**
 * The CLI starting and stopping a real Daemon process. These spawn `bin/regent.ts`
 * against a temp state directory, so they cover the detached spawn, the lock race, and
 * the environment the Daemon actually runs with.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Runs the real CLI and Daemon as subprocesses against a temporary state directory.
// @effect-diagnostics globalDate:off -- Times a real Daemon subprocess, which no TestClock reaches.
// @effect-diagnostics globalTimers:off -- Waits real time for a subprocess that must not appear.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { BUILD_VERSION } from "../src/protocol.ts";
import { daemonsFor, isAlive, runCli } from "./cliProcess.ts";

const stateDirs: Array<string> = [];
const newStateDir = () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rg-"));
  stateDirs.push(dir);
  return dir;
};

afterEach(async () => {
  for (const dir of stateDirs.splice(0)) {
    await runCli(["daemon", "stop"], { REGENT_STATE_DIR: dir });
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

const statusOf = async (env: Record<string, string>) => {
  const run = await runCli(["daemon", "status", "--json"], env);
  expect(run.stderr).toBe("");
  expect(run.code).toBe(0);
  return JSON.parse(run.stdout) as {
    pid: number;
    build: string;
    protocol: number;
    threads: number;
  };
};

describe("regent daemon", () => {
  it("status starts the Daemon when none is running and reports pid, version, and Thread count", async () => {
    const env = { REGENT_STATE_DIR: newStateDir() };

    const first = await statusOf(env);
    const second = await statusOf(env);

    expect(first).toMatchObject({ build: BUILD_VERSION, protocol: 4, threads: 0 });
    expect(BUILD_VERSION).toMatch(/^[0-9a-f]+@\d+$/);
    expect(isAlive(first.pid)).toBe(true);
    expect(second.pid).toBe(first.pid);
  });

  it("status prints a readable summary without --json", async () => {
    const env = { REGENT_STATE_DIR: newStateDir() };
    const run = await runCli(["daemon", "status"], env);
    expect(run.code).toBe(0);
    expect(run.stdout).toMatch(
      /^regent Daemon running: pid \d+, version [0-9a-f]+ \(committed \d{4}-\d\d-\d\dT[\d:]+Z\), protocol 4, 0 Threads\n$/,
    );
  });

  it("stop shuts the Daemon down within the grace period", async () => {
    const env = { REGENT_STATE_DIR: newStateDir() };
    const { pid } = await statusOf(env);

    // oxlint-disable-next-line regent/no-wall-clock-in-tests -- times a real Daemon subprocess, which no TestClock reaches.
    const started = Date.now();
    const run = await runCli(["daemon", "stop", "--json"], env);

    expect(run.code).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ stopped: true, pid, via: "request" });
    expect(isAlive(pid)).toBe(false);
    // oxlint-disable-next-line regent/no-wall-clock-in-tests -- times a real Daemon subprocess, which no TestClock reaches.
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("stop says in plain text which Daemon it stopped", async () => {
    const env = { REGENT_STATE_DIR: newStateDir() };
    const { pid } = await statusOf(env);

    const run = await runCli(["daemon", "stop"], env);

    expect(run.code).toBe(0);
    expect(run.stdout).toBe(`regent Daemon stopped (pid ${pid}).\n`);
  });

  it("stop with no Daemon running says so and starts nothing", async () => {
    const env = { REGENT_STATE_DIR: newStateDir() };
    const run = await runCli(["daemon", "stop", "--json"], env);
    expect(run.code).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ stopped: false });
    expect(NodeFS.existsSync(NodePath.join(env.REGENT_STATE_DIR, "daemon.sock"))).toBe(false);
  });

  it("explains a state directory too long for the socket, without a stack trace", async () => {
    const env = {
      REGENT_STATE_DIR: NodePath.join(
        newStateDir(),
        "a-state-directory-name-long-enough-".repeat(3),
      ),
    };
    const run = await runCli(["daemon", "status"], env);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain(NodePath.join(env.REGENT_STATE_DIR, "daemon.sock"));
    expect(run.stderr).toContain("REGENT_STATE_DIR");
    expect(run.stderr).not.toMatch(/\n\s+at /);
  });

  it("starts exactly one Daemon when two CLIs race with none running", async () => {
    const env = { REGENT_STATE_DIR: newStateDir() };

    const [a, b, c] = await Promise.all([statusOf(env), statusOf(env), statusOf(env)]);

    expect(b.pid).toBe(a.pid);
    expect(c.pid).toBe(a.pid);

    // No Daemon a racing CLI started may come up later, once the winner has stopped.
    await runCli(["daemon", "stop"], env);
    // oxlint-disable-next-line regent/no-real-time-wait-in-tests -- proves no orphan Daemon starts later; an absence marks no event to await.
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect(daemonsFor(env.REGENT_STATE_DIR)).toEqual([]);
  });

  it("starts the Daemon detached, without the Claude session variables of the shell that started it", async () => {
    const env = {
      REGENT_STATE_DIR: newStateDir(),
      CLAUDECODE: "1",
      CLAUDE_CODE_SESSION_ID: "parent-session",
      CLAUDE_CONFIG_DIR: "/tmp/regent-test-claude-config",
    };
    const { pid } = await statusOf(env);

    // macOS and Linux `ps` print a process's environment after its command with `e`.
    const ps = NodeChildProcess.execFileSync("ps", ["eww", "-o", "command=", "-p", String(pid)], {
      encoding: "utf8",
    });
    expect(ps).not.toContain("CLAUDECODE=");
    expect(ps).not.toContain("CLAUDE_CODE_SESSION_ID=");
    expect(ps).toContain("CLAUDE_CONFIG_DIR=/tmp/regent-test-claude-config");

    // Its own process group, so a signal to the starting terminal's group misses it.
    const pgid = NodeChildProcess.execFileSync("ps", ["-o", "pgid=", "-p", String(pid)], {
      encoding: "utf8",
    }).trim();
    expect(Number(pgid)).toBe(pid);
  });
});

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
    stateDirs.unshift(env.REGENT_STATE_DIR);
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
    stateDirs.unshift(env.REGENT_STATE_DIR);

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
    stateDirs.unshift(env.REGENT_STATE_DIR);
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
    stateDirs.unshift(env.REGENT_STATE_DIR);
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

describe("regent --json failures", () => {
  /** Runs a failing command with `--json`: one JSON object on stdout, exit code 1. */
  const failure = async (
    args: ReadonlyArray<string>,
    env: Record<string, string>,
    cwd?: string,
  ) => {
    const run = await runCli([...args, "--json"], env, cwd);
    expect(run.code).toBe(1);
    expect(run.stdout.endsWith("\n")).toBe(true);
    expect(run.stdout.trimEnd().split("\n")).toHaveLength(1);
    return { ...run, json: JSON.parse(run.stdout) as { error: Record<string, string> } };
  };

  it("print Daemon rejections, unknown names, and config errors as JSON", async () => {
    const root = newStateDir();
    NodeFS.mkdirSync(NodePath.join(root, "config", "projects"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(root, "config", "projects", "broken.toml"), "root = 5\n");
    const env = {
      REGENT_STATE_DIR: NodePath.join(root, "state"),
      REGENT_CONFIG_DIR: NodePath.join(root, "config"),
    };
    stateDirs.unshift(env.REGENT_STATE_DIR);

    const unknownThread = await failure(["show", "leda"], env, root);
    expect(unknownThread.json).toEqual({
      error: {
        tag: "CallFailed",
        code: "rejected",
        message: 'No live Thread named "leda" anywhere.',
      },
    });
    expect(unknownThread.stderr).toBe("");
    // The verbs' own errors for a name that matches no Thread print as the Daemon's rejection.
    for (const args of [
      ["send", "leda", "Hi."],
      ["stop", "leda"],
      ["delegate", "--parent", "leda", "Go."],
    ]) {
      expect((await failure(args, env, root)).json).toEqual(unknownThread.json);
    }

    expect((await failure(["new", "--project", "nope"], env, root)).json).toMatchObject({
      error: { tag: "CallFailed", code: "rejected", message: expect.stringContaining('"nope"') },
    });
    expect((await failure(["new", "--project", "broken"], env, root)).json).toMatchObject({
      error: {
        tag: "CallFailed",
        code: "rejected",
        message: expect.stringContaining("disabled by an invalid config file"),
      },
    });
    expect((await failure(["workspace", "rm", "impl"], env, root)).json).toEqual({
      error: {
        tag: "CallFailed",
        code: "rejected",
        message: 'No Thread "impl" has an isolated Workspace.',
      },
    });
  });

  it("print parse errors as JSON, with the help on stderr", async () => {
    const env = { REGENT_STATE_DIR: newStateDir() };
    expect((await failure(["bogus"], env)).json.error.tag).toBe("UnknownSubcommand");
    const missing = await failure(["show"], env);
    expect(missing.json).toEqual({
      error: { tag: "MissingArgument", message: "Missing required argument: thread" },
    });
    expect(missing.stderr).toContain("USAGE");
    expect((await failure(["new", "--harness", "nope"], env)).json.error).toMatchObject({
      tag: "InvalidValue",
      message: expect.stringContaining('Expected: "claude" | "pi"'),
    });
  });

  it("print connection failures as JSON", async () => {
    const longDir = NodePath.join(newStateDir(), "a-state-directory-name-long-enough-".repeat(3));
    const tooLong = await failure(["daemon", "status"], { REGENT_STATE_DIR: longDir });
    expect(tooLong.json.error).toMatchObject({ tag: "SocketPathTooLong" });
    expect(tooLong.stderr).toBe("");

    // A database the Daemon cannot open, so it exits at start.
    const stateDir = newStateDir();
    NodeFS.writeFileSync(NodePath.join(stateDir, "regent.sqlite"), "not a database");
    const unstartable = await failure(["list"], { REGENT_STATE_DIR: stateDir });
    expect(unstartable.json.error).toMatchObject({
      tag: "DaemonStartFailed",
      message: expect.stringContaining("did not start"),
    });
  });
});

describe("regent in an agent's shell", () => {
  it("never sends or resets a Wake budget as ben, and starts no Daemon to refuse", async () => {
    const stateDir = newStateDir();
    const agent = { REGENT_STATE_DIR: stateDir, REGENT_THREAD: "thread-1", REGENT_TOKEN: "k" };

    // A shell that names no session cannot prove its Thread.
    const send = await runCli(["send", "lead", "hi", "--json"], {
      ...agent,
      CLAUDE_CODE_SESSION_ID: "",
    });
    expect(send.code).toBe(1);
    expect(JSON.parse(send.stdout).error).toMatchObject({
      tag: "AgentShellRefused",
      message: expect.stringContaining("will not act for the human"),
    });
    const reset = await runCli(["budget", "lead", "--reset"], {
      ...agent,
      CLAUDE_CODE_SESSION_ID: "s",
    });
    expect(reset.code).toBe(1);
    expect(reset.stderr).toContain("Only the human can reset a Wake budget, from their own shell.");
    expect(daemonsFor(stateDir)).toEqual([]);
  });

  it("never answers an Approval, changes a Thread's settings, or removes a Workspace", async () => {
    const stateDir = newStateDir();
    const agent = {
      REGENT_STATE_DIR: stateDir,
      REGENT_THREAD: "thread-1",
      REGENT_TOKEN: "k",
      CLAUDE_CODE_SESSION_ID: "s",
    };
    for (const [args, what] of [
      [["approve", "abcd1234"], "answer an Approval"],
      [["deny", "abcd1234", "no"], "answer an Approval"],
      [["set", "lead", "--permission-mode", "bypassPermissions"], "change a Thread's settings"],
      [["workspace", "rm", "impl", "--force"], "remove a Workspace"],
    ] as const) {
      const refused = await runCli([...args], agent);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain(`Only the human can ${what}, from their own shell.`);
    }
    expect(daemonsFor(stateDir)).toEqual([]);
  });

  it("never stops or restarts the Daemon (#188)", async () => {
    const stateDir = newStateDir();
    const { pid } = await statusOf({ REGENT_STATE_DIR: stateDir });
    const agent = { REGENT_STATE_DIR: stateDir, REGENT_THREAD: "thread-1", REGENT_TOKEN: "k" };
    // A Claude shell names its session; a shell that names none cannot prove its Thread.
    for (const session of ["s", ""]) {
      for (const [verb, what] of [
        ["stop", "stop the Daemon"],
        ["restart", "restart the Daemon"],
      ] as const) {
        const refused = await runCli(["daemon", verb, "--json"], {
          ...agent,
          CLAUDE_CODE_SESSION_ID: session,
        });
        expect(refused.code).toBe(1);
        expect(JSON.parse(refused.stdout).error).toMatchObject({
          tag: "AgentShellRefused",
          message: expect.stringContaining(`Only the human can ${what}, from their own shell.`),
        });
      }
    }
    expect(isAlive(pid)).toBe(true);
    expect((await statusOf({ REGENT_STATE_DIR: stateDir })).pid).toBe(pid);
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
