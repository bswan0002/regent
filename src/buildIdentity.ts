/**
 * Which build of regent a process runs, so a CLI can tell an older Daemon from a newer one (#25).
 *
 * In a git checkout the build is `<short hash>@<committer timestamp of HEAD>`. The timestamp
 * changes on every merge and orders builds, so a worktree on an older base never counts as
 * newer than the Daemon. Outside a checkout it is package.json's version.
 * Deviation from t3code, which orders installed services by package version
 * (`compareExactServiceVersions`, `apps/server/src/cloud/serviceProtocol.ts:209`): regent runs
 * from its checkout and does not bump its version on merge.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Read once at module load, synchronously, before any Effect runs.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as DateTime from "effect/DateTime";

const COMMIT_BUILD = /^([0-9a-f]+)@(\d+)$/;
const SEMVER_BUILD = /^(\d+)\.(\d+)\.(\d+)/;

/**
 * The build of the checkout at `repoDir`, or `fallback` when `repoDir` is not the root of a git
 * checkout or git cannot answer. Only the checkout's own root counts, so an install inside some
 * other repository never takes that repository's HEAD.
 */
export const readBuild = (repoDir: string, fallback: string): string => {
  if (!NodeFS.existsSync(NodePath.join(repoDir, ".git"))) return fallback;
  try {
    // Without the caller's GIT_* variables, which would point git at another repository.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
    );
    const build = NodeChildProcess.execFileSync(
      "git",
      ["-C", repoDir, "log", "-1", "--format=%h@%ct"],
      { encoding: "utf8", env, stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 },
    ).trim();
    return COMMIT_BUILD.test(build) ? build : fallback;
  } catch {
    return fallback;
  }
};

/**
 * Orders two builds: negative when `a` is older. Commit builds order by committer timestamp,
 * and versions by `major.minor.patch`. A commit build and a version, or anything that does not
 * parse, are unordered and compare as 0, so the CLI never restarts a Daemon it cannot prove older.
 */
export const compareBuilds = (a: string, b: string): number => {
  const commitA = COMMIT_BUILD.exec(a);
  const commitB = COMMIT_BUILD.exec(b);
  if (commitA !== null && commitB !== null) return Number(commitA[2]) - Number(commitB[2]);
  const semverA = SEMVER_BUILD.exec(a);
  const semverB = SEMVER_BUILD.exec(b);
  if (semverA === null || semverB === null) return 0;
  for (let index = 1; index <= 3; index++) {
    const difference = Number(semverA[index]) - Number(semverB[index]);
    if (difference !== 0) return difference;
  }
  return 0;
};

/** A build for people: `a25b878 (committed 2026-11-30T20:00:00Z)`, or the version as is. */
export const describeBuild = (build: string): string => {
  const commit = COMMIT_BUILD.exec(build);
  if (commit === null) return build;
  const committed = DateTime.formatIso(DateTime.makeUnsafe(Number(commit[2]) * 1_000)).replace(
    /\.000Z$/,
    "Z",
  );
  return `${commit[1]} (committed ${committed})`;
};
