/**
 * Connects to the daemon, starting it first if none is listening.
 *
 * Deviation from t3code, whose CLI never starts its server (it runs under launchd or
 * systemd): #1 has the first `regent` command start the daemon, with no launchd plist.
 * The ready wait and the split between "never connected" and "no answer" follow t3code
 * `apps/server/src/cli/runningServer.ts` and `serviceLauncher.ts`.
 *
 * The daemon starts fully detached: its own process group, stdio to the log file, the
 * `CLAUDE*` deny-list applied, and cwd `/`. It is not a child of the terminal or Rex pane
 * that ran the CLI. Two CLIs racing each start one; the ownership lock lets only one win,
 * and the loser exits with `ALREADY_RUNNING_EXIT_CODE`, so both CLIs keep polling and
 * connect to the winner. A loser can still be loading when its CLI connects to the winner;
 * left alone it would take the lock once the winner stops and run as an orphan, so the CLI
 * kills a daemon it started but did not connect to. The socket listens only once recovery
 * is done, so the first successful handshake means the daemon is ready.
 *
 * A CLI from a newer build than the daemon restarts it (#25) when it is idle: the handshake
 * reports the daemon's versions and activity, so the check works across protocol versions. The
 * restart is `regent daemon stop`'s path, then the normal start; Messages and turn records are
 * durable, and the daemon runs recovery on start. A busy daemon keeps running (#210): on this
 * CLI's protocol it serves the command, with one line on stderr naming `regent daemon restart`,
 * since after a `git pull` or an upgrade every CLI is newer; on another protocol the CLI refuses.
 * Deviation from t3code, whose `t3 up` restarts a stale service after asking and warns that
 * running agent turns will stop (`apps/server/src/cli/up.ts:297-330`): regent restarts without
 * asking, so it leaves a busy daemon running instead, while a headless turn is in progress or a
 * Thread is attached (the ticket's "handoff"). `regent daemon restart` is the asking.
 * A small window remains between the handshake's report and the stop, in which a Message can
 * wake the Thread; that turn is cut off, and its Messages stay in the database.
 */
// @effect-diagnostics nodeBuiltinImport:off -- The daemon must outlive this CLI, and Effect's ChildProcess kills a child when its Scope closes.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { ALREADY_RUNNING_EXIT_CODE } from "../daemon/OwnershipLock.ts";
import { daemonEnv } from "../env.ts";
import type { SocketPathTooLong, StatePaths } from "../paths.ts";
import { describeBuild, orderBuilds } from "../buildIdentity.ts";
import { currentVersions, type DaemonActivity, type Versions } from "../protocol.ts";
import { BUN_VERSION, entryFile } from "../regentFiles.ts";
import * as Connection from "./Connection.ts";
import * as DaemonClient from "./DaemonClient.ts";
import { type StopOutcome, stopDaemon } from "./stopDaemon.ts";

const DAEMON_ENTRY = entryFile("daemon");

/** Generous, because migrations run before the daemon is ready. */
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
    return `The Regent daemon did not start: ${this.detail}. See ${this.logPath}.`;
  }
}

/**
 * A daemon on an older protocol than this CLI that is busy, or cannot say whether it is, so it
 * stays up, and this CLI cannot use it.
 */
export class DaemonRestartBlocked extends Schema.TaggedError<DaemonRestartBlocked>()(
  "DaemonRestartBlocked",
  {
    daemonProtocol: Schema.Number,
    daemonBuild: Schema.String,
    clientProtocol: Schema.Number,
    clientBuild: Schema.String,
    reason: Schema.String,
    /**
     * A Thread may be attached, and this CLI cannot ask the daemon which, so
     * `regent daemon restart` would refuse too.
     */
    attached: Schema.Boolean,
  },
) {
  override get message(): string {
    const next = this.attached
      ? "Detach its attached Threads with that version's `regent detach`, or run `regent daemon stop` to stop it anyway, which ends their attaches; then retry"
      : "Run `regent daemon restart` to restart it anyway: interrupted headless turns continue in the new daemon";
    return `The Regent daemon runs an older version (protocol ${this.daemonProtocol}, build ${describeBuild(this.daemonBuild)}) than this CLI (protocol ${this.clientProtocol}, build ${describeBuild(this.clientBuild)}), so this CLI cannot use it, and it did not restart, because ${this.reason}. ${next}.`;
  }
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** Why the daemon cannot restart now, or undefined if it can. */
export const restartBlocker = (activity: DaemonActivity | undefined): string | undefined => {
  if (activity === undefined) {
    return "it does not report whether a turn is in progress";
  }
  const reasons = [
    ...(activity.turns > 0
      ? [
          `${plural(activity.turns, "Thread has a headless turn", "Threads have headless turns")} in progress`,
        ]
      : []),
    ...(activity.attached > 0
      ? [`${plural(activity.attached, "Thread is", "Threads are")} attached or being attached`]
      : []),
    ...(activity.background > 0
      ? [
          `${plural(activity.background, "Thread has", "Threads have")} harness background work pending`,
        ]
      : []),
  ];
  if (reasons.length === 0) return undefined;
  return reasons.length === 1
    ? reasons[0]
    : `${reasons.slice(0, -1).join(", ")} and ${reasons.at(-1)}`;
};

/** How a CLI starts and stops the daemon. Tests swap it for an in-process daemon. */
export interface DaemonLauncher {
  readonly spawn: (paths: StatePaths) => Effect.Effect<Spawned>;
  readonly stop: (
    paths: StatePaths,
    options: Connection.ConnectOptions,
  ) => Effect.Effect<StopOutcome, Effect.Error<ReturnType<typeof stopDaemon>>>;
}

/** A started daemon process: `code` is set once it exits, and stays undefined while it runs. */
export interface Spawned {
  readonly pid: number | undefined;
  readonly code: number | null | undefined;
}

const logTail = (logPath: string) => {
  try {
    return NodeFS.readFileSync(logPath, "utf8").trim().split("\n").slice(-5).join("\n");
  } catch {
    return "";
  }
};

const spawnDaemon = (paths: StatePaths) =>
  Effect.sync((): Spawned => {
    NodeFS.mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
    const log = NodeFS.openSync(paths.log, "a", 0o600);
    try {
      const child = NodeChildProcess.spawn(
        process.execPath,
        // V8's flag. A compiled regent would read it as an argument of its own.
        BUN_VERSION === undefined ? ["--max-semi-space-size=1", DAEMON_ENTRY] : [DAEMON_ENTRY],
        {
          detached: true,
          stdio: ["ignore", log, log],
          cwd: "/",
          env: daemonEnv(process.env, { REGENT_STATE_DIR: paths.stateDir }),
        },
      );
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

/** The launcher of a real CLI: a detached daemon process, stopped as `regent daemon stop` does. */
export const processLauncher: DaemonLauncher = { spawn: spawnDaemon, stop: stopDaemon };

const connectOrSpawn = (
  paths: StatePaths,
  options: Connection.ConnectOptions,
  launcher: DaemonLauncher,
): Effect.Effect<
  Connection.Connection,
  DaemonStartFailed | SocketPathTooLong | Connection.HandshakeRejected | Connection.ConnectionLost,
  Scope.Scope
> =>
  Connection.connect(paths.socket, options).pipe(
    Effect.catchTags({
      DaemonUnreachable: Effect.fn("ensureDaemon.startAndConnect")(function* () {
        const spawned = yield* launcher.spawn(paths);
        // A daemon this CLI started and is giving up on must not run on as an orphan.
        const signalSpawned = (signal: NodeJS.Signals) =>
          Effect.sync(() => {
            if (spawned.pid === undefined || spawned.code !== undefined) return;
            try {
              process.kill(spawned.pid, signal);
            } catch {
              // It exited on its own.
            }
          });
        const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(READY_TIMEOUT);
        while (true) {
          const attempt = yield* Effect.result(Connection.connect(paths.socket, options));
          if (attempt._tag === "Success") {
            if (
              spawned.pid !== undefined &&
              spawned.code === undefined &&
              attempt.success.welcome.pid !== spawned.pid
            ) {
              yield* signalSpawned("SIGKILL");
            }
            return attempt.success;
          }
          if (attempt.failure._tag !== "DaemonUnreachable") {
            yield* signalSpawned("SIGTERM");
            return yield* attempt.failure;
          }
          const code = spawned.code;
          if (code !== undefined && code !== ALREADY_RUNNING_EXIT_CODE) {
            const tail = logTail(paths.log);
            return yield* new DaemonStartFailed({
              logPath: paths.log,
              detail: `it exited with code ${code}${tail.length > 0 ? `:\n${tail}` : ""}`,
            });
          }
          if ((yield* Clock.currentTimeMillis) > deadline) {
            yield* signalSpawned("SIGTERM");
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

type Attempt = Effect.Effect<
  Connection.Connection,
  DaemonStartFailed | SocketPathTooLong | Connection.HandshakeRejected | Connection.ConnectionLost,
  Scope.Scope
>;

/** The older daemon a connection attempt met, with its activity, or undefined if it is current. */
const staleDaemon = (
  attempt: Effect.Success<Attempt> | Effect.Error<Attempt>,
  client: Versions,
): { readonly daemon: Versions; readonly activity: DaemonActivity | undefined } | undefined => {
  if (!("_tag" in attempt)) {
    const { welcome } = attempt;
    return orderBuilds(welcome.build, client.build) === "older"
      ? { daemon: welcome, activity: welcome.activity }
      : undefined;
  }
  if (
    attempt._tag !== "HandshakeRejected" ||
    attempt.error.code !== "protocol_mismatch" ||
    attempt.daemon === undefined ||
    attempt.daemon.protocol >= client.protocol
  ) {
    return undefined;
  }
  return { daemon: attempt.daemon, activity: attempt.daemon.activity };
};

const connectionOrStart: (
  paths: StatePaths,
  options: Connection.ConnectOptions,
  launcher?: DaemonLauncher,
) => Effect.Effect<
  Connection.Connection,
  | DaemonStartFailed
  | DaemonRestartBlocked
  | SocketPathTooLong
  | Connection.HandshakeRejected
  | Connection.ConnectionLost,
  Scope.Scope
> = Effect.fn("ensureDaemon.connectOrStart")(function* (
  paths,
  options,
  launcher = processLauncher,
) {
  // A hook runs inside the daemon that issued its credential: it never starts or restarts one.
  if (options.hook !== undefined) {
    return yield* Connection.connect(paths.socket, options).pipe(
      Effect.catchTags({
        DaemonUnreachable: (unreachable) =>
          Effect.fail(
            new Connection.HandshakeRejected({
              error: {
                code: "rejected",
                message: `This hook's daemon is not running (${unreachable.message}), so its run has ended.`,
              },
            }),
          ),
      }),
    );
  }
  const client: Versions = {
    protocol: options.protocol ?? currentVersions.protocol,
    build: options.build ?? currentVersions.build,
  };
  // Its own scope, so a connection to a daemon about to restart closes first.
  const scope = yield* Scope.fork(yield* Effect.scope, "sequential");
  const first = yield* Effect.result(
    connectOrSpawn(paths, options, launcher).pipe(Scope.provide(scope)),
  );
  const stale = staleDaemon(first._tag === "Success" ? first.success : first.failure, client);
  if (stale === undefined) {
    return yield* first._tag === "Success"
      ? Effect.succeed(first.success)
      : Effect.fail(first.failure);
  }
  const blocked = (reason: string) =>
    new DaemonRestartBlocked({
      daemonProtocol: stale.daemon.protocol,
      daemonBuild: stale.daemon.build,
      clientProtocol: client.protocol,
      clientBuild: client.build,
      reason,
      attached: stale.activity === undefined || stale.activity.attached > 0,
    });
  const blocker = restartBlocker(stale.activity);
  if (blocker !== undefined && first._tag === "Success") {
    // Only a CLI's: an attach wrapper's stderr is its TUI's pane.
    if (options.client === "cli") {
      yield* Console.error(
        `regent: the daemon runs an older build (${describeBuild(stale.daemon.build)}) than this CLI (${describeBuild(client.build)}) and did not restart, because ${blocker}. Run \`regent daemon restart\` to move it to the new build.`,
      );
    }
    return first.success;
  }
  if (blocker !== undefined) return yield* blocked(blocker);
  yield* Scope.close(scope, Exit.void);
  yield* launcher
    .stop(paths, options)
    .pipe(Effect.mapError((error) => blocked(`stopping it failed: ${error.message}`)));
  return yield* connectOrSpawn(paths, options, launcher);
});

/**
 * Connects to the daemon, starting it if none is listening, and restarting it first if it is
 * older than this CLI and idle.
 */
export const connectOrStart = (
  paths: StatePaths,
  options: Connection.ConnectOptions,
  launcher?: DaemonLauncher,
): Effect.Effect<
  DaemonClient.DaemonClient,
  | DaemonStartFailed
  | DaemonRestartBlocked
  | SocketPathTooLong
  | Connection.HandshakeRejected
  | Connection.ConnectionLost,
  Scope.Scope
> => connectionOrStart(paths, options, launcher).pipe(Effect.map(DaemonClient.make));
