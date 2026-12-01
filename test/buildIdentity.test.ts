/**
 * The build identity a CLI compares with the Daemon's (#25): the checkout's HEAD commit time, so
 * every merge makes a newer build and an older worktree never counts as newer.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Builds real git checkouts in temp directories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { compareBuilds, describeBuild, readBuild } from "../src/buildIdentity.ts";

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

describe("readBuild", () => {
  it("is the short hash and committer time of the checkout's HEAD", () => {
    const { dir, hash } = checkout(1_700_000_000);
    expect(readBuild(dir, "0.0.0")).toBe(`${hash}@1700000000`);
  });

  it("falls back to the package version outside a checkout, even inside another one", () => {
    expect(readBuild(tempDir(), "0.0.0")).toBe("0.0.0");
    const { dir } = checkout(1_700_000_000);
    const nested = NodePath.join(dir, "node_modules", "regent");
    NodeFS.mkdirSync(nested, { recursive: true });
    expect(readBuild(nested, "0.0.0")).toBe("0.0.0");
  });
});

describe("compareBuilds", () => {
  it("orders commit builds by commit time, so a later merge is newer", () => {
    const older = readBuild(checkout(1_700_000_000).dir, "0.0.0");
    const newer = readBuild(checkout(1_700_000_100).dir, "0.0.0");
    expect(compareBuilds(older, newer)).toBeLessThan(0);
    expect(compareBuilds(newer, older)).toBeGreaterThan(0);
    expect(compareBuilds(newer, newer)).toBe(0);
  });

  it("orders package versions, and leaves a commit build and a version unordered", () => {
    expect(compareBuilds("0.1.0", "0.2.0")).toBeLessThan(0);
    expect(compareBuilds("0.0.0", "abc1234@1700000000")).toBe(0);
    expect(compareBuilds("abc1234@1700000000", "not a build")).toBe(0);
  });
});

it("describes a commit build by its hash and commit time", () => {
  expect(describeBuild("abc1234@1700000000")).toBe("abc1234 (committed 2023-11-14T22:13:20Z)");
  expect(describeBuild("0.0.0")).toBe("0.0.0");
});
