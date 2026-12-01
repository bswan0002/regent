/**
 * Connects to the Daemon, starting it first if none is listening.
 *
 * Deviation from t3code, whose CLI never starts its server (it runs under launchd or
 * systemd): #1 has the first `regent` command start the Daemon, with no launchd plist.
 * The ready wait and the split between "never connected" and "no answer" follow t3code
 * `apps/server/src/cli/runningServer.ts` and `serviceLauncher.ts`.
 *
 * The Daemon starts fully detached: its own process group, stdio to the log file, the
 * `CLAUDE*` deny-list applied, and cwd `/`. It is not a child of the terminal or Rex pane
 * that ran the CLI. Two CLIs racing each start one; the ownership lock lets only one win,
 * and the loser exits with `ALREADY_RUNNING_EXIT_CODE`, so both CLIs keep polling and
 * connect to the winner. A loser can still be loading when its CLI connects to the winner;
 * left alone it would take the lock once the winner stops and run as an orphan, so the CLI
 * kills a Daemon it started but did not connect to. The socket listens only once recovery
 * is done, so the first successful handshake means the Daemon is ready.
 */
// @effect-diagnostics nodeBuiltinImport:off -- The Daemon must outlive this CLI, and Effect's ChildProcess kills a child when its Scope closes.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { ALREADY_RUNNING_EXIT_CODE } from "../daemon/OwnershipLock.ts";
import { scrubbedEnv } from "../env.ts";
import type { SocketPathTooLong, StatePaths } from "../paths.ts";
import * as Connection from "./Connection.ts";

const DAEMON_ENTRY = NodePath.resolve(import.meta.dirname, "../daemon/main.ts");

/** Generous, because migrations run before the Daemon is ready. */
const READY_TIMEOUT = Duration.seconds(30);
const POLL_INTERVAL = Duration.millis(50);

export class DaemonStartFailed extends Schema.TaggedError<DaemonStartFailed>()(
  "DaemonStartFailed",
  {
    logPath: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `The regent Daemon did not start: ${this.detail}. See ${this.logPath}.`;
  }
}

const logTail = (logPath: string) => {
  try {
    return NodeFS.readFileSync(logPath, "utf8").trim().split("\n").slice(-5).join("\n");
  } catch {
    return "";
  }
};

const spawnDaemon = (paths: StatePaths) =>
  Effect.sync(() => {
    NodeFS.mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
    const log = NodeFS.openSync(paths.log, "a", 0o600);
    try {
      const child = NodeChildProcess.spawn(process.execPath, [DAEMON_ENTRY], {
        detached: true,
        stdio: ["ignore", log, log],
        cwd: "/",
        env: scrubbedEnv(process.env, { REGENT_STATE_DIR: paths.stateDir }),
      });
      const spawned: { readonly pid: number | undefined; code: number | null | undefined } = {
        pid: child.pid,
        code: undefined,
      };
      child.on("exit", (code) => (spawned.code = code));
      child.on("error", () => (spawned.code = null));
      child.unref();
      return spawned;
    } finally {
      NodeFS.closeSync(log);
    }
  });

export const connectOrStart = (
  paths: StatePaths,
  options: Connection.ConnectOptions,
): Effect.Effect<
  Connection.Connection,
  DaemonStartFailed | SocketPathTooLong | Connection.HandshakeRejected | Connection.ConnectionLost,
  Scope.Scope
> =>
  Connection.connect(paths.socket, options).pipe(
    Effect.catchTags({
      DaemonUnreachable: Effect.fn("ensureDaemon.startAndConnect")(function* () {
        const spawned = yield* spawnDaemon(paths);
        const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(READY_TIMEOUT);
        while (true) {
          const attempt = yield* Effect.result(Connection.connect(paths.socket, options));
          if (attempt._tag === "Success") {
            if (
              spawned.pid !== undefined &&
              spawned.code === undefined &&
              attempt.success.welcome.pid !== spawned.pid
            ) {
              yield* Effect.sync(() => {
                try {
                  process.kill(spawned.pid!, "SIGKILL");
                } catch {
                  // It exited on its own.
                }
              });
            }
            return attempt.success;
          }
          if (attempt.failure._tag !== "DaemonUnreachable") return yield* attempt.failure;
          const code = spawned.code;
          if (code !== undefined && code !== ALREADY_RUNNING_EXIT_CODE) {
            const tail = logTail(paths.log);
            return yield* new DaemonStartFailed({
              logPath: paths.log,
              detail: `it exited with code ${code}${tail.length > 0 ? `:\n${tail}` : ""}`,
            });
          }
          if ((yield* Clock.currentTimeMillis) > deadline) {
            return yield* new DaemonStartFailed({
              logPath: paths.log,
              detail: `it was not ready after ${Duration.format(READY_TIMEOUT)}`,
            });
          }
          yield* Effect.sleep(POLL_INTERVAL);
        }
      }),
    }),
  );
