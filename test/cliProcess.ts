/**
 * Running the real `regent` CLI as a subprocess, and finding the daemon processes it starts.
 * Shared by the tests that drive real processes.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Runs the real CLI and daemon as subprocesses.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeTimersPromises from "node:timers/promises";
import * as RuntimeRecord from "../src/daemon/RuntimeRecord.ts";
import { BUILT_IN_HARNESSES } from "../src/harness/builtIn.ts";
import { statePaths } from "../src/paths.ts";
import { isDaemonCommand } from "../src/regentFiles.ts";

/**
 * The `regent` CLI the tests run: this checkout's, or the one `REGENT_TEST_BIN` names, such as
 * an installed package's `bin/regent.js` (`scripts/live-package.sh`, #398).
 */
export const BIN =
  process.env["REGENT_TEST_BIN"] || NodePath.resolve(import.meta.dirname, "../bin/regent.ts");

/**
 * What runs `BIN`: this Node, or what `REGENT_TEST_RUNTIME` names, such as a compiled package's
 * `bin/regent` (`scripts/bun/build.ts`), which takes the same arguments. Another checkout's CLI
 * always runs on this Node.
 */
export const RUNTIME = process.env["REGENT_TEST_RUNTIME"] || process.execPath;

/** Whether the tests run this checkout's CLI, not an installed package's. */
export const RUNS_CHECKOUT = !process.env["REGENT_TEST_BIN"];

/** Whether it runs on Node, and so takes `NODE_OPTIONS` and keeps V8's compile cache. */
export const RUNS_ON_NODE = RUNTIME === process.execPath && process.versions["bun"] === undefined;

export interface CliRun {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Runs as the user, even when the tests run inside a regent Thread's or hook's shell, or a harness's:
 * a test that plays one harness's shell must not also carry the session of the one running it.
 */
const asHuman = (env: Record<string, string>, inherit = true) => ({
  ...(inherit ? process.env : {}),
  REGENT_THREAD: "",
  REGENT_TOKEN: "",
  REGENT_HOOK_CREDENTIAL: "",
  ...Object.fromEntries(
    BUILT_IN_HARNESSES.flatMap((harness) => harness.shellSession?.marks ?? []).map((name) => [
      name,
      "",
    ]),
  ),
  ...env,
});

/**
 * Runs `bin` (`BIN` by default) with `args`, adding `env` to this process's, or with `inherit`
 * false, to none. It runs as the user: `REGENT_THREAD`, `REGENT_TOKEN`,
 * `REGENT_HOOK_CREDENTIAL`, and the harness session variables are cleared unless `env` sets them.
 * `signal`, such as a test's, kills the CLI and rejects, so a test that timed out starts nothing
 * after its cleanup.
 */
export const runCli = (
  args: ReadonlyArray<string>,
  env: Record<string, string>,
  cwd?: string,
  {
    bin = BIN,
    signal,
    inherit = true,
  }: { readonly bin?: string; readonly signal?: AbortSignal; readonly inherit?: boolean } = {},
): Promise<CliRun> =>
  new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(bin === BIN ? RUNTIME : process.execPath, [bin, ...args], {
      ...(cwd === undefined ? {} : { cwd }),
      ...(signal === undefined ? {} : { signal, killSignal: "SIGKILL" }),
      env: asHuman(env, inherit),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });

/**
 * Starts the tests' CLI (`BIN`) with `args` as `runCli` does, and returns it running, with its stdin
 * and stdout piped and its stderr this process's, for a test that talks to it while it runs.
 */
export const spawnCli = (args: ReadonlyArray<string>, env: Record<string, string>) =>
  NodeChildProcess.spawn(RUNTIME, [BIN, ...args], {
    env: asHuman(env),
    stdio: ["pipe", "pipe", "inherit"],
  });

export const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Whether a daemon holds `stateDir`'s lock: one that is starting, running, or shutting down. */
const lockHeld = (stateDir: string) => {
  const { lock } = statePaths(stateDir);
  if (!NodeFS.existsSync(lock)) return false;
  const db = new NodeSqlite.DatabaseSync(lock);
  try {
    db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE; ROLLBACK;");
    return false;
  } catch {
    return true;
  } finally {
    db.close();
  }
};

/**
 * SIGKILLs `stateDir`'s daemons until none holds its lock: each pid from `daemon.json`, if it still
 * runs a regent daemon (as `src/client/stopDaemon.ts` checks). A starting daemon has no record yet,
 * so this polls every 100ms, `checks` times at most, inside an afterEach hook's 10s limit.
 */
export const killDaemonsIn = async (stateDir: string, checks = 80): Promise<void> => {
  for (let left = checks; left > 0 && lockHeld(stateDir); left--) {
    const pid = RuntimeRecord.read(statePaths(stateDir).runtime)?.pid;
    if (pid !== undefined && isAlive(pid)) {
      try {
        const command = NodeChildProcess.execFileSync("ps", ["-o", "command=", "-p", String(pid)], {
          encoding: "utf8",
        });
        if (isDaemonCommand(command)) process.kill(pid, "SIGKILL");
      } catch {
        // Exited between the checks.
      }
    }
    // oxlint-disable-next-line regent/no-real-time-wait-in-tests -- cleanup after a test, of daemon processes that signal nothing to it (see above).
    await NodeTimersPromises.setTimeout(100);
  }
};

/**
 * Pids of daemon processes started for this state directory, from any checkout or install.
 * BSD-style `axeww`: on macOS, `-axeww` omits the environment of some processes, so it can find
 * nothing.
 * For assertions only: these pids come from matching `ps` output, so never signal them (AGENTS.md
 * rule 1). To kill a test's daemons, use `killDaemonsIn`.
 */
export const daemonsFor = (stateDir: string): Array<number> =>
  NodeChildProcess.execFileSync("ps", ["axeww", "-o", "pid=,command="], {
    encoding: "utf8",
    // `e` prints every process's environment: on a Mac busy with agents that passes the default
    // 1 MiB and the call throws ENOBUFS (#352).
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\n")
    .filter((line) => isDaemonCommand(line) && line.includes(`REGENT_STATE_DIR=${stateDir}`))
    .map((line) => Number(line.trim().split(/\s+/)[0]));
