/**
 * Which build of regent a process runs, so a CLI can tell an older Daemon from a newer one (#25).
 *
 * In a git checkout the build is `<short hash>@<committer timestamp of HEAD>`. The timestamp
 * changes on every merge and orders builds, so a worktree on an older base never counts as
 * newer than the Daemon. An installed package's build is the version `vp run build:package`
 * stamped into its package.json (#399): a release's, or for a build given none, a local build's
 * (`localVersion`), which orders below every release. Installs order by version, as t3code's
 * installed services do (`compareExactServiceVersions`, `apps/server/src/cloud/serviceProtocol.ts:209`).
 * A commit build and a version do not order: neither can be proved older.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Read once at module load, synchronously, before any Effect runs.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as DateTime from "effect/DateTime";

const COMMIT_BUILD = /^([0-9a-f]+)@(\d+)$/;
const IDENTIFIER = /(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)/.source;
/** A semver version (semver.org's grammar): core, prerelease, and build metadata. */
const VERSION = new RegExp(
  `^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-(${IDENTIFIER}(?:\\.${IDENTIFIER})*))?(?:\\+([0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*))?$`,
);
/** A local build's version: this, then its checkout's commit time and hash if it had one. */
const LOCAL = "0.0.0-local";
const LOCAL_VERSION = /^0\.0\.0-local(?:\.(\d+)\+([0-9a-f]+))?$/;

/** The build of a package with no readable version. Unordered against every build. */
const UNKNOWN_BUILD = "unknown";

/**
 * The build of the regent at `root`: its commit build when `root` is the root of a git checkout,
 * else its package.json's version. Only the checkout's own root counts, so an install inside
 * some other repository never takes that repository's HEAD.
 */
export const readBuild = (root: string): string => readCommitBuild(root) ?? readVersion(root);

/** The commit build of the checkout at `root`, or undefined outside one or if git cannot answer. */
export const readCommitBuild = (root: string): string | undefined => {
  if (!NodeFS.existsSync(NodePath.join(root, ".git"))) return undefined;
  try {
    // Without the caller's GIT_* variables, which would point git at another repository.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
    );
    const build = NodeChildProcess.execFileSync(
      "git",
      ["-C", root, "log", "-1", "--format=%h@%ct"],
      { encoding: "utf8", env, stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 },
    ).trim();
    return COMMIT_BUILD.test(build) ? build : undefined;
  } catch {
    return undefined;
  }
};

const readVersion = (root: string): string => {
  try {
    const manifest: unknown = JSON.parse(
      NodeFS.readFileSync(NodePath.join(root, "package.json"), "utf8"),
    );
    const version =
      typeof manifest === "object" && manifest !== null && "version" in manifest
        ? manifest.version
        : undefined;
    return typeof version === "string" ? version : UNKNOWN_BUILD;
  } catch {
    return UNKNOWN_BUILD;
  }
};

const isLocal = (version: string) => version === LOCAL || version.startsWith(`${LOCAL}.`);

/** Whether `version` is a semver version a release can carry: not a local build's. */
export const isReleaseVersion = (version: string): boolean =>
  VERSION.test(version) && !isLocal(version);

/**
 * The version of a build given none, from the commit build of the checkout it was built in. It
 * orders below every release, and two local builds order by commit time.
 */
export const localVersion = (commitBuild: string | undefined): string => {
  const commit = commitBuild === undefined ? null : COMMIT_BUILD.exec(commitBuild);
  return commit === null ? LOCAL : `${LOCAL}.${commit[2]}+${commit[1]}`;
};

/** How build `a` stands to build `b`. */
export type BuildOrder = "older" | "same" | "newer" | "unordered";

const orderOf = (difference: number): BuildOrder =>
  difference < 0 ? "older" : difference > 0 ? "newer" : "same";

/** semver.org's precedence of two prerelease identifiers. */
const compareIdentifiers = (a: string, b: string): number => {
  const numericA = /^\d+$/.test(a);
  const numericB = /^\d+$/.test(b);
  if (numericA && numericB) return Number(a) - Number(b);
  if (numericA !== numericB) return numericA ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
};

/** semver.org's precedence: core, then a prerelease below its release. Build metadata does not count. */
const compareVersions = (a: RegExpExecArray, b: RegExpExecArray): number => {
  for (let index = 1; index <= 3; index++) {
    const difference = Number(a[index]) - Number(b[index]);
    if (difference !== 0) return difference;
  }
  const preA = a[4]?.split(".") ?? [];
  const preB = b[4]?.split(".") ?? [];
  if (preA.length === 0 || preB.length === 0) return preB.length - preA.length;
  for (let index = 0; index < Math.min(preA.length, preB.length); index++) {
    const difference = compareIdentifiers(preA[index]!, preB[index]!);
    if (difference !== 0) return difference;
  }
  return preA.length - preB.length;
};

/**
 * Orders two builds. Commit builds order by committer timestamp, and versions by semver
 * precedence, except that a local build is older than every release. A commit build and a version, anything
 * that does not parse, and two different builds of equal rank are unordered: the CLI never
 * restarts a Daemon it cannot prove older.
 */
export const orderBuilds = (a: string, b: string): BuildOrder => {
  if (a === b) return "same";
  const commitA = COMMIT_BUILD.exec(a);
  const commitB = COMMIT_BUILD.exec(b);
  const versionA = VERSION.exec(a);
  const versionB = VERSION.exec(b);
  const order =
    commitA !== null && commitB !== null
      ? orderOf(Number(commitA[2]) - Number(commitB[2]))
      : versionA !== null && versionB !== null
        ? isLocal(a) === isLocal(b)
          ? orderOf(compareVersions(versionA, versionB))
          : isLocal(a)
            ? "older"
            : "newer"
        : "unordered";
  return order === "same" ? "unordered" : order;
};

const committedAt = (seconds: string) =>
  DateTime.formatIso(DateTime.makeUnsafe(Number(seconds) * 1_000)).replace(/\.000Z$/, "Z");

/** A build for people: a commit build's hash and time, marking a local build, or a release's version. */
export const describeBuild = (build: string): string => {
  const commit = COMMIT_BUILD.exec(build);
  if (commit !== null) return `${commit[1]} (committed ${committedAt(commit[2]!)})`;
  const local = LOCAL_VERSION.exec(build);
  if (local === null) return build;
  return local[1] === undefined
    ? "local build"
    : `local build ${local[2]} (committed ${committedAt(local[1])})`;
};
