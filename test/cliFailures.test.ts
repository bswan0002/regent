/**
 * How the CLI fails: as JSON with `--json`, and with refusals in an agent's shell. These spawn
 * `bin/regent.ts` against a temp state directory and the real Daemon process it starts.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Runs the real CLI and Daemon as subprocesses against a temporary state directory.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { daemonsFor, isAlive, runCli } from "./cliProcess.ts";
import { stateDirPerTest, statusOf } from "./cliFixture.ts";

const { newStateDir, stopFirst } = stateDirPerTest();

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
    stopFirst(env.REGENT_STATE_DIR);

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
    // Nor rename or archive, which an agent may do only to its descendants (#272).
    for (const args of [
      ["rename", "lead", "boss"],
      ["archive", "lead"],
    ]) {
      const refused = await runCli([...args, "--json"], { ...agent, CLAUDE_CODE_SESSION_ID: "" });
      expect(refused.code).toBe(1);
      expect(JSON.parse(refused.stdout).error).toMatchObject({
        tag: "AgentShellRefused",
        message: expect.stringContaining("cannot prove which Thread it is"),
      });
    }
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
