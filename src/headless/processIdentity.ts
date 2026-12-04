/**
 * A process's identity is its pid plus its start time, so a pid the OS reused never passes for
 * the process that held a lease (amendment 5 of #1). t3code compares `ps -o lstart` with a
 * recorded start in the same way (`apps/server/src/legacyServerOwner.ts:4-34`, commit 73c1866).
 */
// @effect-diagnostics nodeBuiltinImport:off -- processStart is a synchronous `ps` check, called from plain predicates.
import * as NodeChildProcess from "node:child_process";

/** The process's start time as `ps` prints it, or undefined when no such process exists. */
export const processStart = (pid: number): string | undefined => {
  try {
    const start = NodeChildProcess.execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return start.length > 0 ? start : undefined;
  } catch {
    return undefined;
  }
};

/** Whether the process that started at `start` with this pid is still running. */
export const isSameProcess = (pid: number, start: string): boolean => processStart(pid) === start;
