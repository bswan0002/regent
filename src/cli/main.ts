/**
 * The `regent` CLI. Built on `effect/cli`, as t3code's `apps/server/src/binCli.ts` is.
 * Every command supports `--json`.
 */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Command, Flag } from "effect/cli";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Connection from "../client/Connection.ts";
import { connectOrStart } from "../client/ensureDaemon.ts";
import { STOP_GRACE } from "../daemon/stopGrace.ts";
import { defaultStateDir, statePaths } from "../paths.ts";
import { BUILD_VERSION, type StatusResult } from "../protocol.ts";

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

const statusCommand = Command.make("status", { json: jsonFlag }).pipe(
  Command.withDescription("Start the Daemon if it is not running, then show its pid, version, and Thread count."),
  Command.withHandler(({ json }) =>
    Effect.gen(function* () {
      const connection = yield* connectOrStart(statePaths(defaultStateDir()), { client: "cli" });
      const status = (yield* connection.request({ type: "status" })) as StatusResult;
      const { type: _type, ...fields } = status;
      yield* json
        ? printJson(fields)
        : Console.log(
            `regent Daemon running: pid ${status.pid}, version ${status.build}, protocol ${status.protocol}, ${status.threads} Thread${status.threads === 1 ? "" : "s"}`,
          );
    }).pipe(Effect.scoped),
  ),
);

const stopCommand = Command.make("stop", { json: jsonFlag }).pipe(
  Command.withDescription("Stop the Daemon, waiting for it to exit. Kills it if it outlasts the grace period."),
  Command.withHandler(({ json }) =>
    Effect.gen(function* () {
      const paths = statePaths(defaultStateDir());
      const connected = yield* Effect.result(Connection.connect(paths.socket, { client: "cli" }));
      if (connected._tag === "Failure") {
        if (connected.failure._tag !== "DaemonUnreachable") return yield* Effect.fail(connected.failure);
        return yield* json ? printJson({ stopped: false }) : Console.log("regent Daemon is not running.");
      }
      const { pid } = (yield* connected.success.request({ type: "stop" })) as { readonly pid: number };
      // The Daemon exits by itself within its grace period; allow a little more before killing it.
      const deadline = Date.now() + Duration.toMillis(STOP_GRACE) + 2_000;
      while (isAlive(pid) && Date.now() < deadline) yield* Effect.sleep("25 millis");
      if (isAlive(pid)) {
        yield* Effect.sync(() => process.kill(pid, "SIGKILL"));
        while (isAlive(pid)) yield* Effect.sleep("25 millis");
      }
      yield* json ? printJson({ stopped: true, pid }) : Console.log(`regent Daemon stopped (pid ${pid}).`);
    }).pipe(Effect.scoped),
  ),
);

const daemonCommand = Command.make("daemon").pipe(
  Command.withDescription("Inspect or stop the regent Daemon."),
  Command.withSubcommands([statusCommand, stopCommand]),
);

export const cli = Command.make("regent").pipe(
  Command.withDescription("Orchestrate coding agents as durable Threads."),
  Command.withSubcommands([daemonCommand]),
);

export const runCli = () =>
  Command.run(cli, { version: BUILD_VERSION }).pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
