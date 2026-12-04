/**
 * Scratch Rex sessions for the live suites, closed when the test process ends however it ends
 * (#358). A suite's own cleanup closes its session first; when that cleanup never runs, because
 * the run was stopped or its worker killed, a reaper outside the process closes it.
 *
 * The reaper (`onExit.ts`) runs `rex kill` on the one session id it was given, never a pattern.
 *
 * Prior art: t3code has no live Rex suite. #371 keys test daemons to their runner's life the same
 * way.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Drives the real `rex` CLI.
import * as NodeChildProcess from "node:child_process";
import * as Effect from "effect/Effect";
import { hostRexSearch, rexCommand } from "../src/attach/rexInstall.ts";
import * as HostProcess from "../src/HostProcess.ts";
import { runOnExit } from "./onExit.ts";

/**
 * The `rex` the tests run: the one on this process's PATH, else where Rex installs it, as the
 * daemon finds it (#534). A shell outside Rex may have no `rex` on its PATH (#556).
 */
export const REX = rexCommand(
  hostRexSearch(process.env, Effect.runSync(Effect.service(HostProcess.Platform))),
);

export const rex = (...args: Array<string>) =>
  NodeChildProcess.execFileSync(REX, args, { encoding: "utf8" });

/** Closes the Rex session `id` when this process exits. A second `rex kill` fails, and is ignored. */
export const closeRexSessionOnExit = (id: string): void => runOnExit(REX, "kill", id);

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
