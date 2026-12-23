/**
 * `regent upgrade` (#555): builds a commit of regent into the managed install (`installHome.ts`),
 * makes it live, and restarts the daemon onto it. It changes nothing a checkout runs, so a `git
 * pull` in a checkout no longer moves the daemon, the CLI, or the adapters each Thread loads.
 *
 * Follows t3code's `t3 update [version]` (`apps/server/src/cli/update.ts:310-570`, commit 73c1866):
 * resolve the target, switch at once when it is already installed, else install it into a staging
 * directory first, then restart the service onto it. Deviations:
 * - The target is a commit of the source repository, not a released version: the build runs
 *   `vp run build:package` in a worktree of it, as the release workflow builds a tag.
 * - t3code warns that a restart interrupts agent turns and asks to confirm. regent's
 *   `regent daemon restart` continues the headless turns it cuts, keeps Claude and pi TUIs
 *   attached, refuses to end an attach, and reports deliveries it leaves stuck, so the upgrade
 *   runs it without asking. It runs detached, so it finishes when it cuts the turn of the agent
 *   whose shell ran the upgrade; its report is kept in the install's `restart.json`.
 * - An agent may run it (#555): it runs the restart as the human would, without the shell's
 *   Thread identity, which `regent daemon restart` alone refuses.
 * - No trial run and automatic rollback (t3code's `selfUpdate.ts`). A restart that refuses before
 *   it stops anything puts `current` back, so the CLI and Claude's plugin match the daemon. The
 *   build it replaced always stays installed, and `regent upgrade <its commit>` switches back to it
 *   without building, restarting with `--downgrade` when it is older.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Moves directories and links, and spawns a detached restart, which only node:child_process gives.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { orderBuilds } from "../buildIdentity.ts";
import { recordsAttaches } from "../attach/attachRoots.ts";
import * as DaemonClient from "../client/DaemonClient.ts";
import { defaultStateDir, statePaths } from "../paths.ts";
import { COMPILED, runtimeFor } from "../regentFiles.ts";
import {
  buildsInUse,
  cliEntry,
  type InstallPaths,
  installedBuilds,
  isInstalled,
  type LiveInstall,
  packageRoot,
  readLiveInstall,
  SENTINEL,
  versionDir,
} from "./installHome.ts";

/** Where builds come from unless `--repo` names another: regent's own repository. */
export const DEFAULT_REPO = "https://github.com/bswan0002/regent.git";

/** How many builds an upgrade keeps, the live one among them, unless `--keep` says otherwise. */
export const DEFAULT_KEEP = 3;

export class UpgradeFailed extends Schema.TaggedError<UpgradeFailed>()("UpgradeFailed", {
  reason: Schema.String,
}) {
  override get message(): string {
    return `Regent was not upgraded: ${this.reason}`;
  }
}

/** Runs a command and returns its stdout; its stderr is the user's, so they see its progress. */
export type Run = (
  command: string,
  args: ReadonlyArray<string>,
  options?: { readonly cwd?: string },
) => Effect.Effect<string, UpgradeFailed>;

/** Builds the checkout at `dir` into a package tarball, and returns the tarball's path. */
export type Build = (dir: string, run: Run) => Effect.Effect<string, UpgradeFailed>;

/** What the detached `regent daemon restart --json` reported, or why it reported nothing. */
export type RestartReport =
  | { readonly _tag: "Reported"; readonly code: number; readonly report: unknown }
  | { readonly _tag: "Failed"; readonly code: number; readonly detail: string };

export interface UpgradeRequest {
  readonly paths: InstallPaths;
  /** A branch, tag, or commit of `repo`. */
  readonly ref: string;
  readonly repo: string;
  /** Whether to restart the daemon onto the new build. */
  readonly restart: boolean;
  readonly keep: number;
  /** The environment the build and the restart run in, this shell's. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly progress: (line: string) => Effect.Effect<void>;
  /** Overrides the build, for tests. */
  readonly build?: Build;
  /** Overrides how commands run, for tests. */
  readonly run?: Run;
}

export interface UpgradeResult {
  readonly from: LiveInstall | undefined;
  readonly to: LiveInstall;
  /** The full commit the build is of. */
  readonly commit: string;
  /** Whether this upgrade built it, or it was installed already. */
  readonly built: boolean;
  /** The builds this upgrade removed. */
  readonly pruned: ReadonlyArray<string>;
  /** Builds besides the live one and the one it replaced, kept since a process or attached TUI runs them (#583, #590). */
  readonly keptRunning: ReadonlyArray<string>;
  /** Why no build was removed: the running processes or the attached TUIs' builds are unknown. */
  readonly pruneSkipped: string | undefined;
  /** Undefined when the request asked for no restart. */
  readonly restart: RestartReport | undefined;
  /** The restart refused, so `current` was put back to `from`, which the daemon still runs. */
  readonly reverted: boolean;
}

const plainEnv = (env: UpgradeRequest["env"]) => {
  const plain: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) if (value !== undefined) plain[key] = value;
  return plain;
};

/** `env` without the GIT_* variables a git hook sets, which would point git at another repository. */
const buildEnv = (env: UpgradeRequest["env"]) =>
  Object.fromEntries(Object.entries(plainEnv(env)).filter(([key]) => !key.startsWith("GIT_")));

/** `Run` over the host's processes, in `env`. */
export const processRun =
  (env: UpgradeRequest["env"]): Run =>
  (command, args, options = {}) =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const child = yield* spawner.spawn(
        ChildProcess.make(command, args, {
          env: buildEnv(env),
          extendEnv: false,
          stdin: "ignore",
          stderr: "inherit",
          ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        }),
      );
      const [stdout, code] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode],
        { concurrency: "unbounded" },
      );
      if (Number(code) !== 0) {
        return yield* new UpgradeFailed({
          reason: `\`${[command, ...args].join(" ")}\` exited with code ${code}.`,
        });
      }
      return stdout;
    }).pipe(
      Effect.scoped,
      Effect.catchTags({
        PlatformError: (error) =>
          Effect.fail(
            new UpgradeFailed({ reason: `\`${command}\` could not run: ${error.message}` }),
          ),
      }),
      Effect.provide(NodeServices.layer),
    );

/**
 * The release workflow's build: install the dependencies, then `vp run build:package`. A compiled
 * regent builds a compiled one, so an upgrade does not change the runtime.
 */
const packageBuild: Build = Effect.fn("upgrade.packageBuild")(function* (dir, run) {
  yield* run("vp", ["install", "--frozen-lockfile"], { cwd: dir });
  yield* run("vp", ["run", COMPILED ? "build:bun" : "build:package"], { cwd: dir });
  const dist = NodePath.join(dir, "dist", ...(COMPILED ? ["bun", "aot"] : []));
  const tarball = NodeFS.readdirSync(dist).find((file) => file.endsWith(".tgz"));
  if (tarball === undefined) {
    return yield* new UpgradeFailed({ reason: `the build left no tarball in ${dist}.` });
  }
  return NodePath.join(dist, tarball);
});

const sync = <A>(what: string, f: () => A) =>
  Effect.try({
    try: f,
    catch: (error) => new UpgradeFailed({ reason: `${what}: ${String(error)}` }),
  });

/** Fetches `repo` into the install's bare clone, and resolves `ref` to a full commit. */
const resolveCommit = Effect.fn("upgrade.resolveCommit")(function* (
  request: UpgradeRequest,
  run: Run,
) {
  const { source } = request.paths;
  if (!NodeFS.existsSync(source)) yield* run("git", ["init", "--bare", "--quiet", source]);
  yield* request.progress(`Fetching ${request.repo}.`);
  yield* run("git", [
    "-C",
    source,
    "fetch",
    "--quiet",
    "--prune",
    "--tags",
    request.repo,
    "+refs/heads/*:refs/heads/*",
  ]);
  return yield* run("git", [
    "-C",
    source,
    "rev-parse",
    "--verify",
    "--quiet",
    `${request.ref}^{commit}`,
  ]).pipe(
    Effect.map((out) => out.trim()),
    Effect.mapError(
      () => new UpgradeFailed({ reason: `${request.repo} has no commit ${request.ref}.` }),
    ),
  );
});

/**
 * Builds `commit` and installs it as the build `id`: in a worktree of the bare clone, into a
 * staging prefix renamed into place once complete, so a failed build leaves nothing installed.
 */
const install = Effect.fn("upgrade.install")(function* (
  request: UpgradeRequest,
  run: Run,
  commit: string,
  id: string,
) {
  const { paths } = request;
  yield* sync("creating the build directories", () =>
    NodeFS.mkdirSync(paths.versions, { recursive: true }),
  );
  const work = yield* Effect.acquireRelease(
    sync("creating a build directory", () =>
      NodeFS.mkdtempSync(NodePath.join(paths.home, ".build-")),
    ),
    (dir) =>
      run("git", [
        "-C",
        paths.source,
        "worktree",
        "remove",
        "--force",
        NodePath.join(dir, "src"),
      ]).pipe(
        Effect.ignore,
        Effect.andThen(Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true }))),
      ),
  );
  const src = NodePath.join(work, "src");
  yield* request.progress(`Building ${id}.`);
  yield* run("git", ["-C", paths.source, "worktree", "add", "--detach", "--quiet", src, commit]);
  const tarball = yield* (request.build ?? packageBuild)(src, run);
  const staging = NodePath.join(paths.versions, `.staging-${id}-${process.pid}`);
  yield* Effect.acquireRelease(Effect.void, () =>
    Effect.sync(() => NodeFS.rmSync(staging, { recursive: true, force: true })),
  );
  yield* request.progress(`Installing ${id}.`);
  yield* run("npm", [
    "install",
    "--global",
    "--prefix",
    staging,
    "--no-audit",
    "--no-fund",
    "--loglevel=error",
    tarball,
  ]);
  if (!NodeFS.existsSync(cliEntry(packageRoot(staging)))) {
    return yield* new UpgradeFailed({ reason: `the install of ${tarball} has no regent CLI.` });
  }
  yield* sync("finishing the install", () => {
    NodeFS.writeFileSync(NodePath.join(staging, SENTINEL), `${commit}\n`);
    NodeFS.rmSync(versionDir(paths, id), { recursive: true, force: true });
    NodeFS.renameSync(staging, versionDir(paths, id));
  });
}, Effect.scoped);

/** Points `current` at the build `id`, in one rename, and marks it the most recently live. */
const makeLive = (paths: InstallPaths, id: string) =>
  Clock.currentTimeMillis.pipe(
    Effect.flatMap((now) =>
      sync("switching the live build", () => {
        const target = NodePath.relative(paths.home, packageRoot(versionDir(paths, id)));
        const link = `${paths.current}.${process.pid}`;
        NodeFS.rmSync(link, { force: true });
        NodeFS.symlinkSync(target, link);
        NodeFS.renameSync(link, paths.current);
        const seconds = now / 1_000;
        NodeFS.utimesSync(NodePath.join(versionDir(paths, id), SENTINEL), seconds, seconds);
      }),
    ),
  );

const processCommands = () =>
  Effect.try({
    try: () =>
      NodeChildProcess.execFileSync("ps", ["-A", "-ww", "-o", "args="], {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      }).split("\n"),
    catch: (error) => String(error),
  });

/**
 * The roots the daemon launched its attached TUIs from (#590), or why it cannot say: it is too
 * old to report them, or launched an attach before it recorded where from. A stopped daemon
 * whose database records no attach has none.
 */
const attachedTuiRoots = (env: UpgradeRequest["env"]) => {
  const paths = statePaths(defaultStateDir(env));
  const unsaid = (why: string) =>
    `the daemon could not say which builds its attached TUIs run from: ${why}`;
  return DaemonClient.connect(paths.socket, { client: "cli" }).pipe(
    Effect.flatMap((client) => client.status),
    Effect.scoped,
    Effect.map((status) => status.attachRoots),
    Effect.catch((error) =>
      error._tag === "DaemonUnreachable" && error.reason !== "other"
        ? Effect.try({ try: () => recordsAttaches(paths.database), catch: String }).pipe(
            Effect.mapError(unsaid),
            Effect.flatMap((recorded) =>
              recorded
                ? Effect.fail(unsaid(error.message))
                : Effect.succeed<ReadonlyArray<string | null>>([]),
            ),
          )
        : Effect.fail(unsaid(error.message)),
    ),
    Effect.flatMap((roots) => {
      if (roots === undefined) return Effect.fail(unsaid("it runs a build too old to report them"));
      const known = roots.filter((root): root is string => root !== null);
      const unknown = roots.length - known.length;
      return unknown === 0
        ? Effect.succeed(known)
        : Effect.fail(
            `${unknown} attached TUI${unknown === 1 ? " was" : "s were"} launched by a daemon too old to record its build; detach ${unknown === 1 ? "it" : "them"} first`,
          );
    }),
  );
};

/**
 * Removes builds beyond the `keep` most recently live. It never removes the live build, the one
 * it replaced, which the rollback names, or one a running process or attached TUI runs from
 * (#583, #590), and those count toward `keep`. It removes nothing when it cannot list the running
 * processes or the attached TUIs' builds.
 */
const prune = Effect.fn("upgrade.prune")(function* (
  request: UpgradeRequest,
  kept: ReadonlyArray<string>,
) {
  const { paths, keep } = request;
  const skip = (why: string) => ({ pruned: [], keptRunning: [], pruneSkipped: why });
  const commands = yield* Effect.result(processCommands());
  if (commands._tag === "Failure") {
    return skip(`the running processes could not be listed: ${commands.failure}`);
  }
  const roots = yield* Effect.result(attachedTuiRoots(request.env));
  if (roots._tag === "Failure") return skip(roots.failure);
  return yield* sync("removing old builds", () => {
    const installed = installedBuilds(paths);
    const inUse = [...commands.success, ...roots.success];
    const keptRunning = buildsInUse(paths, installed, inUse).filter((id) => !kept.includes(id));
    const keeps = [...kept, ...keptRunning];
    const pruned = installed
      .filter((id) => !keeps.includes(id))
      .slice(Math.max(0, keep - keeps.length));
    for (const id of pruned) NodeFS.rmSync(versionDir(paths, id), { recursive: true, force: true });
    return { pruned, keptRunning, pruneSkipped: undefined };
  });
});

/**
 * Restart as the human. Keep the shell's directories and Daemon idle timeout, dropping its
 * Thread and hook credentials and any pinned build.
 */
export const restartEnv = (env: UpgradeRequest["env"]): Record<string, string> =>
  Object.fromEntries(
    Object.entries(plainEnv(env)).filter(
      ([key]) =>
        !key.startsWith("REGENT_") ||
        key === "REGENT_STATE_DIR" ||
        key === "REGENT_CONFIG_DIR" ||
        key === "REGENT_INSTALL_DIR" ||
        key === "REGENT_DAEMON_IDLE_SECONDS",
    ),
  );

/**
 * Runs the live build's `regent daemon restart --json` as a process of its own, which outlives
 * this one, and waits for it. Its stdout goes to the install's `restart.json` and its stderr to
 * `restart.log`, which the agent whose turn it cut reads when its turn is continued.
 */
const restartDaemon = (
  request: UpgradeRequest,
  live: LiveInstall,
  downgrade: boolean,
  started: (pid: number) => void,
) =>
  Effect.callback<RestartReport, UpgradeFailed>((resume) => {
    const { restartLog, restartReport: json } = request.paths;
    let stdout: number;
    let stderr: number;
    try {
      stdout = NodeFS.openSync(json, "w", 0o600);
      stderr = NodeFS.openSync(restartLog, "w", 0o600);
    } catch (error) {
      resume(Effect.fail(new UpgradeFailed({ reason: `opening ${restartLog}: ${String(error)}` })));
      return;
    }
    const child = NodeChildProcess.spawn(
      runtimeFor(live.root),
      [
        cliEntry(live.root),
        "daemon",
        "restart",
        // Only to an older build: a build from before #555 does not know the flag.
        ...(downgrade ? ["--downgrade"] : []),
        "--json",
      ],
      { detached: true, stdio: ["ignore", stdout, stderr], env: restartEnv(request.env) },
    );
    NodeFS.closeSync(stdout);
    NodeFS.closeSync(stderr);
    if (child.pid !== undefined) started(child.pid);
    child.once("error", (error) =>
      resume(
        Effect.fail(new UpgradeFailed({ reason: `the restart did not run: ${error.message}` })),
      ),
    );
    child.once("exit", (code, signal) => {
      const exit = code ?? (signal === null ? 1 : 128);
      const text = NodeFS.readFileSync(json, "utf8").trim();
      try {
        resume(Effect.succeed({ _tag: "Reported", code: exit, report: JSON.parse(text) }));
      } catch {
        const log = NodeFS.readFileSync(restartLog, "utf8").trim();
        resume(
          Effect.succeed({ _tag: "Failed", code: exit, detail: log || text || `exit ${exit}` }),
        );
      }
    });
  });

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** The pids a lock names. */
const lockHolders = (lock: string): ReadonlyArray<number> =>
  NodeFS.readFileSync(lock, "utf8")
    .split(/\s+/)
    .map(Number)
    .filter((pid) => Number.isInteger(pid) && pid > 0);

/**
 * One upgrade at a time: a second would race the first's switch and prune. The lock holds the
 * upgrade's pid, and its detached restart's once that runs, so a lock whose processes have all
 * died is taken over, and one whose restart outlives its upgrade is not.
 */
const takeLock = (lock: string) =>
  Effect.suspend(() => {
    const write = () => NodeFS.writeFileSync(lock, `${process.pid}\n`, { flag: "wx" });
    try {
      write();
      return Effect.void;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        return Effect.fail(new UpgradeFailed({ reason: `taking ${lock}: ${String(error)}` }));
      }
    }
    const holder = lockHolders(lock).find(alive);
    if (holder !== undefined) {
      return Effect.fail(
        new UpgradeFailed({ reason: `another upgrade (pid ${holder}) is running; wait for it.` }),
      );
    }
    return sync(`taking ${lock}`, () => {
      NodeFS.rmSync(lock, { force: true });
      write();
    });
  });

/**
 * Whether the restart refused before it stopped anything, so the daemon still runs the build it
 * ran: `regent daemon restart --json` reported an error rather than its outcome.
 */
const refused = (restart: RestartReport): boolean =>
  restart._tag === "Reported" &&
  typeof restart.report === "object" &&
  restart.report !== null &&
  "error" in restart.report;

/** Upgrades the managed install to `request.ref`, and restarts the daemon onto it. */
export const upgrade = Effect.fn("upgrade")(function* (request: UpgradeRequest) {
  const { paths } = request;
  const run = request.run ?? processRun(request.env);
  yield* sync("creating the install directory", () =>
    NodeFS.mkdirSync(paths.home, { recursive: true }),
  );
  let restartPid: number | undefined;
  yield* Effect.acquireRelease(takeLock(paths.lock), () =>
    Effect.sync(() => {
      // A restart that outlives this upgrade keeps the lock until it ends.
      if (restartPid !== undefined && alive(restartPid)) {
        NodeFS.writeFileSync(paths.lock, `${restartPid}\n`);
      } else NodeFS.rmSync(paths.lock, { force: true });
    }),
  );
  const from = readLiveInstall(paths);
  const commit = yield* resolveCommit(request, run);
  const id = commit.slice(0, 12);
  const built = !isInstalled(paths, id);
  if (built) yield* install(request, run, commit, id);
  else yield* request.progress(`${id} is installed already; switching to it.`);
  yield* makeLive(paths, id);
  const to = readLiveInstall(paths);
  if (to === undefined) {
    return yield* new UpgradeFailed({
      reason: `${paths.current} does not resolve after the switch.`,
    });
  }
  const kept = from === undefined || from.id === id ? [id] : [id, from.id];
  if (!request.restart) {
    const pruned = yield* prune(request, kept);
    return {
      from,
      to,
      commit,
      built,
      ...pruned,
      restart: undefined,
      reverted: false,
    } satisfies UpgradeResult;
  }
  yield* request.progress(
    `Restarting the daemon onto ${id}. If that cuts your turn, read ${paths.restartReport} when it continues.`,
  );
  const restart = yield* restartDaemon(
    request,
    to,
    from !== undefined && orderBuilds(to.build, from.build) === "older",
    (pid) => {
      restartPid = pid;
      NodeFS.writeFileSync(paths.lock, `${process.pid}\n${pid}\n`);
    },
  );
  // A refused restart left the daemon on the build it ran: put `current` back, so the CLI and
  // Claude's plugin match it, and keep every build.
  if (refused(restart) && from !== undefined && from.id !== id) {
    yield* makeLive(paths, from.id);
    return {
      from,
      to,
      commit,
      built,
      pruned: [],
      keptRunning: [],
      pruneSkipped: undefined,
      restart,
      reverted: true,
    } satisfies UpgradeResult;
  }
  const pruned = yield* prune(request, kept);
  return {
    from,
    to,
    commit,
    built,
    ...pruned,
    restart,
    reverted: false,
  } satisfies UpgradeResult;
}, Effect.scoped);
