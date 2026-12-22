/**
 * The daemon: lock, database, engine, recovery, worker, then the socket.
 *
 * Startup order follows t3code (`apps/server/src/server.ts:1001-1058`,
 * `serverRuntimeStartup.ts`): the lock comes before the database, and the socket listens
 * only after recovery, so a connection that succeeds means the daemon is ready.
 */
// @effect-diagnostics nodeBuiltinImport:off -- The state directory and runtime record use the same synchronous node:fs calls as OwnershipLock and RuntimeRecord.
import * as NodeFS from "node:fs";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { coreModule } from "../engine/coreModule.ts";
import * as Engine from "../engine/Engine.ts";
import { DaemonEngine, DaemonModules, DaemonRoot, DaemonSocketPath } from "../engine/Module.ts";
import { HookRuns, makeHookRuns } from "../hooks/HookRuns.ts";
import * as Worker from "../engine/Worker.ts";
import { checkSocketPath, type SocketPathTooLong, type StatePaths, statePaths } from "../paths.ts";
import {
  currentVersions,
  type DaemonActivity,
  type StatusResult,
  type Versions,
} from "../protocol.ts";
import * as Database from "./Database.ts";
import { REGENT_ROOT } from "../regentFiles.ts";
import { attachRoots } from "../attach/attachRoots.ts";
import * as NodeSqliteClient from "../sqlite/NodeSqliteClient.ts";
import * as OwnershipLock from "./OwnershipLock.ts";
import * as RuntimeRecord from "./RuntimeRecord.ts";
import * as SocketServer from "./SocketServer.ts";
import { SETTLE_LIMIT } from "./stopGrace.ts";

export interface DaemonConfig {
  readonly stateDir: string;
  /** Overrides for tests that play an older or newer daemon. */
  readonly versions?: Versions;
  /** The root its status reports (#555), for tests that play a daemon run from elsewhere. */
  readonly root?: string;
  /** Overrides the engine's stream buffer, for tests whose reader falls behind. */
  readonly streamBuffer?: number;
  /** `crash` for tests, whose temporary databases need no power-cut durability. */
  readonly durability?: Database.Durability;
}

export interface RunningDaemon {
  readonly paths: StatePaths;
  /** Production lifetime guard. Tests opt in so it never advances their TestClock. */
  readonly untilIdle: (milliseconds: number) => Effect.Effect<void>;
  /** Completes when a client asks the daemon to stop; fails if the daemon can no longer run. */
  readonly untilStop: Effect.Effect<void, Database.DatabaseWriterExited>;
  /** Waits for the effect worker to go idle (`Worker.drain`). Only tests call it. */
  readonly drain: (
    options?: Worker.DrainOptions,
  ) => Effect.Effect<number, Worker.DrainCeilingReached | Worker.DrainStalled>;
}

export type DaemonStartError =
  | SocketPathTooLong
  | OwnershipLock.DaemonAlreadyRunning
  | OwnershipLock.OwnershipLockError
  | Database.DatabaseTooNew
  | Database.DatabaseSkipsMigrations
  | Database.DatabaseDamaged
  | Database.DatabaseOpenError
  | SocketServer.SocketListenError;

/** The daemon runs until the scope closes. */
export const start: (
  config: DaemonConfig,
) => Effect.Effect<RunningDaemon, DaemonStartError, Scope.Scope | DaemonModules> = Effect.fn(
  "Daemon.start",
)(function* (config) {
  const paths = statePaths(config.stateDir);
  const versions = config.versions ?? currentVersions;
  yield* checkSocketPath(paths.socket);
  NodeFS.mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  yield* OwnershipLock.acquire(paths.lock);
  const stop = yield* Deferred.make<void, Database.DatabaseWriterExited>();
  const sql = yield* Database.open(
    paths.database,
    (error) => Deferred.doneUnsafe(stop, Effect.fail(error)),
    config.durability,
  );

  const factories = yield* DaemonModules;
  // Modules are built before the engine, so their handle waits for it.
  const engineReady = yield* Deferred.make<Engine.Engine>();
  const handle = DaemonEngine.of({
    dispatch: Effect.fn("Daemon.engineDispatch")(function* (command, options) {
      const engine = yield* Deferred.await(engineReady);
      return yield* engine.dispatch(command, options);
    }),
    query: Effect.fn("Daemon.engineQuery")(function* (name, input, options) {
      const engine = yield* Deferred.await(engineReady);
      return yield* engine.query(name, input, options);
    }),
    subscribe: Deferred.await(engineReady).pipe(Effect.flatMap((engine) => engine.subscribe)),
  });
  const hookRuns = makeHookRuns();
  const root = config.root ?? REGENT_ROOT;
  const modules = yield* Effect.forEach([coreModule, ...factories], (factory) =>
    factory.pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.provideService(DaemonEngine, handle),
      Effect.provideService(DaemonSocketPath, paths.socket),
      Effect.provideService(DaemonRoot, root),
      Effect.provideService(HookRuns, hookRuns),
    ),
  );
  const engine = yield* Engine.make(
    sql,
    modules,
    config.streamBuffer === undefined ? {} : { streamBuffer: config.streamBuffer },
  );
  yield* Deferred.succeed(engineReady, engine);

  // Recovery, before the worker claims anything (amendment 1 of #1; t3code
  // `EffectOutbox.ts:556-588` after `ProviderRuntimeRecoveryService.ts:1130-1191`): cancel the
  // process-bound effects of the processes the last daemon lost, recover each Thread from its
  // read models, and only then requeue the replay-safe effects.
  const cancelled = yield* engine.outbox
    .cancelProcessBound({
      processBoundTypes: engine.processBoundEffectTypes,
      now: yield* Clock.currentTimeMillis,
    })
    .pipe(Effect.orDie);
  for (const module of modules) if (module.recover !== undefined) yield* module.recover;
  const requeued = yield* engine.outbox
    .requeueReplaySafe(yield* Clock.currentTimeMillis)
    .pipe(Effect.orDie);
  if (cancelled + requeued > 0) {
    yield* Effect.logInfo("Recovered the effect outbox", { cancelled, requeued });
  }

  const worker = Worker.make(engine, {
    workerId: `daemon:${process.pid}:${SecureRandom.uuidV4Unsafe()}`,
  });
  yield* Effect.forkScoped(worker.run);

  const status: Effect.Effect<StatusResult, never> = Effect.all([
    sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM threads WHERE archived_at IS NULL
    `,
    attachRoots(sql),
  ]).pipe(
    NodeSqliteClient.readOnly,
    Effect.orDie,
    Effect.map(([threads, attaches]) => ({
      type: "status" as const,
      pid: process.pid,
      protocol: versions.protocol,
      build: versions.build,
      threads: Number(threads[0]?.count ?? 0),
      ...(process.env["PATH"] === undefined ? {} : { path: process.env["PATH"] }),
      root,
      attachRoots: attaches,
    })),
  );
  // Attached as `regent list` counts it: an attach recorded, since a shared one holds no lease.
  const activity: Effect.Effect<DaemonActivity, SqlError> = sql<{
    readonly turns: number;
    readonly attached: number;
  }>`
      SELECT
        (SELECT COUNT(*) FROM (
          SELECT thread_id FROM turns WHERE status = 'open'
          UNION
          SELECT thread_id FROM deliveries WHERE status IN ('scheduled', 'sent')
          UNION
          SELECT thread_id FROM subagents WHERE ended_at IS NULL
        )) AS turns,
        (SELECT COUNT(*) FROM attachments) AS attached
    `.pipe(
    NodeSqliteClient.readOnly,
    Effect.flatMap((rows) =>
      Effect.forEach(modules, (module) => module.busy ?? Effect.succeed(0)).pipe(
        Effect.map((busy) => ({
          turns: Number(rows[0]?.turns ?? 0),
          attached: Number(rows[0]?.attached ?? 0),
          background: busy.reduce((sum, count) => sum + count, 0),
        })),
      ),
    ),
  );
  const quiesce = Effect.forEach(
    modules,
    (module) => module.quiesce?.(SETTLE_LIMIT) ?? Effect.succeed([]),
    { concurrency: "unbounded" },
  ).pipe(Effect.map((unsettled) => unsettled.flat()));
  const idleGeneration = yield* SocketServer.listen(paths.socket, {
    versions,
    engine,
    hookRuns,
    activity,
    status,
    quiesce,
    requestStop: Deferred.succeed(stop, undefined).pipe(Effect.asVoid),
  });

  // Published only once ready, cleared on the way out.
  const startedAt = yield* Clock.currentTimeMillis;
  yield* Effect.acquireRelease(
    Effect.sync(() =>
      RuntimeRecord.write(paths.runtime, {
        pid: process.pid,
        build: versions.build,
        protocol: versions.protocol,
        startedAt,
      }),
    ),
    () => Effect.sync(() => NodeFS.rmSync(paths.runtime, { force: true })),
  );

  // The global PR sweep schedules itself even with no targets. Every pollable target
  // belongs to a live Thread. All other pending timers count, however far in the future.
  const quiet = sql<{ busy: number }>`
    SELECT EXISTS(SELECT 1 FROM threads WHERE archived_at IS NULL)
      OR EXISTS(SELECT 1 FROM waits WHERE ended_at IS NULL)
      OR EXISTS(SELECT 1 FROM messages WHERE not_before IS NOT NULL AND status = 'pending')
      OR EXISTS(SELECT 1 FROM effect_outbox WHERE status = 'running'
        OR (status = 'pending' AND effect_type <> 'pull-requests.watch')) AS busy
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => rows[0]?.busy === 0),
    Effect.orElseSucceed(() => false),
  );
  const untilIdle = Effect.fn("Daemon.untilIdle")(function* (milliseconds: number) {
    if (milliseconds === 0) return yield* Effect.never;
    let previous = (yield* quiet) ? yield* idleGeneration : undefined;
    while (true) {
      yield* Effect.sleep(milliseconds);
      const current = yield* idleGeneration;
      const idle = current !== undefined && (yield* quiet) && current === (yield* idleGeneration);
      if (idle && current === previous) return;
      previous = idle ? current : undefined;
    }
  });
  return { paths, untilIdle, untilStop: Deferred.await(stop), drain: worker.drain };
});
