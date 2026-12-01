// @effect-diagnostics nodeBuiltinImport:off -- Path helpers are plain functions that callers use outside Effect.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HostProcess from "./HostProcess.ts";

/**
 * The regent checkout this process runs from. Every regent launch passes it to the Harness as
 * `REGENT_ROOT`, because Claude Code runs an installed plugin from a cache copy that holds none
 * of regent's source (`plugins/regent/channel/regent-channel.pl`).
 */
export const REGENT_ROOT: string = NodePath.resolve(import.meta.dirname, "..");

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

/**
 * The longest Unix socket path, in bytes, the platform accepts: `sun_path` is 104 bytes on
 * macOS and the BSDs and 108 on Linux, including the terminating NUL.
 */
const maxSocketPathBytes = (platform: NodeJS.Platform) => (platform === "linux" ? 107 : 103);

export class SocketPathTooLong extends Schema.TaggedError<SocketPathTooLong>()(
  "SocketPathTooLong",
  {
    socketPath: Schema.String,
    bytes: Schema.Number,
    limit: Schema.Number,
  },
) {
  override get message(): string {
    return `The regent Daemon socket path ${this.socketPath} is ${this.bytes} bytes, longer than the ${this.limit} bytes a Unix socket path can have here. Set REGENT_STATE_DIR (or XDG_STATE_HOME) to a shorter directory.`;
  }
}

/** Fails before anything listens on or connects to a socket path the kernel would refuse. */
export const checkSocketPath: (socketPath: string) => Effect.Effect<void, SocketPathTooLong> =
  Effect.fn("paths.checkSocketPath")(function* (socketPath) {
    const bytes = Buffer.byteLength(socketPath);
    const limit = maxSocketPathBytes(yield* HostProcess.Platform);
    if (bytes > limit) return yield* new SocketPathTooLong({ socketPath, bytes, limit });
  });
