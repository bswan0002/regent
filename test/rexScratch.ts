/**
 * Scratch Rex sessions for the live suites, closed when the test process ends however it ends
 * (#358). A suite's own cleanup closes its session first; when that cleanup never runs, because
 * the run was stopped or its worker killed, a reaper outside the process closes it.
 *
 * The reaper holds the read end of a pipe whose write end only this process holds. When this
 * process exits, even by SIGKILL, the pipe reaches end-of-file and the reaper runs `rex kill` on
 * the one session id it was given, never a pattern. A second `rex kill` of a session the suite
 * already closed fails, and the reaper ignores that. The reaper is detached and its shell forks
 * it again, so it is in no process group or process tree of the test run, and a stop that kills
 * the run's group or tree leaves it to do its work.
 *
 * Prior art: t3code has no live Rex suite. #371 keys test Daemons to their runner's life the same
 * way.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Drives the real `rex` CLI.
import * as NodeChildProcess from "node:child_process";
import type * as NodeNet from "node:net";

export const rex = (...args: Array<string>) =>
  NodeChildProcess.execFileSync("rex", args, { encoding: "utf8" });

/**
 * The write ends of the reapers' pipes. Held for the life of the process: closing one, or
 * letting it be collected, would set its reaper off.
 */
const held: Array<NodeNet.Socket> = [];

/**
 * Closes the Rex session `id` when this process exits. The pipe is the reaper's fd 3, not its
 * stdin: Node destroys a child's stdin when the child exits, and the shell that starts the
 * reaper exits at once.
 */
export const closeRexSessionOnExit = (id: string): void => {
  const reaper = NodeChildProcess.spawn(
    "/bin/sh",
    [
      "-c",
      // An asynchronous list's stdin is /dev/null, so the reaper reads fd 3.
      '(cat <&3 >/dev/null; exec rex kill "$1" >/dev/null 2>&1) & exit 0',
      "regent-live-rex-reaper",
      id,
    ],
    { detached: true, stdio: ["ignore", "ignore", "ignore", "pipe"] },
  );
  const pipe = reaper.stdio[3] as NodeNet.Socket;
  pipe.on("error", () => {});
  pipe.unref();
  held.push(pipe);
  reaper.unref();
};

export interface ScratchRexSession {
  readonly id: string;
  readonly label: string;
  readonly firstBlock: string;
}

/** `rex new <label> <args>`, closed when this process exits if the suite has not closed it. */
export const newScratchRexSession = (
  label: string,
  args: ReadonlyArray<string> = [],
): ScratchRexSession => {
  const created = JSON.parse(rex("new", label, "--json", ...args)) as {
    session_id: string;
    initial_windows: Array<{ block_ids: Array<string> }>;
  };
  closeRexSessionOnExit(created.session_id);
  return {
    id: created.session_id,
    label,
    firstBlock: created.initial_windows[0]!.block_ids[0]!,
  };
};

/** The Rex sessions now open, by id. */
export const rexSessionIds = (): ReadonlyArray<string> =>
  (JSON.parse(rex("ls", "--json")) as { sessions: Array<{ session_id: string }> }).sessions.map(
    (session) => session.session_id,
  );
