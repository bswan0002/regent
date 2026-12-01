/**
 * The Daemon: lock, database, engine, recovery, worker, then the socket.
 *
 * Startup order follows t3code (`apps/server/src/server.ts:1001-1058`,
 * `serverRuntimeStartup.ts`): the lock comes before the database, and the socket listens
 * only after recovery, so a connection that succeeds means the Daemon is ready.
 */
// @effect-diagnostics nodeBuiltinImport:off -- The state directory and runtime record use the same synchronous node:fs calls as OwnershipLock and RuntimeRecord.
import * as NodeFS from "node:fs";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import { coreModule } from "../engine/coreModule.ts";
import * as Engine from "../engine/Engine.ts";
import { DaemonEngine, DaemonModules, DaemonSocketPath } from "../engine/Module.ts";
import * as Worker from "../engine/Worker.ts";
import { checkSocketPath, type SocketPathTooLong, type StatePaths, statePaths } from "../paths.ts";
import { BUILD_VERSION, PROTOCOL_VERSION, type StatusResult } from "../protocol.ts";
import * as Database from "./Database.ts";
import * as NodeSqliteClient from "../sqlite/NodeSqliteClient.ts";
import * as OwnershipLock from "./OwnershipLock.ts";
import * as RuntimeRecord from "./RuntimeRecord.ts";
import * as SocketServer from "./SocketServer.ts";

export interface DaemonConfig {
  readonly stateDir: string;
}

export interface RunningDaemon {
  readonly paths: StatePaths;
  /** Completes when a client asks the Daemon to stop; fails if the Daemon can no longer run. */
  readonly untilStop: Effect.Effect<void, Database.DatabaseWriterExited>;
}

export type DaemonStartError =
  | SocketPathTooLong
  | OwnershipLock.DaemonAlreadyRunning
  | OwnershipLock.OwnershipLockError
  | Database.DatabaseTooNew
  | Database.DatabaseDamaged
  | Database.DatabaseOpenError
  | SocketServer.SocketListenError;

/** The Daemon runs until the scope closes. */
export const start: (
  config: DaemonConfig,
) => Effect.Effect<RunningDaemon, DaemonStartError, Scope.Scope | DaemonModules> = Effect.fn(
  "Daemon.start",
)(function* (config) {
  const paths = statePaths(config.stateDir);
  yield* checkSocketPath(paths.socket);
  NodeFS.mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  yield* OwnershipLock.acquire(paths.lock);
  const stop = yield* Deferred.make<void, Database.DatabaseWriterExited>();
  const sql = yield* Database.open(paths.database, (error) =>
    Deferred.doneUnsafe(stop, Effect.fail(error)),
  );

  const factories = yield* DaemonModules;
  // Modules are built before the engine, so their handle waits for it.
  const engineReady = yield* Deferred.make<Engine.Engine>();
  const handle = DaemonEngine.of({
    dispatch: Effect.fn("Daemon.engineDispatch")(function* (command) {
      const engine = yield* Deferred.await(engineReady);
      return yield* engine.dispatch(command);
    }),
    subscribe: Deferred.await(engineReady).pipe(Effect.flatMap((engine) => engine.subscribe)),
  });
  const modules = yield* Effect.forEach([coreModule, ...factories], (factory) =>
    factory.pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.provideService(DaemonEngine, handle),
      Effect.provideService(DaemonSocketPath, paths.socket),
    ),
  );
  const engine = yield* Engine.make(sql, modules);
  yield* Deferred.succeed(engineReady, engine);

  // Recovery, before the worker claims anything (amendment 1 of #1).
  const reconciled = yield* engine.outbox
    .reconcileAfterProcessLoss({
      processBoundTypes: engine.processBoundEffectTypes,
      now: yield* Clock.currentTimeMillis,
    })
    .pipe(Effect.orDie);
  if (reconciled.cancelled + reconciled.requeued > 0) {
    yield* Effect.logInfo("Recovered the effect outbox", reconciled);
  }
  for (const module of modules) if (module.recover !== undefined) yield* module.recover;

  const worker = Worker.make(engine, {
    workerId: `daemon:${process.pid}:${SecureRandom.uuidV4Unsafe()}`,
  });
  yield* Effect.forkScoped(worker.run);

  const status: Effect.Effect<StatusResult, never> = sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM threads WHERE archived_at IS NULL
    `.pipe(
    NodeSqliteClient.readOnly,
    Effect.orDie,
    Effect.map((rows) => ({
      type: "status" as const,
      pid: process.pid,
      protocol: PROTOCOL_VERSION,
      build: BUILD_VERSION,
      threads: Number(rows[0]?.count ?? 0),
    })),
  );
  yield* SocketServer.listen(paths.socket, {
    engine,
    status,
    requestStop: Deferred.succeed(stop, undefined).pipe(Effect.asVoid),
  });

  // Published only once ready, cleared on the way out.
  const startedAt = yield* Clock.currentTimeMillis;
  yield* Effect.acquireRelease(
    Effect.sync(() =>
      RuntimeRecord.write(paths.runtime, {
        pid: process.pid,
        build: BUILD_VERSION,
        protocol: PROTOCOL_VERSION,
        startedAt,
      }),
    ),
    () => Effect.sync(() => NodeFS.rmSync(paths.runtime, { force: true })),
  );

  return { paths, untilStop: Deferred.await(stop) };
});
