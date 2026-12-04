/**
 * The managed install (#555): regent built from a known commit, kept apart from any checkout, and
 * changed only by `regent upgrade`. Its home holds each build side by side, and one `current`
 * link names the live one. The CLI on PATH and Claude's regent marketplace both go through
 * `current`, so switching it moves them together, and a running daemon keeps the build it started
 * from: Node resolves the link, so its `REGENT_ROOT` is the build's own directory.
 *
 * Follows t3code's pinned runtime (`apps/server/src/cloud/pinnedRuntime.ts:53-69, 511-636`,
 * commit 73c1866): one directory per version, installed into a staging directory and renamed into
 * place once a sentinel file marks it complete. Deviations:
 * - The active pointer is a symlink, not t3code's launcher script (`:738-837`), because Claude
 *   reads a marketplace from a directory. t3code left symlinks so argv0 names the real binary; a
 *   Node entry resolves its real path itself.
 * - A build is an npm prefix with the package under `lib/node_modules/regent`, as `npm i -g`
 *   installs a release, so it runs exactly as `scripts/smoke-package.sh` tests it.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Reads a few links and files synchronously, as `regentFiles.ts` and doctor do.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { readBuild } from "../buildIdentity.ts";

/** Where the managed install lives: `REGENT_INSTALL_DIR`, else `$XDG_DATA_HOME/regent`. */
export const defaultInstallDir = (
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): string =>
  env["REGENT_INSTALL_DIR"] ||
  NodePath.join(env["XDG_DATA_HOME"] || NodePath.join(home, ".local", "share"), "regent");

export interface InstallPaths {
  readonly home: string;
  /** One directory per build, named by its commit. */
  readonly versions: string;
  /** The link to the live build's package root, which the CLI and Claude's marketplace name. */
  readonly current: string;
  /** A bare clone that builds are checked out from. */
  readonly source: string;
  /** The last upgrade's `regent daemon restart --json` report, which its detached run writes. */
  readonly restartReport: string;
  /** That restart's stderr. */
  readonly restartLog: string;
  /** Held by the upgrade that runs: the pid of its process. */
  readonly lock: string;
}

export const installPaths = (home: string): InstallPaths => ({
  home,
  versions: NodePath.join(home, "versions"),
  current: NodePath.join(home, "current"),
  source: NodePath.join(home, "source.git"),
  restartReport: NodePath.join(home, "restart.json"),
  restartLog: NodePath.join(home, "restart.log"),
  lock: NodePath.join(home, "upgrade.lock"),
});

/** The file that marks a build's directory complete: only a finished install writes it. */
export const SENTINEL = ".install-complete";

/** A build's directory, an npm prefix. */
export const versionDir = (paths: InstallPaths, id: string): string =>
  NodePath.join(paths.versions, id);

/** The package root inside a build's directory, which `current` links to. */
export const packageRoot = (prefix: string): string =>
  NodePath.join(prefix, "lib", "node_modules", "regent");

/** A build's CLI. */
export const cliEntry = (root: string): string => NodePath.join(root, "bin", "regent.js");

/** Whether the build `id` is installed and complete. */
export const isInstalled = (paths: InstallPaths, id: string): boolean =>
  NodeFS.existsSync(NodePath.join(versionDir(paths, id), SENTINEL));

export interface LiveInstall {
  /** The `current` link. */
  readonly link: string;
  /** Its target's real path: the package root a process started through it runs from. */
  readonly root: string;
  /** The build's directory name, its commit. */
  readonly id: string;
  /** Its stamped version (`buildIdentity.ts`), which names its commit. */
  readonly build: string;
}

/** The live build, or undefined when there is no managed install. */
export const readLiveInstall = (paths: InstallPaths): LiveInstall | undefined => {
  let root: string;
  try {
    root = NodeFS.realpathSync(paths.current);
  } catch {
    return undefined;
  }
  const versions = (() => {
    try {
      return NodeFS.realpathSync(paths.versions);
    } catch {
      return paths.versions;
    }
  })();
  const id = NodePath.relative(versions, root).split(NodePath.sep)[0] ?? "";
  return { link: paths.current, root, id, build: readBuild(root) };
};

/** The complete builds, newest first by when each was installed. */
export const installedBuilds = (paths: InstallPaths): ReadonlyArray<string> => {
  let names: Array<string>;
  try {
    names = NodeFS.readdirSync(paths.versions);
  } catch {
    return [];
  }
  return names
    .filter((name) => !name.startsWith(".") && isInstalled(paths, name))
    .map((name) => ({
      name,
      at: NodeFS.statSync(NodePath.join(versionDir(paths, name), SENTINEL)).mtimeMs,
    }))
    .toSorted((a, b) => b.at - a.at)
    .map(({ name }) => name);
};

/**
 * The installed builds a running process still runs from (#583), read off the process table's
 * command lines: the daemon, and each adapter a daemon launched, start from a build's real
 * directory, as `REGENT_ROOT` resolves it, so a long-attached TUI's channel server names the build
 * whose daemon launched it. A command line that names a build only through `current` is not
 * counted; the live build is kept anyway.
 */
export const buildsInUse = (
  paths: InstallPaths,
  commands: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const installed = installedBuilds(paths);
  const roots = [paths.versions];
  try {
    roots.push(NodeFS.realpathSync(paths.versions));
  } catch {
    // No builds directory: nothing is installed, so nothing is in use.
  }
  return installed.filter((id) =>
    roots.some((root) => {
      const dir = `${NodePath.join(root, id)}${NodePath.sep}`;
      return commands.some((command) => command.includes(dir));
    }),
  );
};
