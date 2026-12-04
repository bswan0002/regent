/** `regent upgrade` (#555): builds a commit into the managed install and restarts the daemon onto it. */
import * as NodeOS from "node:os";
import { Argument, Command, Flag } from "effect/cli";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import { describeBuild } from "../buildIdentity.ts";
import { describeStuck, type StuckDelivery } from "../client/restartDaemon.ts";
import { defaultInstallDir, installPaths } from "../install/installHome.ts";
import {
  DEFAULT_KEEP,
  DEFAULT_REPO,
  type RestartReport,
  upgrade,
  type UpgradeResult,
} from "../install/upgrade.ts";
import { CliHost } from "./CliHost.ts";
import { ExitCode, jsonFlag, printJson } from "./output.ts";

interface RestartJson {
  readonly restarted?: boolean;
  readonly to?: { readonly pid?: number; readonly build?: string };
  readonly stuck?: ReadonlyArray<StuckDelivery>;
  readonly stuckCheckFailed?: string;
  readonly continued?: ReadonlyArray<string>;
  readonly attached?: ReadonlyArray<string>;
  readonly error?: { readonly message?: string };
}

const asRestartJson = (report: unknown): RestartJson =>
  typeof report === "object" && report !== null ? (report as RestartJson) : {};

/** Whether the restart ended well: the daemon runs the new build and no delivery is stuck. */
const restartOk = (result: UpgradeResult): boolean => {
  const { restart } = result;
  if (restart === undefined) return true;
  if (result.reverted || restart._tag === "Failed" || restart.code !== 0) return false;
  const report = asRestartJson(restart.report);
  return (
    report.to?.build === result.to.build &&
    (report.stuck ?? []).length === 0 &&
    report.stuckCheckFailed === undefined
  );
};

const restartLines = (result: UpgradeResult, restart: RestartReport): ReadonlyArray<string> => {
  if (restart._tag === "Failed") {
    return [`The daemon restart failed (exit ${restart.code}): ${restart.detail}`];
  }
  const report = asRestartJson(restart.report);
  if (report.error !== undefined) {
    const why = report.error.message ?? JSON.stringify(report.error);
    return result.reverted && result.from !== undefined
      ? [
          `${why}`,
          `So ${describeBuild(result.from.build)} stays live, as the daemon still runs it. ${describeBuild(result.to.build)} stays installed: run \`regent upgrade ${result.to.id}\` again once the restart can go ahead.`,
        ]
      : [why];
  }
  const to = `pid ${report.to?.pid}, version ${describeBuild(report.to?.build ?? "unknown")}`;
  return [
    report.restarted === true ? `Restarted the daemon: ${to}.` : `Started the daemon: ${to}.`,
    ...((report.continued ?? []).length > 0
      ? [`Headless turns it continues: ${report.continued!.join(", ")}.`]
      : []),
    ...((report.attached ?? []).length > 0
      ? [`Attached TUIs, which stay attached: ${report.attached!.join(", ")}.`]
      : []),
    ...(report.to?.build !== undefined && report.to.build !== result.to.build
      ? [
          `The daemon runs ${describeBuild(report.to.build)}, not the new build ${describeBuild(result.to.build)}.`,
        ]
      : []),
    ...describeStuck(report.stuck ?? []),
    ...(report.stuckCheckFailed === undefined
      ? []
      : [`Could not check the attached TUIs' deliveries: ${report.stuckCheckFailed}`]),
  ];
};

const formatResult = (result: UpgradeResult): string => {
  const { from, to } = result;
  return [
    `${result.built ? "Installed" : "Switched to"} ${describeBuild(to.build)} at ${to.root}.`,
    ...(result.reverted
      ? []
      : [
          from === undefined
            ? `It is the first live build: ${to.link}.`
            : from.id === to.id
              ? "It was live already."
              : `It replaces ${describeBuild(from.build)}, which stays installed: \`regent upgrade ${from.id}\` switches back.`,
        ]),
    ...(result.pruned.length > 0 ? [`Removed old builds: ${result.pruned.join(", ")}.`] : []),
    ...(result.keptRunning.length > 0
      ? [
          `Kept old builds a running process or attached TUI runs from: ${result.keptRunning.join(", ")}.`,
        ]
      : []),
    ...(result.pruneSkipped === undefined ? [] : [`Removed no old build: ${result.pruneSkipped}.`]),
    ...(result.restart === undefined
      ? ["The daemon was not restarted; `regent daemon restart` moves it to the new build."]
      : restartLines(result, result.restart)),
  ].join("\n");
};

export const upgradeCommand = Command.make("upgrade", {
  ref: Argument.String("ref").pipe(
    Argument.withDescription(
      "The branch, tag, or commit to build. Defaults to main. An installed build's commit switches back to it without building.",
    ),
    Argument.withDefault("main"),
  ),
  repo: Flag.String("repo").pipe(
    Flag.withDescription(`The repository to fetch the commit from. Defaults to ${DEFAULT_REPO}.`),
    Flag.withDefault(DEFAULT_REPO),
  ),
  keep: Flag.Int("keep").pipe(
    Flag.withDescription(
      `How many builds to keep installed, the live one among them. A build a running daemon or attached TUI still runs from is never removed, and counts toward it; when the daemon cannot say which builds its attached TUIs run from, none is removed. Defaults to ${DEFAULT_KEEP}.`,
    ),
    Flag.withDefault(DEFAULT_KEEP),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Build a commit of Regent into the managed install (REGENT_INSTALL_DIR, default ~/.local/share/regent) and make it live, then restart the daemon onto it with `regent daemon restart`, which continues the headless turns it cuts and reports any attached delivery it leaves stuck. Its `current` link is what the CLI on your PATH and Claude's regent marketplace should name, so they move with each upgrade, while a checkout's `git pull` moves nothing. Agents may run it: the restart runs detached, as the human's, and writes its report to the install's restart.json. Exits nonzero when the restart fails or leaves a delivery stuck.",
  ),
  Command.withHandler(({ ref, repo, keep, json }) =>
    Effect.gen(function* () {
      const { env } = yield* CliHost;
      const paths = installPaths(defaultInstallDir(env, env["HOME"] ?? NodeOS.homedir()));
      const result = yield* upgrade({
        paths,
        ref,
        repo,
        keep: Math.max(1, keep),
        restart: true,
        env,
        progress: (line) => (json ? Effect.void : Console.error(line)),
      });
      yield* json ? printJson(result) : Console.log(formatResult(result));
      if (!restartOk(result)) {
        return yield* new ExitCode({ code: 1 });
      }
    }),
  ),
);
