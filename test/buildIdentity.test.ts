/**
 * The build identity a CLI compares with the Daemon's (#25): the checkout's HEAD commit time, so
 * every merge makes a newer build and an older worktree never counts as newer; and outside a
 * checkout the version stamped into the package (#399).
 */
// @effect-diagnostics nodeBuiltinImport:off -- Builds real git checkouts in temp directories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  describeBuild,
  isReleaseVersion,
  localVersion,
  orderBuilds,
  readBuild,
  readCommitBuild,
} from "../src/buildIdentity.ts";

const dirs: Array<string> = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});
const tempDir = () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rg-build-"));
  dirs.push(dir);
  return dir;
};

/** A checkout whose HEAD was committed at `seconds` past the epoch. */
const checkout = (seconds: number) => {
  const dir = tempDir();
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: dir,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.invalid",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.invalid",
        GIT_AUTHOR_DATE: `@${seconds} +0000`,
        GIT_COMMITTER_DATE: `@${seconds} +0000`,
      },
    }).trim();
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "base");
  return { dir, hash: git("log", "-1", "--format=%h") };
};

/** A directory holding a package.json with `version`, as an installed regent's root does. */
const installed = (version: string, dir: string = tempDir()) => {
  NodeFS.writeFileSync(NodePath.join(dir, "package.json"), JSON.stringify({ version }));
  return dir;
};

describe("readBuild", () => {
  it("is the short hash and committer time of the checkout's HEAD", () => {
    const { dir, hash } = checkout(1_700_000_000);
    installed("0.0.0", dir);
    expect(readBuild(dir)).toBe(`${hash}@1700000000`);
    expect(readCommitBuild(dir)).toBe(`${hash}@1700000000`);
  });

  it("is the stamped package version outside a checkout, even inside another one", () => {
    expect(readBuild(installed("1.2.3"))).toBe("1.2.3");
    const { dir } = checkout(1_700_000_000);
    const nested = NodePath.join(dir, "node_modules", "regent");
    NodeFS.mkdirSync(nested, { recursive: true });
    expect(readBuild(installed("0.4.0", nested))).toBe("0.4.0");
    expect(readCommitBuild(nested)).toBeUndefined();
  });

  it("is unknown, and so unordered, without a readable version", () => {
    expect(readBuild(tempDir())).toBe("unknown");
    expect(orderBuilds("unknown", "1.0.0")).toBe("unordered");
  });
});

describe("localVersion", () => {
  it("marks a build given no version as local, with its commit", () => {
    expect(localVersion("abc1234@1700000000")).toBe("0.0.0-local.1700000000+abc1234");
    expect(localVersion(undefined)).toBe("0.0.0-local");
  });
});

describe("orderBuilds", () => {
  it("orders commit builds by commit time, so a later merge is newer", () => {
    const older = readBuild(checkout(1_700_000_000).dir);
    const newer = readBuild(checkout(1_700_000_100).dir);
    expect(orderBuilds(older, newer)).toBe("older");
    expect(orderBuilds(newer, older)).toBe("newer");
    expect(orderBuilds(newer, newer)).toBe("same");
  });

  it("orders versions by semver precedence", () => {
    expect(orderBuilds("0.1.0", "0.2.0")).toBe("older");
    expect(orderBuilds("0.10.0", "0.9.0")).toBe("newer");
    expect(orderBuilds("1.0.0-rc.1", "1.0.0")).toBe("older");
    expect(orderBuilds("1.0.0-rc.2", "1.0.0-rc.10")).toBe("older");
    expect(orderBuilds("1.0.0-alpha", "1.0.0-alpha.1")).toBe("older");
    expect(orderBuilds("1.0.0-1", "1.0.0-alpha")).toBe("older");
    expect(orderBuilds("1.2.3", "1.2.3")).toBe("same");
  });

  it("orders a local build below every release, and local builds by commit time", () => {
    const local = localVersion("abc1234@1800000000");
    expect(orderBuilds(local, "0.0.1")).toBe("older");
    expect(orderBuilds(local, "0.1.0-rc.1")).toBe("older");
    expect(orderBuilds("0.0.1", local)).toBe("newer");
    expect(orderBuilds(localVersion(undefined), "0.0.1")).toBe("older");
    expect(orderBuilds(local, "0.0.0-alpha")).toBe("older");
    expect(orderBuilds(localVersion("abc1234@1700000000"), local)).toBe("older");
  });

  it("leaves a commit build and a version unordered, and two builds of one rank", () => {
    expect(orderBuilds("1.0.0", "abc1234@1700000000")).toBe("unordered");
    expect(orderBuilds("abc1234@1700000000", "0.0.0-local.1700000000+abc1234")).toBe("unordered");
    expect(orderBuilds("abc1234@1700000000", "def5678@1700000000")).toBe("unordered");
    expect(orderBuilds("0.0.0-local.1700000000+abc1234", "0.0.0-local.1700000000+def5678")).toBe(
      "unordered",
    );
    expect(orderBuilds("abc1234@1700000000", "not a build")).toBe("unordered");
  });
});

describe("isReleaseVersion", () => {
  it("takes semver versions that are not a local build's", () => {
    expect(isReleaseVersion("1.2.3")).toBe(true);
    expect(isReleaseVersion("1.2.3-rc.1+sha.abc")).toBe(true);
    expect(isReleaseVersion("0.0.0-localhost")).toBe(true);
    expect(isReleaseVersion("v1.2.3")).toBe(false);
    expect(isReleaseVersion("1.2")).toBe(false);
    expect(isReleaseVersion("01.2.3")).toBe(false);
    expect(isReleaseVersion("1.2.3-01")).toBe(false);
    expect(isReleaseVersion("0.0.0-local")).toBe(false);
    expect(isReleaseVersion(localVersion("abc1234@1700000000"))).toBe(false);
  });
});

it("describes a commit build by its hash and commit time, a local build as local, and a release as its version", () => {
  expect(describeBuild("abc1234@1700000000")).toBe("abc1234 (committed 2023-11-14T22:13:20Z)");
  expect(describeBuild("0.0.0-local.1700000000+abc1234")).toBe(
    "local build abc1234 (committed 2023-11-14T22:13:20Z)",
  );
  expect(describeBuild("0.0.0-local")).toBe("local build");
  expect(describeBuild("0.3.0")).toBe("0.3.0");
});
