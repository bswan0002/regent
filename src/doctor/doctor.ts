/**
 * `regent doctor`: finds setup problems before they bite, and prints the fix for each (#15).
 * It only reads: it never runs sudo, edits Claude's config or trust records, or starts the
 * daemon. One problem lives in the daemon's state, not the machine's: an attached Thread whose
 * queue a stuck delivery holds (#560). `--fix` asks the running daemon to settle it.
 *
 * Follows t3code's provider health probes (`apps/server/src/provider/ClaudeProvider.ts:708-790`,
 * `packages/provider-core/src/server/snapshotProbe.ts:155-203`, commit 73c1866): run
 * `<cli> --version` with a timeout, parse the first `x.y.z`, and report a status with a message
 * for each check rather than failing on the first. Each harness's checks come from its entry in
 * the harness registry (ADR-0010); shared helpers are in `./probe.ts`. Deviations:
 * - t3code's `doctor` command (`apps/server/src/cli/doctor.ts`) inspects and repairs its
 *   database. regent's checks are the ones #1 (story 95, 96) names, and it repairs one thing,
 *   with `--fix`, through the daemon that owns the database rather than writing it itself.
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
import { findRex } from "../attach/rexInstall.ts";
import {
  REX_UPGRADE_FIX,
  rexCliVersion,
  rexServerVersion,
  rexTooOld,
} from "../attach/rexVersion.ts";
import * as Connection from "../client/Connection.ts";
import * as DaemonClient from "../client/DaemonClient.ts";
import * as Config from "../config/Config.ts";
import { BUILT_IN_HARNESSES } from "../harness/builtIn.ts";
import {
  cliEntry,
  defaultInstallDir,
  installPaths,
  type LiveInstall,
  readLiveInstall,
} from "../install/installHome.ts";
import type { HarnessDefinition } from "../harness/HarnessDefinition.ts";
import * as HostProcess from "../HostProcess.ts";
import { statePaths } from "../paths.ts";
import { LAYOUT, REGENT_ROOT } from "../regentFiles.ts";
import { BUILD_VERSION } from "../protocol.ts";
import {
  DeliveriesSettleStuck,
  DeliveriesStuck,
  type StuckThread,
} from "../headless/operations.ts";
import { compareVersions, parseVersion } from "../version.ts";
import { describeWtGitProblem, usesWtPreset, WT_GIT_FIX } from "../workspaces/wtGit.ts";
import {
  type Check,
  describeRunFailure,
  type DoctorHost,
  findOnPath,
  realPath,
  REINSTALL_FIX,
  runCommand,
} from "./probe.ts";

export type { Check, CheckStatus, DoctorHost } from "./probe.ts";

/** package.json `engines.node`, the Node that runs the CLI and the daemon (ADR-0009). */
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
    ? {
        id: "node",
        status: "ok",
        summary:
          host.bunVersion === undefined
            ? `Node ${host.nodeVersion}.`
            : `Bun ${host.bunVersion}, compatible with Node ${host.nodeVersion}.`,
      }
    : {
        id: "node",
        status: "fail",
        summary: `Node ${host.nodeVersion} is older than ${MIN_NODE_VERSION}, which Regent needs to run TypeScript directly.`,
        fix: `Install Node ${MIN_NODE_VERSION} or later, for example \`nvm install 24\`.`,
      };

/**
 * `rex` on the daemon's PATH (#534), which its layouts run: not this shell's, which a Rex pane
 * gives `rex` when the daemon may lack it. With no daemon, on this shell's PATH plus Rex's install
 * directory, which a daemon started now adds (`../attach/rexInstall.ts`).
 */
const rexCheck = Effect.fn("doctor.rexCheck")(function* (host: DoctorHost, where: ToolPath) {
  const search = { home: host.home, systemRoot: host.systemRoot, platform: host.platform };
  const found = findRex({ ...search, env: where.env });
  if (found._tag === "Added" && where.daemon) {
    return {
      id: "rex",
      status: "fail",
      summary: `rex is not on ${where.name}, so attach cannot open a Thread's TUI in a Rex tab. It is in ${found.directory}, which a daemon started now adds to its PATH.`,
      fix: "regent daemon restart",
    } satisfies Check;
  }
  if (found._tag === "Missing") {
    return {
      id: "rex",
      status: "fail",
      summary: `rex is not on ${where.name}, nor in ${found.searched.length === 0 ? "a Rex install directory" : found.searched.join(", ")}. Attach opens a Thread's TUI in a Rex tab.`,
      fix: `Install Rex from https://superlogical.com/rex, or ${ON_DAEMON_PATH}`,
    } satisfies Check;
  }
  const probe = {
    ...host,
    env: found._tag === "Added" ? { ...where.env, PATH: found.PATH } : where.env,
  };
  const run = yield* runCommand(probe, found.path, ["version"]);
  if (run._tag !== "Ran" || run.code !== 0) {
    return {
      id: "rex",
      status: "fail",
      summary:
        run._tag === "Missing" ? `${found.path} is gone.` : describeRunFailure("rex version", run),
      fix: "Run `rex version` to see what is wrong.",
    } satisfies Check;
  }
  const cli = rexCliVersion(run.output);
  const version = cli ?? run.output.trim().split("\n")[0];
  const tooOld = (server?: string) => {
    const old = rexTooOld({ cli, server });
    return old === undefined
      ? undefined
      : ({ id: "rex", status: "fail", summary: old, fix: REX_UPGRADE_FIX } satisfies Check);
  };
  const oldCli = tooOld();
  if (oldCli !== undefined) return oldCli;
  // `--autostart=false`: doctor reports a stopped server; it does not start one.
  const reachable = yield* runCommand(probe, found.path, ["ls", "-q", "--autostart=false"]);
  if (reachable._tag !== "Ran" || reachable.code !== 0) {
    return {
      id: "rex",
      status: "warn",
      summary: `Rex ${version} is installed, but its server is not reachable (${reachable._tag === "Missing" ? "rex is gone" : describeRunFailure("rex ls", reachable)}). Attach fails until it runs.`,
      fix: "Open the Rex app, or run `rex ls` to start its server.",
    } satisfies Check;
  }
  // The server's own version (#755): one started before an upgrade runs the old Rex.
  const status = yield* runCommand(probe, found.path, [
    "server",
    "status",
    "--json",
    "--autostart=false",
  ]);
  const server =
    status._tag === "Ran" && status.code === 0 ? rexServerVersion(status.output) : undefined;
  const oldServer = tooOld(server);
  if (oldServer !== undefined) return oldServer;
  return {
    id: "rex",
    status: "ok",
    summary: `Rex ${version} (${found.path}), on ${where.name}, server reachable${server === undefined ? "" : `, at ${server}`}.`,
  } satisfies Check;
});

/**
 * The PATH doctor checks git and wt on (#497): the running daemon's, which every Thread's launches
 * and workspace commands start from, not this shell's. With no daemon, or one too old to report
 * its PATH, this shell's, which a daemon started from it would put after its login shell's.
 */
interface ToolPath {
  readonly env: DoctorHost["env"];
  /** Whether it is a running daemon's. */
  readonly daemon: boolean;
  /** How a summary names it. */
  readonly name: string;
}

/** The end of a fix that puts a tool on the daemon's PATH. */
const ON_DAEMON_PATH =
  "put it on PATH in your shell profile, then run `regent daemon stop` so the next daemon reads that PATH.";

const toolPath = (host: DoctorHost, daemonPath: string | undefined): ToolPath =>
  daemonPath === undefined
    ? { env: host.env, daemon: false, name: "this shell's PATH (no daemon reported its own)" }
    : { env: { ...host.env, PATH: daemonPath }, daemon: true, name: "the daemon's PATH" };

/**
 * The git first on the daemon's PATH (#82, #497). Isolated workspaces need git; the wt preset
 * needs git 2.43 or newer, so an older one warns only when a project uses the preset.
 */
const gitCheck = Effect.fn("doctor.gitCheck")(function* (
  host: DoctorHost,
  wtProjects: ReadonlyArray<string>,
  where: ToolPath,
) {
  const run = yield* runCommand({ ...host, env: where.env }, "git", ["--version"]);
  if (run._tag === "Missing") {
    return {
      id: "git",
      status: "warn",
      summary: `git is not on ${where.name}, so no Thread can get an isolated workspace.`,
      fix: `Install git, for example \`brew install git\`, and ${ON_DAEMON_PATH}`,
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
  const path = findOnPath("git", where.env) ?? "git";
  const problem = describeWtGitProblem({ version, path, onPath: where.name });
  if (problem !== undefined && wtProjects.length > 0) {
    return {
      id: "git",
      status: "warn",
      summary: `${problem} The wt preset fails for ${wtProjects.join(", ")}.`,
      fix: WT_GIT_FIX,
    } satisfies Check;
  }
  return {
    id: "git",
    status: "ok",
    summary: `git ${version} (${path}), first on ${where.name}.`,
  } satisfies Check;
});

/** `wt` on the daemon's PATH, which the wt preset runs (#497). Only when a project uses it. */
const wtCheck = (wtProjects: ReadonlyArray<string>, where: ToolPath): ReadonlyArray<Check> => {
  if (wtProjects.length === 0) return [];
  const path = findOnPath("wt", where.env);
  return [
    path === undefined
      ? {
          id: "wt",
          status: "warn",
          summary: `wt is not on ${where.name}, so the wt preset fails for ${wtProjects.join(", ")}.`,
          fix: `Install Worktrunk, for example \`brew install worktrunk\`, and ${ON_DAEMON_PATH}`,
        }
      : { id: "wt", status: "ok", summary: `wt (${path}), first on ${where.name}.` },
  ];
};

const checkLogFix = (host: DoctorHost) =>
  `Check ${statePaths(host.stateDir).log}, then \`regent daemon stop\`.`;

/** The daemon's handshake and the PATH its status reports, read without starting one. */
const readDaemon = (socket: string) =>
  Connection.connect(socket, { client: "cli" }).pipe(
    Effect.flatMap((connection) =>
      DaemonClient.make(connection).status.pipe(
        // The PATH is for the tool checks, and the root for the adapters' (#555); a daemon that
        // cannot say keeps its own check.
        Effect.map((status) => ({ path: status.path, root: status.root })),
        Effect.orElseSucceed(() => ({ path: undefined, root: undefined })),
        Effect.map((reported) => ({ welcome: connection.welcome, ...reported })),
      ),
    ),
    Effect.scoped,
    Effect.timeoutOption(DAEMON_TIMEOUT),
    Effect.result,
  );

/**
 * The daemon's check, and the PATH and root it reports: git and wt are checked on that PATH, and
 * the adapters in that root. Doctor diagnoses: it never starts a daemon.
 */
const daemonCheck = Effect.fn("doctor.daemonCheck")(function* (host: DoctorHost) {
  const socket = statePaths(host.stateDir).socket;
  const read = yield* readDaemon(socket);
  const reported =
    read._tag === "Success" && Option.isSome(read.success) ? read.success.value : undefined;
  return {
    check: describeDaemon(host, socket, read),
    path: reported?.path,
    root: reported?.root,
    running: reported !== undefined,
  };
});

/** The Thread, and each stuck delivery by its id (#650). */
const describeStuck = (thread: StuckThread) => {
  const ids = thread.deliveryIds;
  const deliveries =
    ids.length === 1
      ? `delivery ${ids[0]}`
      : `deliveries ${ids.slice(0, -1).join(", ")} and ${ids.at(-1)}`;
  const messages = thread.messages;
  return `${thread.thread} (${deliveries}; ${messages} Message${messages === 1 ? "" : "s"}, sent ${thread.sentAt})`;
};

const STUCK_FIX =
  "regent doctor --fix, which settles each from its TUI's transcript, as a detach would, and leaves the TUI open.";

type Settle = "settling" | "settled" | "failed";

/** Each stuck Thread, and with `fix`, how its settle went: settling, nothing left, or failed. */
const readStuck = (socket: string, fix: boolean) =>
  Connection.connect(socket, { client: "cli" }).pipe(
    Effect.flatMap((connection) =>
      Effect.gen(function* () {
        const client = DaemonClient.make(connection);
        const stuck = yield* client.query(DeliveriesStuck, {});
        const settled: Array<{ readonly thread: StuckThread; readonly settle?: Settle }> = [];
        for (const thread of stuck) {
          if (!fix) {
            settled.push({ thread });
            continue;
          }
          const settle: Settle = yield* client
            .dispatch(DeliveriesSettleStuck, {}, { threadId: thread.threadId })
            .pipe(
              Effect.map((result): Settle => (result.settling.length > 0 ? "settling" : "settled")),
              Effect.orElseSucceed((): Settle => "failed"),
            );
          settled.push({ thread, settle });
        }
        return settled;
      }),
    ),
    Effect.scoped,
    Effect.timeoutOption(DAEMON_TIMEOUT),
    Effect.option,
  );

/**
 * Attached Threads whose queue a stuck delivery holds (#560): their TUI was handed it, and no
 * turn took it. With `fix`, the daemon settles each from the TUI's transcript, as a detach would,
 * and leaves the TUI open. Nothing when no daemon runs, or one too old to say.
 */
export const deliveriesCheck = Effect.fn("doctor.deliveriesCheck")(function* (
  socket: string,
  fix: boolean,
) {
  const read = yield* readStuck(socket, fix);
  if (Option.isNone(read) || Option.isNone(read.value)) return [];
  const threads = read.value.value;
  if (threads.length === 0) {
    return [
      {
        id: "deliveries",
        status: "ok",
        summary: "No attached Thread has a delivery stuck.",
      } satisfies Check,
    ];
  }
  const named = (settle: Settle | undefined) =>
    threads
      .filter((entry) => entry.settle === settle)
      .map((entry) => describeStuck(entry.thread))
      .join(", ");
  if (!fix) {
    return [
      {
        id: "deliveries",
        status: "fail",
        summary: `Each of ${named(undefined)} holds a delivery its TUI was handed and no turn took, so every later Message to it waits.`,
        fix: STUCK_FIX,
      } satisfies Check,
    ];
  }
  const failed = named("failed");
  if (failed !== "") {
    return [
      {
        id: "deliveries",
        status: "fail",
        summary: `The daemon could not settle the stuck deliveries of ${failed}, so every later Message to each waits.`,
        fix: "Check `regent show <thread>` and the daemon log, then run `regent doctor --fix` again.",
      } satisfies Check,
    ];
  }
  // A Thread that came unstuck between the query and the fix needs nothing.
  const settling = named("settling");
  return [
    {
      id: "deliveries",
      status: "ok",
      summary:
        settling === ""
          ? "No attached Thread has a delivery stuck."
          : `Settling the stuck deliveries of ${settling} from their TUIs' transcripts. What waits behind them goes out next. Run \`regent doctor\` again to confirm.`,
    } satisfies Check,
  ];
});

/**
 * Where the adapters each Thread loads live: the daemon's root, named through the live install's
 * `current` link when that is where it runs, so a fix that points Claude there follows upgrades.
 */
const adaptersAt = (
  host: DoctorHost,
  daemonRoot: string | undefined,
  live: LiveInstall | undefined,
) => {
  const root = daemonRoot ?? host.repoRoot;
  return live !== undefined && realPath(root) === live.root ? live.link : root;
};

/**
 * Which build of Regent is live (#555): the managed install's `current` build, and whether the
 * daemon runs it. A daemon that runs from elsewhere warns: every Thread loads its adapters from
 * the daemon's root, not the install's.
 */
const installCheck = (
  host: DoctorHost,
  live: LiveInstall | undefined,
  daemonRoot: string | undefined,
  installDir: string,
): Check => {
  const here = `the ${host.layout} at ${host.repoRoot}, build ${describeBuild(host.build)}`;
  if (live === undefined) {
    return {
      id: "install",
      status: "ok",
      summary: `No managed install at ${installDir}. Regent runs from ${here}.`,
    };
  }
  const cli =
    realPath(host.repoRoot) === live.root ? "This CLI runs it." : `This CLI runs from ${here}.`;
  const summary = `Live install ${live.link}: ${live.root}, build ${describeBuild(live.build)}.`;
  if (daemonRoot !== undefined && realPath(daemonRoot) !== live.root) {
    return {
      id: "install",
      status: "warn",
      summary: `${summary} ${cli} The daemon runs from ${daemonRoot}, so every Thread loads its adapters from there.`,
      fix: `${JSON.stringify(cliEntry(live.link))} daemon restart`,
    };
  }
  const daemon = daemonRoot === undefined ? "" : " The daemon runs it.";
  return { id: "install", status: "ok", summary: `${summary}${daemon} ${cli}` };
};

const describeDaemon = (
  host: DoctorHost,
  socket: string,
  read: Effect.Success<ReturnType<typeof readDaemon>>,
): Check => {
  if (read._tag === "Failure") {
    const error = read.failure;
    switch (error._tag) {
      case "DaemonUnreachable":
        return error.reason === "other"
          ? ({
              id: "daemon",
              status: "fail",
              summary: `The daemon socket ${socket} cannot be reached (${error.detail}).`,
              fix: `Check the permissions on ${host.stateDir}, or set REGENT_STATE_DIR to a directory you own.`,
            } satisfies Check)
          : ({
              id: "daemon",
              status: "ok",
              summary: `No daemon is running on ${socket}; the next Regent command starts one.`,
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
          summary: `The daemon on ${socket} refused this CLI: ${error.message}`,
          fix: "regent daemon restart",
        } satisfies Check;
      case "ConnectionLost":
        return {
          id: "daemon",
          status: "fail",
          summary: `The daemon on ${socket} closed the connection before its handshake.`,
          fix: checkLogFix(host),
        } satisfies Check;
    }
  }
  if (Option.isNone(read.success)) {
    return {
      id: "daemon",
      status: "fail",
      summary: `The daemon on ${socket} did not answer within ${Duration.format(DAEMON_TIMEOUT)}.`,
      fix: checkLogFix(host),
    } satisfies Check;
  }
  const daemon = read.success.value.welcome;
  const running = `Daemon pid ${daemon.pid} on ${socket}, protocol ${daemon.protocol}, build ${describeBuild(daemon.build)}`;
  const cli = describeBuild(host.build);
  switch (orderBuilds(daemon.build, host.build)) {
    case "older":
      return {
        id: "daemon",
        status: "warn",
        summary: `${running}, older than this CLI's ${cli}. The next Regent command restarts it if it is idle; while it is busy, commands use it as is.`,
        fix: "regent daemon restart",
      } satisfies Check;
    case "newer":
      return {
        id: "daemon",
        status: "warn",
        summary: `${running}, newer than this CLI's ${cli}.`,
        fix:
          host.layout === "checkout"
            ? "Run Regent from the checkout or install that runs the daemon, or update this one."
            : REINSTALL_FIX,
      } satisfies Check;
    case "unordered":
      return {
        id: "daemon",
        status: "warn",
        summary: `${running}, which differs from this CLI's ${cli}, and the two builds cannot be ordered, so no Regent command restarts it.`,
        fix: "Run `regent daemon restart` to move the daemon to this CLI's build, or run Regent from the checkout or install that runs it.",
      } satisfies Check;
    case "same":
      return { id: "daemon", status: "ok", summary: `${running}.` } satisfies Check;
  }
};

/**
 * A harness's machine checks, and its per-project checks reported after every machine check. One
 * whose CLI is not on PATH, and that no project defaults to, is only a warning, and its other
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
    summary: `${cli.summary} No project defaults to ${harness.name}.`,
  };
  return { machine: [missing], perProject: [] };
});

/** What doctor does beyond reading. */
export interface DoctorOptions {
  /** Settle stuck deliveries (`deliveriesCheck`). */
  readonly fix?: boolean;
}

/** Runs every check. Never fails: each problem is a check in the report. */
export const runDoctor = Effect.fn("doctor.runDoctor")(function* (
  host: DoctorHost,
  harnesses: ReadonlyArray<HarnessDefinition> = BUILT_IN_HARNESSES,
  options: DoctorOptions = {},
) {
  const projects = Config.load(host.configDir).projects;
  const wtProjects = projects.filter(usesWtPreset).map((project) => project.name);
  // A project that names no harness gets the first, as a Thread created in it does.
  const defaults = new Set(
    projects.map((project) => project.defaults.harness ?? harnesses[0]?.name),
  );
  // The daemon first: its root is where the harness checks look for the adapters.
  const daemon = yield* daemonCheck(host);
  const installDir = defaultInstallDir(host.env, host.home);
  const live = readLiveInstall(installPaths(installDir));
  const checked: DoctorHost = { ...host, adapterRoot: adaptersAt(host, daemon.root, live) };
  const where = toolPath(host, daemon.path);
  const [perHarness, [rex, git, deliveries]] = yield* Effect.all(
    [
      Effect.forEach(
        harnesses,
        (harness) => harnessChecks(checked, harness, projects, defaults.has(harness.name)),
        { concurrency: "unbounded" },
      ),
      Effect.all(
        [
          rexCheck(host, where),
          gitCheck(host, wtProjects, where),
          daemon.running
            ? deliveriesCheck(statePaths(host.stateDir).socket, options.fix === true)
            : Effect.succeed([]),
        ],
        { concurrency: "unbounded" },
      ),
    ],
    { concurrency: "unbounded" },
  );
  const checks: ReadonlyArray<Check> = [
    nodeCheck(host),
    installCheck(host, live, daemon.root, installDir),
    ...perHarness.flatMap((result) => result.machine),
    rex,
    git,
    ...wtCheck(wtProjects, where),
    daemon.check,
    ...deliveries,
    ...perHarness.flatMap((result) => result.perProject),
  ];
  return { ok: checks.every((check) => check.status !== "fail"), checks } satisfies Report;
});
