import * as NodeOS from "node:os";
import * as NodePath from "node:path";

/** Where the Daemon keeps its socket, lock, database, and log. One per user. */
export const defaultStateDir = (env: NodeJS.ProcessEnv = process.env): string =>
  env.REGENT_STATE_DIR ??
  NodePath.join(env.XDG_STATE_HOME ?? NodePath.join(NodeOS.homedir(), ".local", "state"), "regent");

export interface StatePaths {
  readonly stateDir: string;
  readonly socket: string;
  /** Never deleted: the kernel lock on it is what keeps the Daemon to one instance. */
  readonly lock: string;
  readonly database: string;
  readonly log: string;
  /** Written once the Daemon is ready; read by `regent daemon status` diagnostics. */
  readonly runtime: string;
}

export const statePaths = (stateDir: string): StatePaths => ({
  stateDir,
  socket: NodePath.join(stateDir, "daemon.sock"),
  lock: NodePath.join(stateDir, "daemon.lock"),
  database: NodePath.join(stateDir, "regent.sqlite"),
  log: NodePath.join(stateDir, "daemon.log"),
  runtime: NodePath.join(stateDir, "daemon.json"),
});
