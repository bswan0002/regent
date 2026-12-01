/**
 * Stops the Daemon and waits for it to exit: `regent daemon stop`, and the CLI's restart of a
 * stale Daemon (see `ensureDaemon.ts`).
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

/** Waits for `pid` to exit, killing it if it outlasts the Daemon's own grace period. */
const awaitExit = Effect.fn("stopDaemon.awaitExit")(function* (pid: number) {
  const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(STOP_GRACE) + 2_000;
  while (isAlive(pid) && (yield* Clock.currentTimeMillis) < deadline) {
    yield* Effect.sleep("25 millis");
  }
  if (isAlive(pid)) {
    yield* Effect.sync(() => process.kill(pid, "SIGKILL"));
    while (isAlive(pid)) yield* Effect.sleep("25 millis");
  }
});

/**
 * Asks the Daemon to stop over the socket. If that exchange fails with a Daemon listening, as
 * with one on another protocol version or one whose answers this client cannot read, the CLI
 * falls back to SIGTERM on the pid in `daemon.json`.
 */
const requestStop = Effect.fn("stopDaemon.requestStop")(function* (
  paths: StatePaths,
  options: Connection.ConnectOptions,
) {
  const stopped = yield* Effect.result(
    Effect.gen(function* () {
      const connection = yield* Connection.connect(paths.socket, options);
      return (yield* decodeStop(yield* connection.call({ type: "stop" }))).pid;
    }).pipe(Effect.scoped),
  );
  if (stopped._tag === "Success") return stopped.success;
  const failure = stopped.failure;
  if (failure._tag === "DaemonUnreachable") return undefined;
  if (failure._tag === "SocketPathTooLong") return yield* failure;
  const record = RuntimeRecord.read(paths.runtime);
  if (record === undefined || !isRegentDaemon(record.pid)) return yield* failure;
  yield* Effect.sync(() => process.kill(record.pid, "SIGTERM"));
  return record.pid;
});

/** Stops the Daemon and returns its pid once it has exited, or undefined if none was running. */
export const stopDaemon = Effect.fn("stopDaemon")(function* (
  paths: StatePaths,
  options: Connection.ConnectOptions,
) {
  const pid = yield* requestStop(paths, options);
  if (pid !== undefined) yield* awaitExit(pid);
  return pid;
});
