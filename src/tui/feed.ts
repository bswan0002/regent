/**
 * The app's `FleetFeed` over the daemon socket: `subscribe` is the typed client's, so the TUI reads
 * the fleet exactly as any other socket client would. When the stream ends, the feed says why,
 * counts down to its next try, connects anew, and follows the fleet again, backing off while the
 * Daemon stays away (spec `docs/research/tui-redesign.md`, States; decision 7).
 */
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type { DaemonClient } from "../client/DaemonClient.ts";
import type { FleetEvent } from "../fleet/fleetStream.ts";
import { Fleet } from "../threads/operations.ts";
import type { FleetFeed } from "./App.ts";
import type { FleetThread } from "./fleetModel.ts";

/** The Daemon as the feed reaches it. */
export interface DaemonLink {
  /** A stream on the connection open now. */
  readonly subscribe: DaemonClient["subscribe"];
  /** Opens a new connection in place of the one open now, which the Daemon may have dropped. */
  readonly reconnect: Effect.Effect<void, { readonly message: string }>;
}

/** A `DaemonLink` that also hands out the client open now, for the TUI's commands. */
export interface CurrentDaemon extends DaemonLink {
  /** The client on the connection open now: a command sent on the one the Daemon dropped fails. */
  readonly current: () => DaemonClient;
}

/**
 * The Daemon as `first` reaches it, until `connect` opens a connection in its place. Each
 * connection it opens closes when the next one opens, or with the scope, which owns each one, so
 * a connect still running when the scope closes is closed too. It never starts a Daemon: one
 * stopped on purpose stays stopped until the user starts it. Unlike t3code's connection
 * supervisor (`connection/supervisor.ts`), which brackets each attempt and reconnects inside it,
 * the connection outlives the attempt: the TUI's commands go on it until the next one replaces it.
 */
export const daemonLink = Effect.fn("daemonLink")(function* (
  first: DaemonClient,
  connect: Effect.Effect<DaemonClient, { readonly message: string }, Scope.Scope>,
): Effect.fn.Return<CurrentDaemon, never, Scope.Scope> {
  const outer = yield* Effect.scope;
  let current = first;
  let owned: Scope.Closeable | null = null;
  return {
    current: () => current,
    subscribe: (operation, input) => current.subscribe(operation, input),
    reconnect: Effect.gen(function* () {
      const scope = yield* Scope.fork(outer);
      const client = yield* connect.pipe(
        Scope.provide(scope),
        Effect.timeoutOrElse({
          duration: CONNECT_TIMEOUT,
          orElse: () => Effect.fail({ message: "the Daemon did not answer" }),
        }),
        Effect.onError(() => Scope.close(scope, Exit.void)),
      );
      const dropped = owned;
      current = client;
      owned = scope;
      if (dropped !== null) yield* Scope.close(dropped, Exit.void);
    }),
  } satisfies CurrentDaemon;
});

/** How long a try may take to connect before the feed counts down to the next. */
const CONNECT_TIMEOUT = "10 seconds";

/**
 * The seconds the feed waits before each try once the stream ends: 1, then twice as long each
 * time, up to 30. A stream that delivers its snapshot starts the count over.
 */
const RETRY_SECONDS: ReadonlyArray<number> = [1, 2, 4, 8, 16, 30];

/**
 * The feed over `link`, run on the services of the Effect that makes it, so a test's TestClock
 * times its retries.
 */
export const connectionFeed = (link: DaemonLink): Effect.Effect<FleetFeed> =>
  Effect.map(Effect.context<never>(), (context) => ({
    follow: (archived, { onEvent, onLost }) => {
      let failures = 0;
      /** Completed by `retry`, to cut the wait short; null while no wait runs. */
      let early: Deferred.Deferred<void> | null = null;

      /** Follows the fleet until the stream ends, with why it ended. */
      const followOnce = subscribeFleet(link, archived, (event) => {
        if (event.type === "snapshot") failures = 0;
        onEvent(event);
      });

      /** Counts the seconds down to the next try, unless `retry` cuts it short. */
      const wait = Effect.fn("connectionFeed.wait")(function* (reason: string) {
        const seconds = RETRY_SECONDS[Math.min(failures, RETRY_SECONDS.length - 1)]!;
        failures++;
        const cut = yield* Deferred.make<void>();
        early = cut;
        for (let left = seconds; left > 0; left--) {
          onLost({ reason, retryIn: left });
          const cutShort = yield* Deferred.await(cut).pipe(
            Effect.as(true),
            Effect.timeoutOrElse({ duration: "1 second", orElse: () => Effect.succeed(false) }),
          );
          if (cutShort) break;
        }
        early = null;
        onLost({ reason, retryIn: 0 });
      });

      const loop = Effect.gen(function* () {
        let reason = yield* followOnce;
        while (true) {
          yield* wait(reason);
          const connected = yield* Effect.result(link.reconnect);
          reason = connected._tag === "Failure" ? connected.failure.message : yield* followOnce;
        }
      });

      const fiber = Effect.runForkWith(context)(loop);
      return {
        stop: () => {
          Effect.runForkWith(context)(Fiber.interrupt(fiber));
        },
        retry: () => {
          if (early !== null) Deferred.doneUnsafe(early, Effect.void);
        },
      };
    },
  }));

/** Follows the fleet on the connection open now until the stream ends, with why it ended. */
const subscribeFleet = (
  link: DaemonLink,
  archived: boolean,
  onEvent: (event: FleetEvent<FleetThread>) => void,
): Effect.Effect<string> =>
  // Settled Threads too, which the tree folds (#514).
  Stream.suspend(() => link.subscribe(Fleet, { archived, settled: true })).pipe(
    Stream.runForEach((event) => Effect.sync(() => onEvent(event))),
    Effect.matchCauseEffect({
      onSuccess: () => Effect.succeed("the Daemon ended the fleet stream"),
      onFailure: (cause) => {
        // Stopped, not lost: the interrupt goes on.
        if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause as Cause.Cause<never>);
        const failure = Cause.findErrorOption(cause);
        return Effect.succeed(
          failure._tag === "Some" ? failure.value.message : Cause.pretty(cause),
        );
      },
    }),
  );
