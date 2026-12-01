/**
 * The test seam: an in-process Daemon on a temp state directory, driven only through the
 * socket protocol, with Layer-swappable modules and ports. `it.effect` supplies the
 * TestClock, so tests move time with `TestClock.adjust`.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Fixtures make real temporary state and config directories.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";
import * as Connection from "../src/client/Connection.ts";
import * as Daemon from "../src/daemon/Daemon.ts";
import type { DatabaseWriterExited } from "../src/daemon/Database.ts";
import { DaemonModules, type EngineHandle, type ModuleFactory } from "../src/engine/Module.ts";
import { type SocketPathTooLong, statePaths } from "../src/paths.ts";
import type { Call, Versions } from "../src/protocol.ts";

/** Short, because socket paths have a small limit (`maxSocketPathBytes` in src/paths.ts). */
export const tempStateDir: Effect.Effect<string, never, Scope.Scope> = Effect.acquireRelease(
  Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rg-"))),
  (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
);

export interface TestDaemon {
  readonly socketPath: string;
  readonly untilStop: Effect.Effect<void, DatabaseWriterExited>;
}

export interface BootOptions {
  readonly stateDir: string;
  readonly modules?: ReadonlyArray<ModuleFactory>;
  /** Plays an older or newer Daemon. */
  readonly versions?: Versions;
}

/** Boots a Daemon for the scope. Restart tests boot again on the same directory in a new scope. */
export const bootDaemon = (
  options: BootOptions,
): Effect.Effect<TestDaemon, Daemon.DaemonStartError, Scope.Scope> =>
  Daemon.start({
    stateDir: options.stateDir,
    ...(options.versions === undefined ? {} : { versions: options.versions }),
  }).pipe(
    Effect.provideService(DaemonModules, options.modules ?? []),
    Effect.map((daemon) => ({ socketPath: daemon.paths.socket, untilStop: daemon.untilStop })),
  );

export interface TestClient {
  readonly call: (
    call: Call,
  ) => Effect.Effect<unknown, Connection.CallFailed | Connection.ConnectionLost>;
  /** A dispatch that returns the error frame instead of failing, for asserting rejections. */
  readonly dispatch: (command: {
    readonly commandId: string;
    readonly type: string;
    readonly threadId?: string;
    readonly payload: unknown;
  }) => Effect.Effect<unknown, Connection.ConnectionLost>;
  readonly subscribe: (
    name: string,
    input: unknown,
  ) => Stream.Stream<unknown, Connection.CallFailed | Connection.ConnectionLost>;
}

export const connect = (
  socketPath: string,
  options: Partial<Connection.ConnectOptions> = {},
): Effect.Effect<
  TestClient,
  | SocketPathTooLong
  | Connection.DaemonUnreachable
  | Connection.HandshakeRejected
  | Connection.ConnectionLost,
  Scope.Scope
> =>
  Connection.connect(socketPath, { client: "cli", ...options }).pipe(
    Effect.map((connection) => ({
      call: connection.call,
      dispatch: (command) =>
        connection
          .call({ type: "dispatch", command })
          .pipe(
            Effect.catchTags({ CallFailed: (failed) => Effect.succeed({ error: failed.error }) }),
          ),
      subscribe: connection.subscribe,
    })),
  );

/**
 * Wraps the engine a module reports to, so `run` happens as soon as a command of `type` the
 * module dispatched commits, before the module's next step. Provide it to a module factory with
 * `Effect.updateService(DaemonEngine, ...)`.
 */
export const afterCommit =
  (type: string, run: Effect.Effect<void>) =>
  (engine: EngineHandle): EngineHandle => ({
    ...engine,
    dispatch: (command) =>
      engine.dispatch(command).pipe(Effect.tap(() => (command.type === type ? run : Effect.void))),
  });

/**
 * A Daemon crash at this moment, as the database sees it: every write committed so far and none
 * after. Restart tests take the image while the first Daemon runs, close that Daemon (whose
 * shutdown then writes nothing that counts), and put the image back before booting the next
 * one on the same directory: t3code's two runtimes on one database file
 * (`O2/testkit/OrchestratorReplayRecovery.integration.test.ts:182-273`, commit 73c1866), with
 * the crash point chosen exactly.
 */
export const crashImage = (stateDir: string) =>
  Effect.sync(() => {
    const database = statePaths(stateDir).database;
    const image = `${database}.crash`;
    const reader = new NodeSqlite.DatabaseSync(database, { readOnly: true });
    try {
      reader.exec(`VACUUM INTO '${image.replaceAll("'", "''")}'`);
    } finally {
      reader.close();
    }
    return {
      /** Puts the image back as the database. Run once the crashed Daemon has closed. */
      restore: Effect.sync(() => {
        for (const suffix of ["", "-wal", "-shm"]) {
          NodeFS.rmSync(`${database}${suffix}`, { force: true });
        }
        NodeFS.renameSync(image, database);
      }),
    };
  });
