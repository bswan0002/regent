/**
 * Work the live suites leave to run when the test process ends however it ends (#358, #498). A
 * suite's own cleanup does this work first; when that cleanup never runs, because the run was
 * stopped or its worker killed, a reaper outside the process does it.
 *
 * The reaper holds the read end of a pipe whose write end only this process holds. When this
 * process exits, even by SIGKILL, the pipe reaches end-of-file and the reaper runs its one command
 * on the exact arguments it was given, never a pattern. The reaper is detached and its shell forks
 * it again, so it is in no process group or process tree of the test run, and a stop that kills
 * the run's group or tree leaves it to do its work.
 *
 * Prior art: t3code has no live suite. This is the Rex reaper #358 added to `rexScratch.ts`, moved
 * here so the fixture's temp folders use it too. #371 keys test daemons to their runner's life
 * differently: the daemon polls its runner's pid (`src/daemon/runnerWatch.ts`), which a folder
 * cannot do.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Spawns the reaper process.
import * as NodeChildProcess from "node:child_process";
import type * as NodeNet from "node:net";

/**
 * The write ends of the reapers' pipes. Held for the life of the process: closing one, or
 * letting it be collected, would set its reaper off.
 */
const held: Array<NodeNet.Socket> = [];

/**
 * Runs `command` with `args` when this process exits, ignoring its output and its failure. The
 * pipe is the reaper's fd 3, not its stdin: Node destroys a child's stdin when the child exits,
 * and the shell that starts the reaper exits at once.
 */
export const runOnExit = (command: string, ...args: Array<string>): void => {
  const reaper = NodeChildProcess.spawn(
    "/bin/sh",
    [
      "-c",
      // An asynchronous list's stdin is /dev/null, so the reaper reads fd 3.
      '(cat <&3 >/dev/null; exec "$@" >/dev/null 2>&1) & exit 0',
      "regent-live-reaper",
      command,
      ...args,
    ],
    { detached: true, stdio: ["ignore", "ignore", "ignore", "pipe"] },
  );
  const pipe = reaper.stdio[3] as NodeNet.Socket;
  pipe.on("error", () => {});
  pipe.unref();
  held.push(pipe);
  reaper.unref();
};

/**
 * Removes `paths`, which this process made, when it exits. A path the suite's cleanup already
 * removed is no longer there, and `rm -f` passes over it.
 */
export const removeOnExit = (...paths: Array<string>): void =>
  runOnExit("rm", "-rf", "--", ...paths);
