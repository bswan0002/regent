/**
 * Following a daemon stream from the CLI, through a daemon restart: `regent wait` (#387) and
 * `regent list --watch` (#491). The first connection may start a daemon, as any command's does. A
 * lost one only reconnects, without starting a daemon, and subscribes again for a fresh snapshot:
 * a daemon stopped meanwhile stays stopped, as `regent daemon stop` meant.
 */
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type { ConnectionLost } from "../client/Connection.ts";
import * as DaemonClient from "../client/DaemonClient.ts";
import { CliHost, daemonClient } from "./CliHost.ts";
import { cliConnectOptions } from "./shellIdentity.ts";

/** What a read-only follow needs if it outlives its host. The shell retains
 * only the last complete output frame, never a fleet or a Request body. */
export const FollowState = Schema.Union([
  Schema.Struct({
    command: Schema.Literal("list"),
    project: Schema.NullOr(Schema.String),
    problems: Schema.Array(Schema.String),
    where: Schema.Union([
      Schema.Struct({ kind: Schema.Literal("every-project") }),
      Schema.Struct({ kind: Schema.Literal("project"), project: Schema.String }),
      Schema.Struct({ kind: Schema.Literal("descendants"), of: Schema.String }),
    ]),
    last: Schema.String,
  }),
  Schema.Struct({
    command: Schema.Literal("wait"),
    deadline: Schema.NullOr(Schema.Number),
    open: Schema.Array(Schema.String),
    printed: Schema.Array(Schema.String),
    snapshots: Schema.Number,
  }),
]);
export type FollowState = typeof FollowState.Type;

/** Backpressure reaches the subscription. Output and its resume position
 * travel in one frame, so a partial last write won't duplicate a line. */
export const streamLine = (line: string | undefined, state?: FollowState) =>
  CliHost.use(({ writeLine }) =>
    writeLine ? writeLine(line, state) : line === undefined ? Effect.void : Console.log(line),
  );

/** How long a lost daemon may take to listen again, as long as a start may take (migrations). */
const RECONNECT_WITHIN = Duration.seconds(30);
const RECONNECT_EVERY = Duration.millis(100);

/** The stream ended before it should have, or dropped events: subscribe again. */
export class Resubscribe extends Schema.TaggedError<Resubscribe>()("Resubscribe", {}) {}

class DaemonGone extends Schema.TaggedError<DaemonGone>()("DaemonGone", {
  detail: Schema.String,
}) {
  override get message(): string {
    return `The connection to the Regent daemon closed, and it did not listen again within ${Duration.format(RECONNECT_WITHIN)}: ${this.detail}`;
  }
}

const isLost = (error: unknown): error is ConnectionLost | Resubscribe =>
  typeof error === "object" &&
  error !== null &&
  "_tag" in error &&
  (error._tag === "ConnectionLost" || error._tag === "Resubscribe");

/**
 * Runs `follow` on a connection until it succeeds. When it fails with `ConnectionLost` or
 * `Resubscribe`, it runs again on a new connection, spaced so a daemon that keeps ending the
 * stream early is not asked again at once.
 */
export const followDaemon = Effect.fn("followDaemon")(function* <E, R>(
  follow: (
    daemon: DaemonClient.DaemonClient,
  ) => Effect.Effect<void, E | ConnectionLost | Resubscribe, R>,
) {
  const { env, paths, resume, writeLine } = yield* CliHost;
  const reconnect = DaemonClient.connect(paths.socket, {
    ...cliConnectOptions(env),
    singleStream: writeLine !== undefined,
  }).pipe(
    Effect.retry({
      while: (error) => error._tag === "DaemonUnreachable",
      schedule: Schedule.spaced(RECONNECT_EVERY).pipe(
        Schedule.upTo({ duration: RECONNECT_WITHIN }),
      ),
    }),
    Effect.catchTags({
      DaemonUnreachable: (error) => Effect.fail(new DaemonGone({ detail: error.message })),
      ConnectionLost: (error) => Effect.fail(new DaemonGone({ detail: error.message })),
    }),
  );
  const resumed = Effect.scoped(Effect.flatMap(reconnect, follow)).pipe(
    Effect.retry({ while: isLost, schedule: Schedule.spaced(RECONNECT_EVERY) }),
  );
  if (resume) return yield* resumed;
  return yield* Effect.scoped(Effect.flatMap(daemonClient, follow)).pipe(
    Effect.catchIf(isLost, () => resumed),
  );
});
