/**
 * A process's identity is its pid plus its start time, so a pid the OS reused never passes for
 * the process that held a lease (amendment 5 of #1). t3code compares `ps -o lstart` with a
 * recorded start in the same way (`apps/server/src/legacyServerOwner.ts:4-34`, commit 73c1866).
 *
 * `ps` prints `lstart` in its own zone and locale, and the start is read by one process and
 * checked by another: the attach wrapper, in the user's terminal, reads its TUI's start, and the
 * Daemon, started from whatever shell, checks it. So `ps` runs in UTC and the C locale, and the
 * two read the same text (#485).
 */
// @effect-diagnostics nodeBuiltinImport:off -- processStart is a synchronous `ps` check, called from plain predicates.
import * as NodeChildProcess from "node:child_process";
import * as Effect from "effect/Effect";

const lstart = (pid: number, env: NodeJS.ProcessEnv): string | undefined => {
  try {
    const start = NodeChildProcess.execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      env,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return start.length > 0 ? start : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The process's start time as `ps` prints it in UTC and the C locale, or undefined when no such
 * process exists.
 */
export const processStart = (pid: number): string | undefined =>
  lstart(pid, { ...process.env, TZ: "UTC", LC_ALL: "C" });

/** Whether the process that started at `start` with this pid is still running. */
export const isSameProcess = (pid: number, start: string): boolean => {
  const now = processStart(pid);
  if (now === undefined) return false;
  if (now === start) return true;
  // A start recorded before #485 is in the zone and locale of the process that read it, which,
  // for the leases a restarted Daemon still holds, is most often its own.
  return lstart(pid, process.env) === start;
};

/** The attach watch alone uses the cheap probe. Recovery and lease decisions always
 * verify the start time. EPERM says a process exists but belongs to another user. */
export const pidExists = (pid: number): boolean => {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

const readStart = (pid: number, env: NodeJS.ProcessEnv) =>
  Effect.callback<string | undefined>((resume) => {
    const child = NodeChildProcess.execFile(
      "ps",
      ["-o", "lstart=", "-p", String(pid)],
      { env, timeout: 5000 },
      (error, stdout) => resume(Effect.succeed(error ? undefined : stdout.trim() || undefined)),
    );
    return Effect.sync(() => {
      child.kill();
    });
  });

/** As isSameProcess, without blocking the Daemon on ps. */
export const verifyProcess = Effect.fn("processIdentity.verifyProcess")(function* (
  pid: number,
  start: string,
) {
  if (!pidExists(pid)) return false;
  const now = yield* readStart(pid, { ...process.env, TZ: "UTC", LC_ALL: "C" });
  if (now === undefined) return false;
  return now === start || (yield* readStart(pid, process.env)) === start;
});
