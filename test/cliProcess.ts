/**
 * Running the real `regent` CLI as a subprocess, and finding the Daemon processes it starts.
 * Shared by the tests that drive real processes.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Runs the real CLI and Daemon as subprocesses.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

/** This checkout's `regent` CLI. */
export const BIN = NodePath.resolve(import.meta.dirname, "../bin/regent.ts");

export interface CliRun {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Runs `bin` (this checkout's CLI by default) with `args`, adding `env` to this process's. It runs
 * as Ben: `REGENT_THREAD` and `REGENT_TOKEN` are cleared unless `env` sets them. `stdin`, if
 * given, is written to its stdin; otherwise its stdin is empty.
 */
export const runCli = (
  args: ReadonlyArray<string>,
  env: Record<string, string>,
  cwd?: string,
  bin: string = BIN,
  stdin?: string,
): Promise<CliRun> =>
  new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(process.execPath, [bin, ...args], {
      ...(cwd === undefined ? {} : { cwd }),
      // Run as Ben, even when the tests run inside a regent Thread's shell.
      env: { ...process.env, REGENT_THREAD: "", REGENT_TOKEN: "", ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    // A CLI that exits without reading its stdin closes the pipe; that is not the test's failure.
    child.stdin.on("error", () => {}).end(stdin ?? "");
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });

export const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * Pids of Daemon processes started for this state directory, from any checkout. BSD-style `axeww`:
 * on macOS, `-axeww` omits the environment of some processes, so it can find nothing.
 */
export const daemonsFor = (stateDir: string): Array<number> =>
  NodeChildProcess.execFileSync("ps", ["axeww", "-o", "pid=,command="], { encoding: "utf8" })
    .split("\n")
    .filter(
      (line) => line.includes("daemon/main.ts") && line.includes(`REGENT_STATE_DIR=${stateDir}`),
    )
    .map((line) => Number(line.trim().split(/\s+/)[0]));
