/**
 * The `regent` CLI. Built on `effect/cli`, as t3code's `apps/server/src/binCli.ts` is.
 * Every command supports `--json`.
 */
import { CliOutput, Command, Flag } from "effect/cli";
import * as CliError from "effect/cli/CliError";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describeBuild } from "../buildIdentity.ts";
import {
  restartDaemon,
  type RestartOutcome,
  type RestartPlan,
  describeStuck,
} from "../client/restartDaemon.ts";
import { stopDaemon, type StopOutcome } from "../client/stopDaemon.ts";
import { BUILD_VERSION } from "../protocol.ts";
import { CliHost, daemonClient, refuseInHookShell } from "./CliHost.ts";
import { doctorCommand } from "./doctor.ts";
import { errorJson, ExitCode, jsonFlag, jsonRequested, printJson } from "./output.ts";
import { approvalCommands } from "./approvals.ts";
import { inboxCommands } from "./inbox.ts";
import { cancelCommands } from "./cancel.ts";
import { pullRequestCommands } from "./pullRequests.ts";
import { hooksCommand } from "./hooks.ts";
import { initCommand, projectCommand } from "./project.ts";
import { threadCommands } from "./threads.ts";
import { tuiCommand } from "./tui.ts";
import { upgradeCommand } from "./upgrade.ts";
import { waitCommands } from "./wait.ts";

const statusCommand = Command.make("status", { json: jsonFlag }).pipe(
  Command.withDescription(
    "Start the daemon if it is not running, then show its pid, version, and Thread count.",
  ),
  Command.withHandler(({ json }) =>
    Effect.gen(function* () {
      const daemon = yield* daemonClient;
      const status = yield* daemon.status;
      const { type: _type, ...fields } = status;
      yield* json
        ? printJson(fields)
        : Console.log(
            `Regent daemon running: pid ${status.pid}, version ${describeBuild(status.build)}, protocol ${status.protocol}, ${status.threads} Thread${status.threads === 1 ? "" : "s"}`,
          );
    }).pipe(Effect.scoped),
  ),
);

/** One line per Thread whose sent deliveries did not settle before the daemon stopped (#384). */
const unsettledLines = (threads: ReadonlyArray<string>) =>
  threads.map((thread) => `unsettled: ${thread}`);

/** `regent daemon stop`'s report: its lines, or one JSON object with `--json`. */
export const reportStop = Effect.fn("cli/main.reportStop")(function* (
  outcome: StopOutcome,
  json: boolean,
) {
  if (outcome._tag === "NotRunning") {
    return yield* json
      ? printJson({ stopped: false })
      : Console.log("Regent daemon is not running.");
  }
  const { pid, killed } = outcome;
  if (json) {
    return yield* printJson({
      stopped: true,
      pid,
      ...(outcome._tag === "Stopped"
        ? { via: "request", unsettled: outcome.unsettled }
        : { via: "SIGTERM", reason: outcome.reason }),
      ...(killed ? { killed } : {}),
    });
  }
  const exit = killed
    ? "it outlasted the grace period, so it was killed with SIGKILL"
    : "it exited";
  if (outcome._tag === "Signalled") {
    return yield* Console.log(
      `Could not ask the Regent daemon (pid ${pid}) to stop: ${outcome.reason}. Sent it SIGTERM; ${exit}.`,
    );
  }
  return yield* Console.log(
    [
      ...unsettledLines(outcome.unsettled),
      killed
        ? `Regent daemon (pid ${pid}) took the stop request, but ${exit}.`
        : `Regent daemon stopped (pid ${pid}).`,
    ].join("\n"),
  );
});

const stopCommand = Command.make("stop", { json: jsonFlag }).pipe(
  Command.withDescription(
    "Stop the daemon and wait for it to exit. It first sends no new prompts, and gives prompts a harness already holds a few seconds to be read. It lists each Thread whose prompt is still unread as `unsettled`, and the next start settles that prompt on the harness's own record. Threads keep their state, and the next Regent command starts the daemon again. If the daemon does not answer, Regent signals it to stop, and kills it if it has not exited after a few seconds. A hook cannot run it.",
  ),
  Command.withHandler(({ json }) =>
    Effect.gen(function* () {
      yield* refuseInHookShell("stop the daemon");
      const { paths } = yield* CliHost;
      yield* reportStop(yield* stopDaemon(paths, { client: "cli" }), json);
    }),
  ),
);

/** What `regent daemon restart` does to the Threads, before it stops the daemon. */
const announceRestart = (plan: RestartPlan) => {
  /** `heading: a, b.`, or nothing when no Thread is named. */
  const threads = (heading: string, names: ReadonlyArray<string>) =>
    names.length === 0 ? [] : [`${heading}: ${names.join(", ")}.`];
  const { pid, build } = plan.daemon;
  return Console.log(
    [
      `Restarting the Regent daemon${pid === undefined ? "" : ` (pid ${pid})`} from version ${describeBuild(build)} to ${describeBuild(BUILD_VERSION)}.`,
      ...(plan.continued.length > 0
        ? threads("Headless turns cut, which the new daemon continues", plan.continued)
        : plan.turns > 0
          ? [
              `Headless turns cut, which the new daemon continues: ${plan.turns} Thread${plan.turns === 1 ? "" : "s"}.`,
            ]
          : []),
      ...threads("Waiting on an approval, which expires, so not continued", plan.approvals),
      ...threads("Attached TUIs, which stay attached", plan.attached),
      ...(plan.background === 0
        ? []
        : [
            `Harness background work stopped: ${plan.background} Thread${plan.background === 1 ? "" : "s"}.`,
          ]),
    ].join("\n"),
  );
};

/** `regent daemon restart`'s report, after its announcement: its lines, or one JSON object. */
export const reportRestart = Effect.fn("cli/main.reportRestart")(function* (
  outcome: RestartOutcome,
  json: boolean,
) {
  const { to } = outcome;
  if (json) {
    if (outcome._tag === "Started") return yield* printJson({ restarted: false, to });
    const { daemon: from, ...threads } = outcome.plan;
    return yield* printJson({
      restarted: true,
      from,
      to,
      ...threads,
      unsettled: outcome.unsettled,
      stuck: outcome.stuck,
      ...(outcome.stuckCheckFailed === undefined
        ? {}
        : { stuckCheckFailed: outcome.stuckCheckFailed }),
    });
  }
  if (outcome._tag === "Started") {
    return yield* Console.log(
      `Regent daemon was not running; started it: pid ${to.pid}, version ${describeBuild(to.build)}.`,
    );
  }
  return yield* Console.log(
    [
      ...unsettledLines(outcome.unsettled),
      `Regent daemon restarted: pid ${to.pid}, version ${describeBuild(to.build)}.`,
      ...describeStuck(outcome.stuck),
      ...(outcome.stuckCheckFailed === undefined
        ? []
        : [`Could not check the attached TUIs' deliveries: ${outcome.stuckCheckFailed}`]),
    ].join("\n"),
  );
});

const restartCommand = Command.make("restart", {
  downgrade: Flag.Boolean("downgrade").pipe(
    Flag.withDescription(
      "Move a daemon that runs a newer version to this CLI's, as to roll back an upgrade. It still refuses a state database this version cannot run on. Off by default.",
    ),
    Flag.withDefault(false),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Stop the daemon as `stop` does, then start this CLI's version, as after a `git pull` or an upgrade. It first checks that this version can open the state database, and says which Threads the restart affects: headless turns it cuts are continued for free, and Claude and pi TUIs stay attached. It refuses while a Codex or OpenCode TUI is attached or an attach is starting, since the restart would end it. Afterwards it gives each attached TUI's deliveries time to settle, lists as `stuck` each Message still delivering to a Thread whose adapter is gone or whose turn is not running, and exits nonzero if there is one or it cannot check. A hook cannot run it.",
  ),
  Command.withHandler(({ downgrade, json }) =>
    Effect.gen(function* () {
      yield* refuseInHookShell("restart the daemon");
      const { paths, launcher } = yield* CliHost;
      const outcome = yield* restartDaemon(
        paths,
        { client: "cli" },
        json ? () => Effect.void : announceRestart,
        { launcher, downgrade },
      );
      yield* reportRestart(outcome, json);
      // A stuck delivery holds every later Message to its Thread, so the restart did not end well.
      if (
        outcome._tag === "Restarted" &&
        (outcome.stuck.length > 0 || outcome.stuckCheckFailed !== undefined)
      ) {
        return yield* new ExitCode({ code: 1 });
      }
    }).pipe(Effect.scoped),
  ),
);

const daemonCommand = Command.make("daemon").pipe(
  Command.withDescription("Inspect, stop, or restart the Regent daemon."),
  Command.withSubcommands([statusCommand, stopCommand, restartCommand]),
);

const cli = Command.make("regent").pipe(
  Command.withDescription(
    "Orchestrate coding agents as durable Threads. Any other `regent <name>` runs `regent-<name>` from your PATH with the remaining arguments, as git runs `git-<name>`. A built-in command always wins.",
  ),
  Command.withSubcommands([
    initCommand,
    ...threadCommands,
    ...waitCommands,
    ...cancelCommands,
    ...inboxCommands,
    ...approvalCommands,
    projectCommand,
    ...pullRequestCommands,
    hooksCommand,
    tuiCommand,
    doctorCommand,
    daemonCommand,
    upgradeCommand,
  ]),
);

const isExitCode = Schema.is(ExitCode);

/**
 * Prints a command's failure as its message alone; `effect/cli` has already shown its own parse
 * errors. With `--json`, every failure, parse errors included, prints one JSON error object to
 * stdout instead. `ExitCode` has printed its outcome already, and only sets the code.
 */
const reportFailure = Effect.fn("cli/main.reportFailure")(function* (
  error: unknown,
  json: boolean,
) {
  if (isExitCode(error)) return error.code;
  if (json) yield* printJson(errorJson(error, false));
  else if (!CliError.isCliError(error)) {
    yield* Console.error(`regent: ${error instanceof Error ? error.message : String(error)}`);
  }
  return 1;
});

/** With `--json`, a defect prints as a JSON error too; without, it reaches `runMain` as before. */
const reportDefect = Effect.fn("cli/main.reportDefect")(function* (defect: unknown, json: boolean) {
  if (!json) return yield* Effect.die(defect);
  yield* printJson(errorJson(defect, true));
  return 1;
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

/** The built-in commands' names and aliases, which a custom subcommand never shadows. */
export const builtinNames: ReadonlySet<string> = new Set(
  cli.subcommands.flatMap((group) =>
    group.commands.flatMap((command) =>
      command.alias === undefined ? [command.name] : [command.name, command.alias],
    ),
  ),
);

/**
 * Runs a built-in command on `argv` (the arguments after `regent`) against the `CliHost`, and
 * returns its exit code. `--json` in `argv` chooses the JSON presenter. A defect without `--json`
 * dies, for the entry's `runMain` to report.
 */
export const runBuiltin = (argv: ReadonlyArray<string>) => {
  const json = jsonRequested(argv);
  const run = Command.runWith(cli, { version: BUILD_VERSION })(argv).pipe(
    Effect.as(0),
    Effect.catch((error) => reportFailure(error, json)),
    Effect.catchDefect((defect) => reportDefect(defect, json)),
  );
  return json ? Effect.provide(run, jsonPresenter) : run;
};
