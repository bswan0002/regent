/**
 * The `regent` CLI. Built on `effect/cli`, as t3code's `apps/server/src/binCli.ts` is.
 * Every command supports `--json`.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Command, Flag } from "effect/cli";
import * as CliError from "effect/cli/CliError";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Connection from "../client/Connection.ts";
import { connectOrStart } from "../client/ensureDaemon.ts";
import { STOP_GRACE } from "../daemon/stopGrace.ts";
import * as RuntimeRecord from "../daemon/RuntimeRecord.ts";
import { defaultStateDir, type StatePaths, statePaths } from "../paths.ts";
import { BUILD_VERSION, StatusResult, StopResult } from "../protocol.ts";

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Print JSON instead of human-readable output."),
  Flag.withDefault(false),
);

const printJson = (value: unknown) => Console.log(JSON.stringify(value));

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the pid exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

const decodeStatus = Schema.decodeUnknownEffect(StatusResult);
const decodeStop = Schema.decodeUnknownEffect(StopResult);

const statusCommand = Command.make("status", { json: jsonFlag }).pipe(
  Command.withDescription(
    "Start the Daemon if it is not running, then show its pid, version, and Thread count.",
  ),
  Command.withHandler(({ json }) =>
    Effect.gen(function* () {
      const connection = yield* connectOrStart(statePaths(defaultStateDir()), { client: "cli" });
      const status = yield* decodeStatus(yield* connection.call({ type: "status" }));
      const { type: _type, ...fields } = status;
      yield* json
        ? printJson(fields)
        : Console.log(
            `regent Daemon running: pid ${status.pid}, version ${status.build}, protocol ${status.protocol}, ${status.threads} Thread${status.threads === 1 ? "" : "s"}`,
          );
    }).pipe(Effect.scoped),
  ),
);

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
const awaitExit = (pid: number) =>
  Effect.gen(function* () {
    const deadline = Date.now() + Duration.toMillis(STOP_GRACE) + 2_000;
    while (isAlive(pid) && Date.now() < deadline) yield* Effect.sleep("25 millis");
    if (isAlive(pid)) {
      yield* Effect.sync(() => process.kill(pid, "SIGKILL"));
      while (isAlive(pid)) yield* Effect.sleep("25 millis");
    }
  });

/**
 * Asks the Daemon to stop over the socket. A Daemon on another protocol version refuses the
 * handshake, so the CLI falls back to SIGTERM on the pid in `daemon.json`.
 */
const requestStop = (paths: StatePaths) =>
  Effect.gen(function* () {
    const connected = yield* Effect.result(Connection.connect(paths.socket, { client: "cli" }));
    if (connected._tag === "Success") {
      const { pid } = yield* decodeStop(yield* connected.success.call({ type: "stop" }));
      return pid;
    }
    const failure = connected.failure;
    if (failure._tag === "DaemonUnreachable") return undefined;
    if (failure._tag !== "HandshakeRejected" || failure.error.code !== "protocol_mismatch") {
      return yield* Effect.fail(failure);
    }
    const record = RuntimeRecord.read(paths.runtime);
    if (record === undefined || !isRegentDaemon(record.pid)) return yield* Effect.fail(failure);
    yield* Effect.sync(() => process.kill(record.pid, "SIGTERM"));
    return record.pid;
  }).pipe(Effect.scoped);

const stopCommand = Command.make("stop", { json: jsonFlag }).pipe(
  Command.withDescription(
    "Stop the Daemon, waiting for it to exit. Kills it if it outlasts the grace period.",
  ),
  Command.withHandler(({ json }) =>
    Effect.gen(function* () {
      const pid = yield* requestStop(statePaths(defaultStateDir()));
      if (pid === undefined) {
        return yield* json
          ? printJson({ stopped: false })
          : Console.log("regent Daemon is not running.");
      }
      yield* awaitExit(pid);
      yield* json
        ? printJson({ stopped: true, pid })
        : Console.log(`regent Daemon stopped (pid ${pid}).`);
    }),
  ),
);

const daemonCommand = Command.make("daemon").pipe(
  Command.withDescription("Inspect or stop the regent Daemon."),
  Command.withSubcommands([statusCommand, stopCommand]),
);

const cli = Command.make("regent").pipe(
  Command.withDescription("Orchestrate coding agents as durable Threads."),
  Command.withSubcommands([daemonCommand]),
);

/** Prints a command's failure as its message alone; `effect/cli` has already shown its own parse errors. */
const reportFailure = (error: unknown) =>
  Effect.sync(() => {
    if (!CliError.isCliError(error)) {
      process.stderr.write(`regent: ${error instanceof Error ? error.message : String(error)}\n`);
    }
    process.exitCode = 1;
  });

export const runCli = () =>
  Command.run(cli, { version: BUILD_VERSION }).pipe(
    Effect.catch(reportFailure),
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
