/**
 * Stops the daemon and waits for it to exit: `regent daemon stop`, and the CLI's restart of a
 * stale daemon (see `ensureDaemon.ts`).
 *
 * The CLI asks the daemon over its socket first. When it cannot (no socket, a refused handshake
 * as from another protocol version, an answer it cannot read, or no answer in time), it falls
 * back to SIGTERM on the pid in `daemon.json`, then waits for that pid to exit. Every path ends
 * in a `StopOutcome` or a `DaemonStopFailed` that says why, so `regent daemon stop` never exits
 * without a report (#87).
 * Deviation from t3code, whose CLI stops its server through launchd or systemd
 * (`apps/server/src/cli/service.ts`) and so has no signal fallback: regent's CLI starts the
 * daemon itself (see `ensureDaemon.ts`). The time limit on the exchange and the split between
 * "never connected" and "no answer" follow t3code `apps/server/src/cli/runningServer.ts`.
 */
// @effect-diagnostics-next-line nodeBuiltinImport:off -- isRegentDaemon is a synchronous check that runs `ps` once, before any signal is sent.
import * as NodeChildProcess from "node:child_process";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { KILL_AFTER, STOP_ANSWER_TIMEOUT } from "../daemon/stopGrace.ts";
import * as RuntimeRecord from "../daemon/RuntimeRecord.ts";
import type { SocketPathTooLong, StatePaths } from "../paths.ts";
import { isDaemonCommand } from "../regentFiles.ts";
import type * as Connection from "./Connection.ts";
import * as DaemonClient from "./DaemonClient.ts";

/** What `stopDaemon` did. `killed`: the daemon outlasted its grace period, so it got SIGKILL. */
export type StopOutcome =
  | { readonly _tag: "NotRunning" }
  /**
   * The daemon took the stop request. `unsettled`: Threads, as `project:name`, whose sent
   * deliveries did not settle before it stopped (#384).
   */
  | {
      readonly _tag: "Stopped";
      readonly pid: number;
      readonly killed: boolean;
      readonly unsettled: ReadonlyArray<string>;
    }
  /** The CLI could not ask the daemon to stop, for `reason`, so it sent SIGTERM to its pid. */
  | {
      readonly _tag: "Signalled";
      readonly pid: number;
      readonly reason: string;
      readonly killed: boolean;
    };

/** The CLI could not stop the daemon, or could not confirm that it stopped. */
class DaemonStopFailed extends Schema.TaggedError<DaemonStopFailed>()("DaemonStopFailed", {
  reason: Schema.String,
}) {
  override get message(): string {
    return `Could not stop the Regent daemon: ${this.reason}.`;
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

/** Whether `pid` is a regent daemon, so a stale `daemon.json` never gets another process signalled. */
const isRegentDaemon = (pid: number) => {
  try {
    return isDaemonCommand(
      NodeChildProcess.execFileSync("ps", ["-o", "command=", "-p", String(pid)], {
        encoding: "utf8",
      }),
    );
  } catch {
    return false;
  }
};

/** How long a pid may stay visible after SIGKILL before the CLI gives up on it. */
const KILL_TIMEOUT = Duration.seconds(2);

/**
 * Sends `signal` to `pid`. Returns false when the pid has already exited (ESRCH), which can
 * happen between any check and the signal.
 */
const sendSignal = Effect.fn("stopDaemon.sendSignal")(function* (
  pid: number,
  signal: NodeJS.Signals,
) {
  const sent = signalPid(pid, signal);
  if (sent instanceof Error) {
    return yield* new DaemonStopFailed({
      reason: `${signal} to pid ${pid} failed: ${sent.message}`,
    });
  }
  return sent;
});

/** `process.kill`, with ESRCH as false and any other failure returned rather than thrown. */
const signalPid = (pid: number, signal: NodeJS.Signals): boolean | Error => {
  try {
    process.kill(pid, signal);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? false : (error as Error);
  }
};

/** Polls until `pid` exits or `within` passes. Returns whether it exited. */
const exitedWithin = Effect.fn("stopDaemon.exitedWithin")(function* (
  pid: number,
  within: Duration.Duration,
) {
  const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(within);
  while (isAlive(pid) && (yield* Clock.currentTimeMillis) < deadline) {
    yield* Effect.sleep("25 millis");
  }
  return !isAlive(pid);
});

/**
 * Waits for `pid` to exit, killing it if it outlasts the daemon's own grace period. Returns
 * whether it had to kill it, and fails if the pid outlasts SIGKILL too.
 */
const awaitExit = Effect.fn("stopDaemon.awaitExit")(function* (pid: number) {
  if (yield* exitedWithin(pid, KILL_AFTER)) return false;
  if (!(yield* sendSignal(pid, "SIGKILL"))) return false;
  if (yield* exitedWithin(pid, KILL_TIMEOUT)) return true;
  return yield* new DaemonStopFailed({
    reason: `pid ${pid} was still running ${Duration.format(KILL_TIMEOUT)} after SIGKILL`,
  });
});

/** Asks the daemon over its socket to stop, and returns its answer, once its deliveries settle. */
const requestStop = Effect.fn("stopDaemon.requestStop")(
  function* (paths: StatePaths, options: Connection.ConnectOptions) {
    const client = yield* DaemonClient.connect(paths.socket, options);
    return yield* client.stop;
  },
  Effect.scoped,
  Effect.timeout(STOP_ANSWER_TIMEOUT),
);

type RequestFailure = Effect.Error<ReturnType<typeof requestStop>>;

/** Why the stop request failed, as the end of "could not ask the daemon to stop: ...". */
const describeFailure = (failure: Exclude<RequestFailure, { _tag: "SocketPathTooLong" }>) => {
  switch (failure._tag) {
    case "TimeoutError":
      return `it did not answer within ${Duration.format(STOP_ANSWER_TIMEOUT)}`;
    case "DaemonUnreachable":
      return `nothing answers on ${failure.socketPath} (${failure.detail})`;
    case "HandshakeRejected":
      return `it refused the connection: ${failure.message}`;
    case "CallFailed":
      return `it refused the stop request: ${failure.message}`;
    case "ConnectionLost":
      return "it closed the connection before it answered";
    case "UnreadableResult":
      return "its answer could not be read, as from another version";
  }
};

/** Stops the daemon and waits for it to exit. */
export const stopDaemon = Effect.fn("stopDaemon")(function* (
  paths: StatePaths,
  options: Connection.ConnectOptions,
): Effect.fn.Return<StopOutcome, SocketPathTooLong | DaemonStopFailed> {
  const requested = yield* Effect.result(requestStop(paths, options));
  if (requested._tag === "Success") {
    const { pid, unsettled = [] } = requested.success;
    return { _tag: "Stopped", pid, killed: yield* awaitExit(pid), unsettled };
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
    // No socket and no live daemon on record: nothing runs.
    if (failure._tag === "DaemonUnreachable") return { _tag: "NotRunning" };
    return yield* new DaemonStopFailed({
      reason: `could not ask it to stop (${reason}), and ${paths.runtime} names no running Regent daemon to signal`,
    });
  }
  const signalled = yield* sendSignal(pid, "SIGTERM").pipe(
    Effect.mapError(
      (error) =>
        new DaemonStopFailed({
          reason: `could not ask it to stop (${reason}), and ${error.reason}`,
        }),
    ),
  );
  const killed = signalled ? yield* awaitExit(pid) : false;
  return { _tag: "Signalled", pid, reason, killed };
});
