/**
 * The Supervisor owns the Daemon's live Headless processes: at most one per Thread. It starts
 * them for deliveries, reports what they do as engine commands, stops them after the idle
 * timeout, and reports their exit, which is what releases the Lease.
 *
 * Follows t3code's `ProviderSessionManager` (`apps/server/src/orchestration-v2/ProviderSessionManager.ts`,
 * commit 73c1866): a 2-minute idle timer reset by activity (`:93-99,1754-1847`), and release on
 * observed exit (prior-art comment on #1, section 6). Deviations:
 * - t3code releases its own session entry on idle; regent's Lease is a read model, so release
 *   is an engine command dispatched when the exit is observed, never on idleness.
 * - No pinning while background work is pending (amendment 12): pi has no background tasks, and
 *   Claude's arrive with #5.
 * - The idle timer re-checks the database for a delivery the worker has not run yet, because
 *   deliveries are outbox effects here, not calls into the manager.
 */
import * as NodeCrypto from "node:crypto";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import type * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as Config from "../config/Config.ts";
import * as KeyedLock from "../engine/KeyedLock.ts";
import type { EngineHandle } from "../engine/Module.ts";
import { scrubbedEnv } from "../env.ts";
import type { Harness } from "../threads/vocabulary.ts";
import {
  DriverError,
  type DriverEvent,
  type HeadlessDrivers,
  type HeadlessProcess,
} from "./Driver.ts";
import * as ReadModel from "./readModel.ts";

export const HEADLESS_STARTED = "headless.started";
export const HEADLESS_EXITED = "headless.exited";
export const HEADLESS_SESSION_CHANGED = "headless.session-changed";
export const TURN_STARTED = "turn.started";
export const TURN_ENDED = "turn.ended";

/** Live activity for Peek, not recorded. */
export type Activity = Extract<DriverEvent, { readonly type: "activity" }>["activity"];

interface Live {
  readonly threadId: string;
  readonly generation: string;
  readonly process: HeadlessProcess;
  readonly scope: Scope.Closeable;
  readonly exitReported: Deferred.Deferred<void>;
  turns: number;
  sessionChanges: number;
  openTurnId: string | undefined;
  /** A delivery being prompted, or accepted but whose turn has not started yet. */
  pendingDeliveryId: string | undefined;
  /** Whether pi has accepted the pending delivery's prompt. */
  pendingAccepted: boolean;
  idleTimer: Fiber.Fiber<void> | undefined;
  stopping: boolean;
}

interface ThreadRow {
  readonly harness: Harness;
  readonly model: string;
  readonly cwd: string;
  readonly session_ref: string | null;
  readonly archived_at: number | null;
}

export interface SupervisorOptions {
  readonly sql: SqlClient.SqlClient;
  readonly engine: EngineHandle;
  readonly drivers: HeadlessDrivers;
  readonly configDir: string;
}

const STOP_ALL_TIMEOUT = Duration.seconds(10);

export const make = (options: SupervisorOptions) =>
  Effect.gen(function* () {
    const { sql, engine, drivers } = options;
    // Pumps, exit watchers, and idle timers live here. It closes after the stop-all finalizer
    // below (finalizers run in reverse), so stopping processes can still report their exits.
    const fibers = yield* Scope.make();
    yield* Effect.addFinalizer((exit) => Scope.close(fibers, exit));
    const readModel = ReadModel.make(sql);
    const lock = yield* KeyedLock.make<string>();
    const live = new Map<string, Live>();
    const hubs = new Map<string, PubSub.PubSub<Activity>>();

    const hub = (threadId: string) =>
      Effect.gen(function* () {
        const existing = hubs.get(threadId);
        if (existing !== undefined) return existing;
        const created = yield* PubSub.sliding<Activity>(256);
        hubs.set(threadId, created);
        return created;
      });

    const report = (commandId: string, type: string, threadId: string, payload: unknown) =>
      engine.dispatch({ commandId, type, threadId, payload }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("A Headless process report was not recorded", {
            threadId,
            type,
            cause: String(cause),
          }),
        ),
        Effect.asVoid,
      );

    const idleTimeout = Effect.sync(() => {
      const settings = Config.load(options.configDir).settings;
      return Duration.seconds("problem" in settings ? 120 : settings.headlessIdleTimeoutSeconds);
    });

    const cancelIdle = (entry: Live) =>
      Effect.suspend(() => {
        const timer = entry.idleTimer;
        entry.idleTimer = undefined;
        return timer === undefined ? Effect.void : Fiber.interrupt(timer);
      });

    /** Waits for the process's exit to be reported, so the Lease is released before returning. */
    const stopEntry = (entry: Live) =>
      Effect.gen(function* () {
        entry.stopping = true;
        yield* entry.process.stop;
        yield* Deferred.await(entry.exitReported);
      });

    const armIdle = (entry: Live) =>
      Effect.gen(function* () {
        yield* cancelIdle(entry);
        const timeout = yield* idleTimeout;
        entry.idleTimer = yield* Effect.sleep(timeout).pipe(
          Effect.andThen(
            lock.withLock(
              entry.threadId,
              Effect.gen(function* () {
                if (live.get(entry.threadId) !== entry) return;
                if (entry.openTurnId !== undefined || entry.pendingDeliveryId !== undefined) return;
                // A delivery the worker has not run yet keeps the process warm for it.
                if ((yield* readModel.unfinishedDeliveries(entry.threadId)).length > 0) return;
                entry.idleTimer = undefined;
                yield* stopEntry(entry);
              }),
            ),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("Idle teardown failed", {
              threadId: entry.threadId,
              cause: String(cause),
            }),
          ),
          Effect.forkIn(fibers),
        );
      });

    const onEvent = (entry: Live, event: DriverEvent) =>
      Effect.gen(function* () {
        const { threadId, generation } = entry;
        switch (event.type) {
          case "turn-started": {
            if (entry.openTurnId !== undefined) return;
            yield* cancelIdle(entry);
            const turnId = `${generation}:${++entry.turns}`;
            const deliveryId = entry.pendingDeliveryId;
            entry.openTurnId = turnId;
            entry.pendingDeliveryId = undefined;
            entry.pendingAccepted = false;
            return yield* report(`${turnId}:started`, TURN_STARTED, threadId, {
              turnId,
              ...(deliveryId === undefined ? {} : { deliveryId }),
            });
          }
          case "turn-ended": {
            const turnId = entry.openTurnId;
            if (turnId === undefined) return;
            entry.openTurnId = undefined;
            // pi is idle, so a prompt it already accepted was read in this turn.
            if (entry.pendingAccepted) {
              entry.pendingDeliveryId = undefined;
              entry.pendingAccepted = false;
            }
            yield* report(`${turnId}:ended`, TURN_ENDED, threadId, {
              turnId,
              outcome: event.outcome,
              ...(event.finalText === undefined ? {} : { finalText: event.finalText }),
            });
            if (entry.pendingDeliveryId === undefined) yield* armIdle(entry);
            return;
          }
          case "session-changed":
            return yield* report(
              `${generation}:session:${++entry.sessionChanges}`,
              HEADLESS_SESSION_CHANGED,
              threadId,
              { generation, sessionRef: event.sessionRef },
            );
          case "activity":
            return yield* PubSub.publish(yield* hub(threadId), event.activity);
        }
      });

    /**
     * Uninterruptible: once the Lease is recorded, the exit watcher must be running, or an
     * interrupt (an archive cancelling the delivery) would orphan the process and its Lease.
     */
    const start = (threadId: string) =>
      Effect.gen(function* () {
        const thread = (yield* sql<ThreadRow>`
          SELECT harness, model, cwd, session_ref, archived_at FROM threads WHERE thread_id = ${threadId}
        `.pipe(Effect.orDie))[0];
        if (thread === undefined || thread.archived_at !== null) {
          return yield* new DriverError({ operation: "start", detail: "the Thread is archived" });
        }
        const driver = drivers[thread.harness];
        if (driver === undefined) {
          return yield* new DriverError({
            operation: "start",
            detail: `regent has no Headless Driver for ${thread.harness}`,
          });
        }
        const generation = NodeCrypto.randomUUID();
        const scope = yield* Scope.make();
        const spawned = yield* driver
          .start({
            threadId,
            cwd: thread.cwd,
            model: thread.model,
            sessionRef: thread.session_ref ?? undefined,
            env: scrubbedEnv(process.env, {
              REGENT_THREAD: threadId,
              REGENT_HEADLESS: "1",
            }),
          })
          .pipe(
            Scope.provide(scope),
            Effect.onError(() => Scope.close(scope, Exit.void)),
          );
        // The Lease is recorded before any prompt. A refusal (archived meanwhile, or another
        // holder) stops the process again.
        const acquired = yield* Effect.result(
          engine.dispatch({
            commandId: `${generation}:started`,
            type: HEADLESS_STARTED,
            threadId,
            payload: {
              generation,
              pid: spawned.pid,
              processStart: spawned.processStart,
              sessionRef: spawned.sessionRef,
            },
          }),
        );
        if (acquired._tag === "Failure") {
          yield* spawned.stop;
          yield* Scope.close(scope, Exit.void);
          return yield* new DriverError({
            operation: "start",
            detail: `the Lease was refused: ${acquired.failure.message}`,
          });
        }
        const entry: Live = {
          threadId,
          generation,
          process: spawned,
          scope,
          exitReported: yield* Deferred.make<void>(),
          turns: 0,
          sessionChanges: 0,
          openTurnId: undefined,
          pendingDeliveryId: undefined,
          pendingAccepted: false,
          idleTimer: undefined,
          stopping: false,
        };
        live.set(threadId, entry);

        const pump = yield* spawned.events.pipe(
          Stream.runForEach((event) => onEvent(entry, event)),
          Effect.forkIn(fibers),
        );
        yield* spawned.exited.pipe(
          Effect.flatMap((exit) =>
            Effect.gen(function* () {
              // Everything the process reported comes before its exit, so a turn it started is
              // recorded before the exit cuts it.
              yield* Fiber.await(pump);
              if (live.get(threadId) === entry) live.delete(threadId);
              yield* cancelIdle(entry);
              yield* report(`${generation}:exited`, HEADLESS_EXITED, threadId, {
                generation,
                ...(exit.code === undefined ? {} : { code: exit.code }),
                detail: entry.stopping ? `stopped by regent (${exit.detail})` : exit.detail,
              });
            }),
          ),
          Effect.ensuring(
            Deferred.succeed(entry.exitReported, undefined).pipe(
              Effect.andThen(Scope.close(scope, Exit.void)),
            ),
          ),
          Effect.forkIn(fibers),
        );
        return entry;
      }).pipe(Effect.uninterruptible);

    // On Daemon shutdown, stop every process so each Lease is released before the database closes.
    yield* Effect.addFinalizer(() =>
      Effect.forEach([...live.values()], stopEntry, {
        concurrency: "unbounded",
        discard: true,
      }).pipe(Effect.timeoutOption(STOP_ALL_TIMEOUT), Effect.asVoid),
    );

    return {
      /** Starts or reuses the Thread's process and hands it the prompt. */
      deliver: (threadId: string, deliveryId: string, prompt: string) =>
        lock.withLock(
          threadId,
          Effect.gen(function* () {
            const entry = live.get(threadId) ?? (yield* start(threadId));
            yield* cancelIdle(entry);
            entry.pendingDeliveryId = deliveryId;
            entry.pendingAccepted = false;
            const accepted = yield* entry.process.prompt(prompt).pipe(
              Effect.tapError(() =>
                Effect.sync(() => {
                  if (entry.pendingDeliveryId === deliveryId) entry.pendingDeliveryId = undefined;
                }),
              ),
            );
            if (entry.pendingDeliveryId === deliveryId) entry.pendingAccepted = true;
            if (accepted.disposition === "handled") {
              entry.pendingDeliveryId = undefined;
              if (entry.openTurnId === undefined) yield* armIdle(entry);
            }
            return accepted;
          }),
        ),
      /** Stops the Thread's process, if any, and waits until its exit is recorded. */
      stop: (threadId: string) =>
        lock.withLock(
          threadId,
          Effect.suspend(() => {
            const entry = live.get(threadId);
            return entry === undefined ? Effect.void : stopEntry(entry);
          }),
        ),
      /** Live tool and text activity for Peek, from the moment of subscribing. */
      activity: (threadId: string) =>
        hub(threadId).pipe(Effect.flatMap(PubSub.subscribe), Effect.map(Stream.fromSubscription)),
      pid: (threadId: string) => live.get(threadId)?.process.pid,
    };
  });

export type Supervisor = Effect.Success<ReturnType<typeof make>>;
