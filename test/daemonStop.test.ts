/**
 * `regent daemon stop` against Daemons it cannot talk to (#87). Each test runs the real CLI
 * against its own state directory, with a stand-in Daemon process (`fixtures/mute-daemon`) that
 * the test spawns and kills afterwards if the CLI did not.
 *
 * The tests run concurrently, where t3code's run one at a time. Most of their time is the CLI's
 * real 5 s answer timeout and the Daemon's grace period, spent idle, and each test has its own
 * state directory and processes, so they share nothing. Run one at a time they were CI's slowest
 * file and finished last (#266).
 */
// @effect-diagnostics nodeBuiltinImport:off -- Runs the real CLI and a stand-in Daemon as subprocesses against a temporary state directory.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, it, type TestContext } from "vite-plus/test";
import { isAlive, runCli } from "./cliProcess.ts";
import type { Mode } from "./fixtures/mute-daemon/daemon/main.ts";

const MUTE_DAEMON = NodePath.join(import.meta.dirname, "fixtures/mute-daemon/daemon/main.ts");

/** Runs when the test finishes, as `afterEach` would; concurrent tests each clean up their own. */
type OnFinished = TestContext["onTestFinished"];

const newStateDir = (onFinished: OnFinished) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rg-"));
  onFinished(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

interface MuteDaemon {
  readonly pid: number;
  /** Resolves once the process has exited and been reaped. */
  readonly exited: Promise<void>;
}

/** Starts a stand-in Daemon in `stateDir` and resolves once it is set up. */
const startMuteDaemon = (
  onFinished: OnFinished,
  stateDir: string,
  mode: Mode,
): Promise<MuteDaemon> =>
  new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(process.execPath, [MUTE_DAEMON, mode], {
      env: { ...process.env, REGENT_STATE_DIR: stateDir },
      stdio: ["ignore", "pipe", "inherit"],
    });
    const pid = child.pid;
    if (pid === undefined) return reject(new Error("the stand-in Daemon did not start"));
    onFinished(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    });
    const exited = new Promise<void>((resolveExit) => child.on("exit", () => resolveExit()));
    child.on("error", reject);
    child.on("exit", (code) => reject(new Error(`the stand-in Daemon exited (${code})`)));
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (chunk.includes("ready")) resolve({ pid, exited });
    });
  });

describe.concurrent("regent daemon stop", () => {
  it("signals a Daemon that never answers, says why, and reports that it exited", async ({
    expect,
    onTestFinished,
  }) => {
    const env = { REGENT_STATE_DIR: newStateDir(onTestFinished) };
    const { pid } = await startMuteDaemon(onTestFinished, env.REGENT_STATE_DIR, "silent");

    const run = await runCli(["daemon", "stop", "--json"], env);

    expect(run.stderr).toBe("");
    expect(run.code).toBe(0);
    const result = JSON.parse(run.stdout) as Record<string, unknown>;
    expect(result).toMatchObject({ stopped: true, pid, via: "SIGTERM" });
    expect(result.reason).toMatch(/did not answer/);
    expect(isAlive(pid)).toBe(false);
  });

  it("signals a Daemon that welcomes the CLI but never answers the stop request", async ({
    expect,
    onTestFinished,
  }) => {
    const env = { REGENT_STATE_DIR: newStateDir(onTestFinished) };
    const { pid } = await startMuteDaemon(onTestFinished, env.REGENT_STATE_DIR, "deaf");

    const run = await runCli(["daemon", "stop", "--json"], env);

    expect(run.code).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({
      stopped: true,
      pid,
      via: "SIGTERM",
      reason: "it did not answer within 5s",
    });
    expect(isAlive(pid)).toBe(false);
  });

  it("signals a Daemon that refuses the handshake, as one on another protocol version", async ({
    expect,
    onTestFinished,
  }) => {
    const env = { REGENT_STATE_DIR: newStateDir(onTestFinished) };
    const { pid } = await startMuteDaemon(onTestFinished, env.REGENT_STATE_DIR, "mismatch");

    const run = await runCli(["daemon", "stop", "--json"], env);

    expect(run.code).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({
      stopped: true,
      pid,
      via: "SIGTERM",
      reason: "it refused the connection: The Daemon speaks protocol 0.",
    });
    expect(isAlive(pid)).toBe(false);
  });

  it("says in plain text why it signalled a Daemon that never answers", async ({
    expect,
    onTestFinished,
  }) => {
    const env = { REGENT_STATE_DIR: newStateDir(onTestFinished) };
    const { pid } = await startMuteDaemon(onTestFinished, env.REGENT_STATE_DIR, "silent");

    const run = await runCli(["daemon", "stop"], env);

    expect(run.code).toBe(0);
    expect(run.stdout).toBe(
      `Could not ask the regent Daemon (pid ${pid}) to stop: it did not answer within 5s. Sent it SIGTERM; it exited.\n`,
    );
    expect(isAlive(pid)).toBe(false);
  });

  it("kills a Daemon that ignores SIGTERM once the grace period ends, and says so", async ({
    expect,
    onTestFinished,
  }) => {
    const env = { REGENT_STATE_DIR: newStateDir(onTestFinished) };
    const { pid } = await startMuteDaemon(onTestFinished, env.REGENT_STATE_DIR, "stubborn");

    const run = await runCli(["daemon", "stop", "--json"], env);

    expect(run.code).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({
      stopped: true,
      pid,
      via: "SIGTERM",
      killed: true,
    });
    expect(isAlive(pid)).toBe(false);
  });

  it("signals the recorded Daemon when its socket is gone", async ({ expect, onTestFinished }) => {
    const env = { REGENT_STATE_DIR: newStateDir(onTestFinished) };
    const { pid } = await startMuteDaemon(onTestFinished, env.REGENT_STATE_DIR, "no-socket");

    const run = await runCli(["daemon", "stop", "--json"], env);

    expect(run.code).toBe(0);
    const result = JSON.parse(run.stdout) as Record<string, unknown>;
    expect(result).toMatchObject({ stopped: true, pid, via: "SIGTERM" });
    expect(result.reason).toContain("ENOENT");
    expect(isAlive(pid)).toBe(false);
  });

  it("fails with the reason when it cannot reach the Daemon and no pid is recorded", async ({
    expect,
    onTestFinished,
  }) => {
    const env = { REGENT_STATE_DIR: newStateDir(onTestFinished) };
    const { pid } = await startMuteDaemon(onTestFinished, env.REGENT_STATE_DIR, "unrecorded");

    const run = await runCli(["daemon", "stop"], env);

    expect(run.code).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("did not answer within 5s");
    expect(run.stderr).toContain(NodePath.join(env.REGENT_STATE_DIR, "daemon.json"));
    expect(isAlive(pid)).toBe(true);
  });

  it("says no Daemon is running when the recorded pid has exited", async ({
    expect,
    onTestFinished,
  }) => {
    const env = { REGENT_STATE_DIR: newStateDir(onTestFinished) };
    const daemon = await startMuteDaemon(onTestFinished, env.REGENT_STATE_DIR, "no-socket");
    process.kill(daemon.pid, "SIGKILL");
    await daemon.exited;

    const run = await runCli(["daemon", "stop"], env);

    expect(run.code).toBe(0);
    expect(run.stdout).toBe("regent Daemon is not running.\n");
  });
});
