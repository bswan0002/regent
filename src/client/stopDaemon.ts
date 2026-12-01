/**
 * Stops the Daemon and waits for it to exit: `regent daemon stop`, and the CLI's restart of a
 * stale Daemon (see `ensureDaemon.ts`).
 *
 * The CLI asks the Daemon over its socket first. When it cannot (no socket, a refused handshake
 * as from another protocol version, an answer it cannot read, or no answer in time), it falls
 * back to SIGTERM on the pid in `daemon.json`, then waits for that pid to exit. Every path ends
 * in a `StopOutcome` or a `DaemonStopFailed` that says why, so `regent daemon stop` never exits
 * without a report (#87).
 * Deviation from t3code, whose CLI stops its server through launchd or systemd
 * (`apps/server/src/cli/service.ts`) and so has no signal fallback: regent's CLI starts the
 * Daemon itself (see `ensureDaemon.ts`). The time limit on the exchange and the split between
 * "never connected" and "no answer" follow t3code `apps/server/src/cli/runningServer.ts`.
 */
// @effect-diagnostics-next-line nodeBuiltinImport:off -- isRegentDaemon is a synchronous check that runs `ps` once, before any signal is sent.
import * as NodeChildProcess from "node:child_process";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { STOP_GRACE } from "../daemon/stopGrace.ts";
import * as RuntimeRecord from "../daemon/RuntimeRecord.ts";
import type { StatePaths } from "../paths.ts";
import { StopResult } from "../protocol.ts";
import * as Connection from "./Connection.ts";

const decodeStop = Schema.decodeUnknownEffect(StopResult);

/** How long the Daemon has to take the connection and answer the stop request. */
const ANSWER_TIMEOUT = Duration.seconds(5);

/** What `stopDaemon` did. */
export type StopOutcome =
  | { readonly _tag: "NotRunning" }
  | {
      readonly _tag: "Stopped";
      readonly pid: number;
      /** `request`: the Daemon took the stop request. `SIGTERM`: the CLI signalled its pid. */
      readonly via: "request" | "SIGTERM";
      /** With `SIGTERM`: why the CLI could not ask the Daemon to stop. */
      readonly reason?: string;
      /** The Daemon outlasted its grace period, so the CLI killed it with SIGKILL. */
      readonly killed: boolean;
    };

/** The CLI could not ask the Daemon to stop, and found no Daemon pid to signal instead. */
class DaemonStopFailed extends Schema.TaggedError<DaemonStopFailed>()("DaemonStopFailed", {
  reason: Schema.String,
}) {
  override get message(): string {
    return `Could not stop the regent Daemon: ${this.reason}.`;
  }
}

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the pid exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** Whether `pid` is a regent Daemon, so a stale `daemon.json` never gets another process signalled. */
const isRegentDaemon = (pid: number) => {
  try {
    return NodeChildProcess.execFileSync("ps", ["-o", "command=", "-p", String(pid)], {
      encoding: "utf8",
    }).includes("daemon/main.ts");
  } catch {
    return false;
  }
};

/**
 * Waits for `pid` to exit, killing it if it outlasts the Daemon's own grace period. Returns
 * whether it had to kill it.
 */
const awaitExit = Effect.fn("stopDaemon.awaitExit")(function* (pid: number) {
  const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(STOP_GRACE) + 2_000;
  while (isAlive(pid) && (yield* Clock.currentTimeMillis) < deadline) {
    yield* Effect.sleep("25 millis");
  }
  if (!isAlive(pid)) return false;
  yield* Effect.sync(() => process.kill(pid, "SIGKILL"));
  while (isAlive(pid)) yield* Effect.sleep("25 millis");
  return true;
});

/** Asks the Daemon over its socket to stop, and returns the pid it reports. */
const requestStop = Effect.fn("stopDaemon.requestStop")(
  function* (paths: StatePaths, options: Connection.ConnectOptions) {
    const connection = yield* Connection.connect(paths.socket, options);
    return (yield* decodeStop(yield* connection.call({ type: "stop" }))).pid;
  },
  Effect.scoped,
  Effect.timeout(ANSWER_TIMEOUT),
);

type RequestFailure = Effect.Error<ReturnType<typeof requestStop>>;

/** Why the stop request failed, as the end of "could not ask the Daemon to stop: ...". */
const describeFailure = (failure: Exclude<RequestFailure, { _tag: "SocketPathTooLong" }>) => {
  switch (failure._tag) {
    case "TimeoutError":
      return `it did not answer within ${Duration.format(ANSWER_TIMEOUT)}`;
    case "DaemonUnreachable":
      return `nothing answers on ${failure.socketPath} (${failure.detail})`;
    case "HandshakeRejected":
      return `it refused the connection: ${failure.message}`;
    case "CallFailed":
      return `it refused the stop request: ${failure.message}`;
    case "ConnectionLost":
      return "it closed the connection before it answered";
    case "SchemaError":
      return "its answer could not be read, as from another version";
  }
};

/** Stops the Daemon and waits for it to exit. */
export const stopDaemon = Effect.fn("stopDaemon")(function* (
  paths: StatePaths,
  options: Connection.ConnectOptions,
) {
  const requested = yield* Effect.result(requestStop(paths, options));
  if (requested._tag === "Success") {
    const pid = requested.success;
    const killed = yield* awaitExit(pid);
    return { _tag: "Stopped", pid, via: "request", killed } satisfies StopOutcome as StopOutcome;
  }
  const failure = requested.failure;
  if (failure._tag === "SocketPathTooLong") return yield* failure;
  const reason = describeFailure(failure);
  const record = RuntimeRecord.read(paths.runtime);
  const pid =
    record !== undefined && isAlive(record.pid) && isRegentDaemon(record.pid)
      ? record.pid
      : undefined;
  if (pid === undefined) {
    // No socket and no live Daemon on record: nothing runs.
    if (failure._tag === "DaemonUnreachable") {
      return { _tag: "NotRunning" } satisfies StopOutcome as StopOutcome;
    }
    return yield* new DaemonStopFailed({
      reason: `could not ask it to stop (${reason}), and ${paths.runtime} names no running regent Daemon to signal`,
    });
  }
  yield* Effect.try({
    try: () => process.kill(pid, "SIGTERM"),
    catch: (error) =>
      new DaemonStopFailed({
        reason: `could not ask it to stop (${reason}), and SIGTERM to pid ${pid} failed: ${(error as Error).message}`,
      }),
  });
  const killed = yield* awaitExit(pid);
  return {
    _tag: "Stopped",
    pid,
    via: "SIGTERM",
    reason,
    killed,
  } satisfies StopOutcome as StopOutcome;
});
