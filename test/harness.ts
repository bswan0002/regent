/**
 * The test seam: an in-process daemon on a temp state directory, driven only through the
 * socket protocol, with Layer-swappable modules and ports. `it.effect` supplies the
 * TestClock, so tests move time with `TestClock.adjust`.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Fixtures make real temporary state and config directories.
import type { StopOutcome } from "../src/client/stopDaemon.ts";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as Connection from "../src/client/Connection.ts";
import * as DaemonClient from "../src/client/DaemonClient.ts";
import * as Daemon from "../src/daemon/Daemon.ts";
import type { DatabaseWriterExited } from "../src/daemon/Database.ts";
import type { DrainCeilingReached, DrainStalled } from "../src/engine/Worker.ts";
import { DaemonModules, type EngineHandle, type ModuleFactory } from "../src/engine/Module.ts";
import { type SocketPathTooLong, statePaths } from "../src/paths.ts";
import {
  type CommandOperation,
  commandOperation,
  type PayloadOf,
  type ResultOf,
} from "../src/engine/Operation.ts";
import type { ProtocolError, Versions } from "../src/protocol.ts";
import { realDeadline } from "./realWait.ts";

/** Short, because socket paths have a small limit (`maxSocketPathBytes` in src/paths.ts). */
export const tempStateDir: Effect.Effect<string, never, Scope.Scope> = Effect.acquireRelease(
  Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rg-"))),
  (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
);

export interface TestDrainOptions {
  /**
   * Steps the TestClock to each waiting effect's claimable time and keeps draining, so retries,
   * timers, and watches run. The clock is left at the last one's time. It stops at a watch that
   * found nothing since the last command committed, such as the pid watch of a TUI still running.
   */
  readonly advance?: boolean;
  /** How many effects may run before the drain fails with `DrainCeilingReached`. */
  readonly maxEffects?: number;
  /**
   * How many effects the test holds running, such as a steer under the fake driver's
   * `echoSteersEarly`: the drain returns while they run. Await the hold's milestone first
   * (`steered`), so they are running when the drain starts.
   */
  readonly held?: number;
  /**
   * Real time after which the drain fails with `DrainStalled`, naming the effects still running
   * and the `held` count declared, where the test would otherwise hit Vitest's timeout. Defaults
   * to `DRAIN_DEADLINE_MS`.
   */
  readonly deadlineMs?: number;
}

/** Under the 30 s `testTimeout` (vite.config.ts), so a stuck drain reports before Vitest does. */
const DRAIN_DEADLINE_MS = 20_000;

/**
 * Waits until the daemon's effect worker is idle: no effect running and none due. Returns how
 * many effects ran since the last drain. It does not wait for work outside the outbox, such as
 * a driver event the Supervisor is still handling: await the fake driver's `handled` first.
 */
export type Drain = (
  options?: TestDrainOptions,
) => Effect.Effect<number, DrainCeilingReached | DrainStalled>;

export interface TestDaemon {
  readonly socketPath: string;
  readonly untilStop: Effect.Effect<void, DatabaseWriterExited>;
  readonly drain: Drain;
}

export interface BootOptions {
  readonly stateDir: string;
  readonly modules?: ReadonlyArray<ModuleFactory>;
  /** Plays an older or newer daemon. */
  readonly versions?: Versions;
  /** Plays a daemon run from this root (#555). */
  readonly root?: string;
  /** A smaller engine stream buffer, for a reader that falls behind. */
  readonly streamBuffer?: number;
}

/**
 * Boots a daemon for the scope. Restart tests boot again on the same directory in a new scope.
 * Its database syncs only at checkpoints (`crash` durability): a crash test takes `crashImage`,
 * which a power-cut sync would not change.
 */
export const bootDaemon = (
  options: BootOptions,
): Effect.Effect<TestDaemon, Daemon.DaemonStartError, Scope.Scope> =>
  Daemon.start({
    stateDir: options.stateDir,
    durability: "crash",
    ...(options.versions === undefined ? {} : { versions: options.versions }),
    ...(options.root === undefined ? {} : { root: options.root }),
    ...(options.streamBuffer === undefined ? {} : { streamBuffer: options.streamBuffer }),
  }).pipe(
    Effect.provideService(DaemonModules, options.modules ?? []),
    Effect.map((daemon): TestDaemon => ({
      socketPath: daemon.paths.socket,
      untilStop: daemon.untilStop,
      drain: (drainOptions = {}) => {
        const deadlineMs = drainOptions.deadlineMs ?? DRAIN_DEADLINE_MS;
        return daemon.drain({
          ...(drainOptions.advance === true ? { advance: TestClock.setTime } : {}),
          ...(drainOptions.maxEffects === undefined ? {} : { maxEffects: drainOptions.maxEffects }),
          ...(drainOptions.held === undefined ? {} : { held: drainOptions.held }),
          deadline: { ms: deadlineMs, wait: realDeadline(deadlineMs) },
        });
      },
    })),
  );

/** A rejection, as the daemon's error frame carries it. */
/**
 * What a test launcher's `stop` reports once it closed an in-process daemon's scope. Its pid is
 * this process's, which must never be signalled.
 */
export const stoppedInProcess: StopOutcome = {
  _tag: "Stopped",
  pid: process.pid,
  killed: false,
  unsettled: [],
};

export interface Rejection {
  readonly error: ProtocolError;
}

const isCallFailed = Schema.is(Connection.CallFailed);

const rejection = (failed: Connection.CallFailed): Rejection => ({ error: failed.error });

export const isRejection = (value: unknown): value is Rejection =>
  typeof value === "object" && value !== null && "error" in value;

/** A reply a test expects to succeed. */
export const accepted = <A>(reply: A | Rejection): A => {
  if (isRejection(reply)) throw new Error(`Expected success, got: ${reply.error.message}`);
  return reply;
};

/** A reply a test expects the daemon to refuse. */
export const refusal = <A>(reply: A | Rejection): Rejection => {
  if (!isRejection(reply)) throw new Error(`Expected a rejection, got: ${JSON.stringify(reply)}`);
  return reply;
};

/** The error frame of a call a test expects the daemon to refuse. A call that succeeds fails. */
export const rejected = <A, E>(
  call: Effect.Effect<A, E>,
): Effect.Effect<Rejection, A | Exclude<E, Connection.CallFailed>> =>
  Effect.flip(call).pipe(
    Effect.flatMap((error) =>
      isCallFailed(error)
        ? Effect.succeed(rejection(error))
        : Effect.fail(error as Exclude<E, Connection.CallFailed>),
    ),
  );

/**
 * An operation with no Schema of its own, for engine probe modules (which have no catalogue),
 * commands only the daemon's own effects send, and payloads a test sends malformed on purpose.
 */
export const looseCommand = (name: string) =>
  commandOperation(name, { payload: Schema.Unknown, result: Schema.Unknown });
/** The typed daemon client, with rejections as values for tests that assert them. */
export interface TestClient extends DaemonClient.DaemonClient {
  /** `dispatchReply`, answering a rejection with its error frame instead of failing. */
  readonly tryDispatch: <Op extends CommandOperation>(
    operation: Op,
    payload: PayloadOf<Op>,
    options?: DaemonClient.DispatchOptions,
  ) => Effect.Effect<
    DaemonClient.Reply<ResultOf<Op>> | Rejection,
    Connection.ConnectionLost | DaemonClient.UnreadableResult
  >;
  /** A command envelope as a probe module's test writes it, by its type's loose operation. */
  readonly send: (command: {
    readonly commandId: string;
    readonly type: string;
    readonly threadId?: string;
    readonly payload: unknown;
  }) => Effect.Effect<
    DaemonClient.Reply<unknown> | Rejection,
    Connection.ConnectionLost | DaemonClient.UnreadableResult
  >;
}

const testClient = (daemon: DaemonClient.DaemonClient): TestClient => {
  const tryDispatch: TestClient["tryDispatch"] = (operation, payload, options) =>
    daemon
      .dispatchReply(operation, payload, options)
      .pipe(Effect.catchTags({ CallFailed: (failed) => Effect.succeed(rejection(failed)) }));
  return {
    ...daemon,
    tryDispatch,
    send: ({ commandId, type, threadId, payload }) =>
      tryDispatch(looseCommand(type), payload, {
        commandId,
        ...(threadId === undefined ? {} : { threadId }),
      }),
  };
};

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
> => DaemonClient.connect(socketPath, { client: "cli", ...options }).pipe(Effect.map(testClient));

/**
 * Wraps the engine a module reports to, so `run` happens as soon as a command of `type` the
 * module dispatched commits, before the module's next step. Provide it to a module factory with
 * `Effect.updateService(DaemonEngine, ...)`.
 */
export const afterCommit =
  (type: string, run: Effect.Effect<void>) =>
  (engine: EngineHandle): EngineHandle => ({
    ...engine,
    dispatch: (command, options) =>
      engine
        .dispatch(command, options)
        .pipe(Effect.tap(() => (command.type === type ? run : Effect.void))),
  });

/**
 * A daemon crash at this moment, as the database sees it: every write committed so far and none
 * after. Restart tests take the image while the first daemon runs, close that daemon (whose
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
      /** Puts the image back as the database. Run once the crashed daemon has closed. */
      restore: Effect.sync(() => {
        for (const suffix of ["", "-wal", "-shm"]) {
          NodeFS.rmSync(`${database}${suffix}`, { force: true });
        }
        NodeFS.renameSync(image, database);
      }),
    };
  });
