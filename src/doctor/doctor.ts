/**
 * `regent doctor`: finds setup problems before they bite, and prints the fix for each (#15).
 * It only reads: it never runs sudo, edits Claude's config or trust records, or starts the
 * Daemon.
 *
 * Follows t3code's provider health probes (`apps/server/src/provider/ClaudeProvider.ts:708-790`,
 * `packages/provider-core/src/server/snapshotProbe.ts:155-203`, commit 73c1866): run
 * `<cli> --version` with a timeout, parse the first `x.y.z`, and report a status with a message
 * for each check rather than failing on the first. Each Harness's checks come from its entry in
 * the Harness registry (ADR-0010); shared helpers are in `./probe.ts`. Deviations:
 * - t3code's `doctor` command (`apps/server/src/cli/doctor.ts`) inspects and repairs its
 *   database. regent's has nothing to repair yet, so it diagnoses only, and its checks are the
 *   ones #1 (story 95, 96) names.
 * - t3code's probe statuses are ready / warning / error per provider; regent's are ok / warn /
 *   fail per check, and only `fail` makes the command exit nonzero. Each check carries the
 *   exact command that fixes it.
 * - `compareVersions` stands in for t3code's `compareSemverVersions`
 *   (`packages/shared/src/semver.ts:97`): the versions compared here are plain `x.y.z`, so it
 *   skips prerelease ordering.
 * - `runCommand` follows `spawnAndCollect` but keeps no output byte cap: it runs only
 *   `--version`-style commands, and the timeout bounds them.
 */
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import packageJson from "../../package.json" with { type: "json" };
import { describeBuild, orderBuilds } from "../buildIdentity.ts";
import * as Connection from "../client/Connection.ts";
import * as Config from "../config/Config.ts";
import { BUILT_IN_HARNESSES } from "../harness/builtIn.ts";
import type { HarnessDefinition } from "../harness/HarnessDefinition.ts";
import * as HostProcess from "../HostProcess.ts";
import { statePaths } from "../paths.ts";
import { LAYOUT, REGENT_ROOT } from "../regentFiles.ts";
import { BUILD_VERSION } from "../protocol.ts";
import { compareVersions, parseVersion } from "../version.ts";
import { describeWtGitProblem, usesWtPreset, WT_GIT_FIX } from "../workspaces/wtGit.ts";
import {
  type Check,
  describeRunFailure,
  type DoctorHost,
  findOnPath,
  REINSTALL_FIX,
  runCommand,
} from "./probe.ts";

export type { Check, CheckStatus, DoctorHost } from "./probe.ts";

/** package.json `engines.node`, the Node that runs the CLI and the Daemon (ADR-0009). */
const MIN_NODE_VERSION = packageJson.engines.node.replace(/^>=\s*/, "");

const DAEMON_TIMEOUT = Duration.seconds(5);

export interface Report {
  /** False when any check failed. Warnings do not count. */
  readonly ok: boolean;
  readonly checks: ReadonlyArray<Check>;
}

/** The host this process runs on. */
export const currentHost = Effect.fn("doctor.currentHost")(function* (
  input: Omit<DoctorHost, "platform" | "systemRoot" | "repoRoot" | "layout" | "build">,
) {
  return {
    ...input,
    platform: yield* HostProcess.Platform,
    systemRoot: "/",
    repoRoot: REGENT_ROOT,
    layout: LAYOUT,
    build: BUILD_VERSION,
  } satisfies DoctorHost;
});

// ---------------------------------------------------------------------------------------------
// Checks

const nodeCheck = (host: DoctorHost): Check =>
  compareVersions(host.nodeVersion, MIN_NODE_VERSION) >= 0
    ? { id: "node", status: "ok", summary: `Node ${host.nodeVersion}.` }
    : {
        id: "node",
        status: "fail",
        summary: `Node ${host.nodeVersion} is older than ${MIN_NODE_VERSION}, which regent needs to run TypeScript directly.`,
        fix: `Install Node ${MIN_NODE_VERSION} or later, for example \`nvm install 24\`.`,
      };

const rexCheck = Effect.fn("doctor.rexCheck")(function* (host: DoctorHost) {
  const run = yield* runCommand(host, "rex", ["version"]);
  if (run._tag === "Missing") {
    return {
      id: "rex",
      status: "fail",
      summary: "Rex (`rex`) is not on PATH. Attach opens a Thread's TUI in a Rex tab.",
      fix: "Install Rex from https://superlogical.com/rex and put its `rex` command on PATH.",
    } satisfies Check;
  }
  if (run._tag !== "Ran" || run.code !== 0) {
    return {
      id: "rex",
      status: "fail",
      summary: describeRunFailure("rex version", run),
      fix: "Run `rex version` to see what is wrong.",
    } satisfies Check;
  }
  const version = /^rex\s+(\S+)/m.exec(run.output)?.[1] ?? run.output.trim().split("\n")[0];
  // `--autostart=false`: doctor reports a stopped server; it does not start one.
  const server = yield* runCommand(host, "rex", ["ls", "-q", "--autostart=false"]);
  if (server._tag !== "Ran" || server.code !== 0) {
    return {
      id: "rex",
      status: "warn",
      summary: `Rex ${version} is installed, but its server is not reachable (${server._tag === "Missing" ? "rex is missing" : describeRunFailure("rex ls", server)}). Attach fails until it runs.`,
      fix: "Open the Rex app, or run `rex ls` to start its server.",
    } satisfies Check;
  }
  return {
    id: "rex",
    status: "ok",
    summary: `Rex ${version}, server reachable.`,
  } satisfies Check;
});

/**
 * The git first on PATH (#82). Isolated Workspaces need git; the wt preset needs git
 * 2.43 or newer, so an older one warns only when a Project uses the preset.
 */
const gitCheck = Effect.fn("doctor.gitCheck")(function* (
  host: DoctorHost,
  projects: ReadonlyArray<Config.Project>,
) {
  const wtProjects = projects.filter(usesWtPreset).map((project) => project.name);
  const run = yield* runCommand(host, "git", ["--version"]);
  if (run._tag === "Missing") {
    return {
      id: "git",
      status: "warn",
      summary: "git is not on PATH, so no Delegate can get an isolated Workspace.",
      fix: "Install git, for example `brew install git`, and put it on PATH.",
    } satisfies Check;
  }
  const version = run._tag === "Ran" && run.code === 0 ? parseVersion(run.output) : undefined;
  if (version === undefined) {
    return {
      id: "git",
      status: "warn",
      summary: describeRunFailure("git --version", run),
      fix: "Run `git --version` to see what is wrong.",
    } satisfies Check;
  }
  const path = findOnPath("git", host.env) ?? "git";
  const problem = describeWtGitProblem({ version, path });
  if (problem !== undefined && wtProjects.length > 0) {
    return {
      id: "git",
      status: "warn",
      summary: `${problem} The wt preset fails for ${wtProjects.join(", ")}.`,
      fix: WT_GIT_FIX,
    } satisfies Check;
  }
  return { id: "git", status: "ok", summary: `git ${version} (${path}).` } satisfies Check;
});

const checkLogFix = (host: DoctorHost) =>
  `Check ${statePaths(host.stateDir).log}, then \`regent daemon stop\`.`;

/** Reads the Daemon's handshake without starting one: doctor diagnoses, it does not launch. */
const daemonCheck = Effect.fn("doctor.daemonCheck")(function* (host: DoctorHost) {
  const socket = statePaths(host.stateDir).socket;
  const welcome = yield* Connection.connect(socket, { client: "cli" }).pipe(
    Effect.map((connection) => connection.welcome),
    Effect.scoped,
    Effect.timeoutOption(DAEMON_TIMEOUT),
    Effect.result,
  );
  if (welcome._tag === "Failure") {
    const error = welcome.failure;
    switch (error._tag) {
      case "DaemonUnreachable":
        return error.reason === "other"
          ? ({
              id: "daemon",
              status: "fail",
              summary: `The Daemon socket ${socket} cannot be reached (${error.detail}).`,
              fix: `Check the permissions on ${host.stateDir}, or set REGENT_STATE_DIR to a directory you own.`,
            } satisfies Check)
          : ({
              id: "daemon",
              status: "ok",
              summary: `No Daemon is running on ${socket}; the next regent command starts one.`,
            } satisfies Check);
      case "SocketPathTooLong":
        return {
          id: "daemon",
          status: "fail",
          summary: error.message,
          fix: "Set REGENT_STATE_DIR to a shorter directory.",
        } satisfies Check;
      case "HandshakeRejected":
        return {
          id: "daemon",
          status: "fail",
          summary: `The Daemon on ${socket} refused this CLI: ${error.message}`,
          fix: "regent daemon restart",
        } satisfies Check;
      case "ConnectionLost":
        return {
          id: "daemon",
          status: "fail",
          summary: `The Daemon on ${socket} closed the connection before its handshake.`,
          fix: checkLogFix(host),
        } satisfies Check;
    }
  }
  if (Option.isNone(welcome.success)) {
    return {
      id: "daemon",
      status: "fail",
      summary: `The Daemon on ${socket} did not answer within ${Duration.format(DAEMON_TIMEOUT)}.`,
      fix: checkLogFix(host),
    } satisfies Check;
  }
  const daemon = welcome.success.value;
  const running = `Daemon pid ${daemon.pid} on ${socket}, protocol ${daemon.protocol}, build ${describeBuild(daemon.build)}`;
  const cli = describeBuild(host.build);
  switch (orderBuilds(daemon.build, host.build)) {
    case "older":
      return {
        id: "daemon",
        status: "warn",
        summary: `${running}, older than this CLI's ${cli}. The next regent command restarts it if it is idle; while it is busy, commands use it as is.`,
        fix: "regent daemon restart",
      } satisfies Check;
    case "newer":
      return {
        id: "daemon",
        status: "warn",
        summary: `${running}, newer than this CLI's ${cli}.`,
        fix:
          host.layout === "checkout"
            ? "Run regent from the checkout or install that runs the Daemon, or update this one."
            : REINSTALL_FIX,
      } satisfies Check;
    case "unordered":
      return {
        id: "daemon",
        status: "warn",
        summary: `${running}, which differs from this CLI's ${cli}, and the two builds cannot be ordered, so no regent command restarts it.`,
        fix: "Run `regent daemon restart` to move the Daemon to this CLI's build, or run regent from the checkout or install that runs it.",
      } satisfies Check;
    case "same":
      return { id: "daemon", status: "ok", summary: `${running}.` } satisfies Check;
  }
});

/**
 * A Harness's machine checks, and its per-Project checks reported after every machine check. One
 * whose CLI is not on PATH, and that no Project defaults to, is only a warning, and its other
 * checks are dropped: a Claude-only user needs neither pi nor Codex.
 */
const harnessChecks = Effect.fn("doctor.harnessChecks")(function* (
  host: DoctorHost,
  harness: HarnessDefinition,
  projects: ReadonlyArray<Config.Project>,
  needed: boolean,
) {
  const machine = yield* harness.doctor.checks(host);
  const cli = machine.find((check) => check.id === harness.name);
  if (needed || cli === undefined || findOnPath(harness.name, host.env) !== undefined) {
    return { machine, perProject: harness.doctor.projectChecks?.(host, projects) ?? [] };
  }
  const missing: Check = {
    ...cli,
    status: "warn",
    summary: `${cli.summary} No Project defaults to ${harness.name}.`,
  };
  return { machine: [missing], perProject: [] };
});

/** Runs every check. Never fails: each problem is a check in the report. */
export const runDoctor = Effect.fn("doctor.runDoctor")(function* (
  host: DoctorHost,
  harnesses: ReadonlyArray<HarnessDefinition> = BUILT_IN_HARNESSES,
) {
  const projects = Config.load(host.configDir).projects;
  // A Project that names no Harness gets the first, as a Thread created in it does.
  const defaults = new Set(
    projects.map((project) => project.defaults.harness ?? harnesses[0]?.name),
  );
  const [perHarness, rex, git, daemon] = yield* Effect.all(
    [
      Effect.forEach(
        harnesses,
        (harness) => harnessChecks(host, harness, projects, defaults.has(harness.name)),
        { concurrency: "unbounded" },
      ),
      rexCheck(host),
      gitCheck(host, projects),
      daemonCheck(host),
    ],
    { concurrency: "unbounded" },
  );
  const checks: ReadonlyArray<Check> = [
    nodeCheck(host),
    ...perHarness.flatMap((result) => result.machine),
    rex,
    git,
    daemon,
    ...perHarness.flatMap((result) => result.perProject),
  ];
  return { ok: checks.every((check) => check.status !== "fail"), checks } satisfies Report;
});
