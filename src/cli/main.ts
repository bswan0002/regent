/**
 * The `regent` CLI. Built on `effect/cli`, as t3code's `apps/server/src/binCli.ts` is.
 * Every command supports `--json`.
 */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CliOutput, Command } from "effect/cli";
import * as CliError from "effect/cli/CliError";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describeBuild } from "../buildIdentity.ts";
import { connectOrStart } from "../client/ensureDaemon.ts";
import { restartDaemon, type RestartPlan } from "../client/restartDaemon.ts";
import { stopDaemon, type StopOutcome } from "../client/stopDaemon.ts";
import { defaultStateDir, statePaths } from "../paths.ts";
import { BUILD_VERSION } from "../protocol.ts";
import { doctorCommand } from "./doctor.ts";
import { errorJson, jsonFlag, jsonRequested, printJson } from "./output.ts";
import { benOnly, cliConnectOptions, refuseUnless } from "./shellIdentity.ts";
import { approvalCommands } from "./approvals.ts";
import { attentionCommands } from "./attention.ts";
import { findCustomSubcommand, runCustomSubcommand } from "./customSubcommand.ts";
import { hooksCommand } from "./hooks.ts";
import { threadCommands } from "./threads.ts";
import { tuiCommand } from "./tui.ts";

const statusCommand = Command.make("status", { json: jsonFlag }).pipe(
  Command.withDescription(
    "Start the Daemon if it is not running, then show its pid, version, and Thread count.",
  ),
  Command.withHandler(({ json }) =>
    Effect.gen(function* () {
      const daemon = yield* connectOrStart(
        statePaths(defaultStateDir()),
        cliConnectOptions(process.env),
      );
      const status = yield* daemon.status;
      const { type: _type, ...fields } = status;
      yield* json
        ? printJson(fields)
        : Console.log(
            `regent Daemon running: pid ${status.pid}, version ${describeBuild(status.build)}, protocol ${status.protocol}, ${status.threads} Thread${status.threads === 1 ? "" : "s"}`,
          );
    }).pipe(Effect.scoped),
  ),
);

/** `regent daemon stop`'s report: one line, or one JSON object with `--json`. */
const reportStop = Effect.fn("cli/main.reportStop")(function* (
  outcome: StopOutcome,
  json: boolean,
) {
  if (outcome._tag === "NotRunning") {
    return yield* json
      ? printJson({ stopped: false })
      : Console.log("regent Daemon is not running.");
  }
  const { pid, killed } = outcome;
  if (json) {
    return yield* printJson({
      stopped: true,
      pid,
      ...(outcome._tag === "Stopped"
        ? { via: "request" }
        : { via: "SIGTERM", reason: outcome.reason }),
      ...(killed ? { killed } : {}),
    });
  }
  const exit = killed
    ? "it outlasted the grace period, so it was killed with SIGKILL"
    : "it exited";
  if (outcome._tag === "Signalled") {
    return yield* Console.log(
      `Could not ask the regent Daemon (pid ${pid}) to stop: ${outcome.reason}. Sent it SIGTERM; ${exit}.`,
    );
  }
  return yield* Console.log(
    killed
      ? `regent Daemon (pid ${pid}) took the stop request, but ${exit}.`
      : `regent Daemon stopped (pid ${pid}).`,
  );
});

const stopCommand = Command.make("stop", { json: jsonFlag }).pipe(
  Command.withDescription(
    "Stop the Daemon and wait for it to exit. Threads keep their state, and the next regent command starts the Daemon again. If the Daemon does not answer, regent signals it to stop, and kills it if it has not exited after a few seconds. Refused in an agent's or a Hook's shell.",
  ),
  Command.withHandler(({ json }) =>
    // Ben only (#188), as `restart` is: an agent's or a Hook's shell may not stop the Daemon.
    refuseUnless(benOnly(process.env, "stop the Daemon")).pipe(
      Effect.andThen(stopDaemon(statePaths(defaultStateDir()), { client: "cli" })),
      Effect.flatMap((outcome) => reportStop(outcome, json)),
    ),
  ),
);

/** What `regent daemon restart` does to the Threads, before it stops the Daemon. */
const announceRestart = (plan: RestartPlan) => {
  /** `heading: a, b.`, or nothing when no Thread is named. */
  const threads = (heading: string, names: ReadonlyArray<string>) =>
    names.length === 0 ? [] : [`${heading}: ${names.join(", ")}.`];
  const { pid, build } = plan.daemon;
  return Console.log(
    [
      `Restarting the regent Daemon${pid === undefined ? "" : ` (pid ${pid})`} from version ${describeBuild(build)} to ${describeBuild(BUILD_VERSION)}.`,
      ...(plan.continued.length > 0
        ? threads("Headless turns cut, which the new Daemon continues", plan.continued)
        : plan.turns > 0
          ? [
              `Headless turns cut, which the new Daemon continues: ${plan.turns} Thread${plan.turns === 1 ? "" : "s"}.`,
            ]
          : []),
      ...threads("Waiting on an Approval, which expires, so not continued", plan.approvals),
      ...threads("Attached TUIs, which stay Attached", plan.attached),
      ...(plan.background === 0
        ? []
        : [
            `Harness background work stopped: ${plan.background} Thread${plan.background === 1 ? "" : "s"}.`,
          ]),
    ].join("\n"),
  );
};

const restartCommand = Command.make("restart", { json: jsonFlag }).pipe(
  Command.withDescription(
    "Stop the Daemon as `stop` does, then start this CLI's version, as after a `git pull`. It first checks that this version can open the state database, and says which Threads the restart affects: Headless turns it cuts are continued for free, and Claude and pi TUIs stay Attached. It refuses while a Codex TUI is Attached or an Attach is starting, since the restart would end it. Refused in an agent's or a Hook's shell.",
  ),
  Command.withHandler(({ json }) =>
    Effect.gen(function* () {
      yield* refuseUnless(benOnly(process.env, "restart the Daemon"));
      const outcome = yield* restartDaemon(
        statePaths(defaultStateDir()),
        { client: "cli" },
        json ? () => Effect.void : announceRestart,
      );
      const { to } = outcome;
      if (json) {
        if (outcome._tag === "Started") return yield* printJson({ restarted: false, to });
        const { daemon: from, ...threads } = outcome.plan;
        return yield* printJson({ restarted: true, from, to, ...threads });
      }
      return yield* Console.log(
        outcome._tag === "Started"
          ? `regent Daemon was not running; started it: pid ${to.pid}, version ${describeBuild(to.build)}.`
          : `regent Daemon restarted: pid ${to.pid}, version ${describeBuild(to.build)}.`,
      );
    }).pipe(Effect.scoped),
  ),
);

const daemonCommand = Command.make("daemon").pipe(
  Command.withDescription("Inspect, stop, or restart the regent Daemon."),
  Command.withSubcommands([statusCommand, stopCommand, restartCommand]),
);

const cli = Command.make("regent").pipe(
  Command.withDescription(
    "Orchestrate coding agents as durable Threads. Any other `regent <name>` runs `regent-<name>` from your PATH with the remaining arguments, as git runs `git-<name>`. A built-in command always wins.",
  ),
  Command.withSubcommands([
    ...threadCommands,
    ...attentionCommands,
    ...approvalCommands,
    hooksCommand,
    tuiCommand,
    doctorCommand,
    daemonCommand,
  ]),
);

const json = jsonRequested(process.argv.slice(2));

/**
 * Prints a command's failure as its message alone; `effect/cli` has already shown its own parse
 * errors. With `--json`, every failure, parse errors included, prints one JSON error object to
 * stdout instead.
 */
const reportFailure = Effect.fn("cli/main.reportFailure")(function* (error: unknown) {
  if (json) yield* printJson(errorJson(error, false));
  else if (!CliError.isCliError(error)) {
    yield* Console.error(`regent: ${error instanceof Error ? error.message : String(error)}`);
  }
  yield* Effect.sync(() => {
    process.exitCode = 1;
  });
});

/** With `--json`, a defect prints as a JSON error too; without, it reaches `runMain` as before. */
const reportDefect = Effect.fn("cli/main.reportDefect")(function* (defect: unknown) {
  if (!json) return yield* Effect.die(defect);
  yield* printJson(errorJson(defect, true));
  yield* Effect.sync(() => {
    process.exitCode = 1;
  });
});

/** With `--json`, an invalid invocation's help and errors go to stderr, so stdout holds only JSON. */
const jsonPresenter = CliOutput.layerPresenter({
  present: Effect.fn("cli/main.presentJsonMode")(function* (event) {
    if (event._tag !== "InvalidInvocation") return yield* CliOutput.defaultPresenter.present(event);
    const formatter = yield* CliOutput.Formatter;
    yield* Console.error(formatter.formatHelpDoc(event.helpDoc));
    yield* Console.error(formatter.formatErrors(event.errors));
  }),
});

const builtinNames = new Set(
  cli.subcommands.flatMap((group) =>
    group.commands.flatMap((command) =>
      command.alias === undefined ? [command.name] : [command.name, command.alias],
    ),
  ),
);

const runBuiltin = () =>
  Command.run(cli, { version: BUILD_VERSION }).pipe(
    Effect.catch(reportFailure),
    Effect.catchDefect(reportDefect),
    Effect.provide(json ? Layer.merge(NodeServices.layer, jsonPresenter) : NodeServices.layer),
    NodeRuntime.runMain,
  );

export const runCli = () => {
  const custom = findCustomSubcommand(process.argv.slice(2), builtinNames, process.env);
  if (custom === undefined) runBuiltin();
  else runCustomSubcommand(custom);
};
