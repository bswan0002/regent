/**
 * A newer CLI restarting a real Daemon process from an older build (#25). The older build is a
 * clone of this checkout's HEAD with one empty commit dated an hour earlier, so it runs the
 * committed code under an older build identity, from its own directory, as a second checkout
 * would. Skipped outside a git checkout, where every build is the package version.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Builds a second checkout and runs real CLI and Daemon processes.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { BUILD_VERSION } from "../src/protocol.ts";
import { daemonsFor, isAlive, runCli } from "./cliProcess.ts";

const REPO = NodePath.resolve(import.meta.dirname, "..");
const inCheckout = NodeFS.existsSync(NodePath.join(REPO, ".git"));

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const tempDir = (prefix: string) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  cleanups.push(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/** Git without this process's GIT_* variables, which a hook may set. */
const git = (dir: string, args: ReadonlyArray<string>, env: Record<string, string> = {}) =>
  NodeChildProcess.execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
      ...env,
    },
  }).trim();

/** A checkout of HEAD whose build is an hour older than this one's. Returns its CLI. */
const olderCheckout = () => {
  const dir = NodePath.join(tempDir("rg-old-"), "regent");
  const head = git(REPO, ["rev-parse", "HEAD"]);
  const headTime = Number(git(REPO, ["log", "-1", "--format=%ct"]));
  git(REPO, ["clone", "-q", "--shared", "--no-checkout", REPO, dir]);
  git(dir, ["checkout", "-q", "--detach", head]);
  const date = `@${headTime - 3_600} +0000`;
  git(dir, ["commit", "-q", "--allow-empty", "-m", "older build"], {
    GIT_AUTHOR_NAME: "regent test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "regent test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_DATE: date,
  });
  NodeFS.symlinkSync(NodePath.join(REPO, "node_modules"), NodePath.join(dir, "node_modules"));
  return NodePath.join(dir, "bin", "regent.ts");
};

/** A state directory whose Daemons are stopped, and killed if they will not stop, after the test. */
const stateDir = () => {
  const dir = tempDir("rg-");
  cleanups.push(() => {
    for (const pid of daemonsFor(dir)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  });
  return dir;
};

interface Status {
  readonly pid: number;
  readonly build: string;
}

describe.skipIf(!inCheckout)("a newer CLI against a Daemon process from an older build", () => {
  it("stops the older idle Daemon, starts its own, and completes the command", async () => {
    const env = { REGENT_STATE_DIR: stateDir() };
    const oldCli = olderCheckout();

    const oldRun = await runCli(["daemon", "status", "--json"], env, undefined, oldCli);
    expect(oldRun.stderr).toBe("");
    const old = JSON.parse(oldRun.stdout) as Status;
    expect(old.build).not.toBe(BUILD_VERSION);
    expect(old.build).toMatch(/^[0-9a-f]+@\d+$/);

    const newRun = await runCli(["daemon", "status", "--json"], env);
    expect(newRun.stderr).toBe("");
    expect(newRun.code).toBe(0);
    const current = JSON.parse(newRun.stdout) as Status;
    expect(current.build).toBe(BUILD_VERSION);
    expect(current.pid).not.toBe(old.pid);
    expect(isAlive(old.pid)).toBe(false);
    expect(daemonsFor(env.REGENT_STATE_DIR)).toEqual([current.pid]);

    // The older CLI leaves the newer Daemon alone and still talks to it.
    const olderAgain = await runCli(["daemon", "status", "--json"], env, undefined, oldCli);
    expect(JSON.parse(olderAgain.stdout)).toMatchObject({ pid: current.pid, build: BUILD_VERSION });

    const stopped = await runCli(["daemon", "stop", "--json"], env);
    expect(JSON.parse(stopped.stdout)).toEqual({ stopped: true, pid: current.pid, via: "request" });
    expect(daemonsFor(env.REGENT_STATE_DIR)).toEqual([]);
  });

  // A live suite outlasts commits to its checkout: a later CLI would count as newer, and a busy
  // Daemon refuses a newer CLI's every command (#193).
  it("leaves a Daemon from an older checkout alone when REGENT_BUILD pins both to one build", async () => {
    const env = { REGENT_STATE_DIR: stateDir(), REGENT_BUILD: "pinned" };
    const oldCli = olderCheckout();
    const old = JSON.parse(
      (await runCli(["daemon", "status", "--json"], env, undefined, oldCli)).stdout,
    ) as Status;
    expect(old.build).toBe("pinned");

    const newRun = await runCli(["daemon", "status", "--json"], env);
    expect(newRun.stderr).toBe("");
    expect(JSON.parse(newRun.stdout)).toMatchObject({ pid: old.pid, build: "pinned" });

    await runCli(["daemon", "stop"], env);
  });

  it("stops an older Daemon with `daemon stop`", async () => {
    const env = { REGENT_STATE_DIR: stateDir() };
    const oldCli = olderCheckout();
    const old = JSON.parse(
      (await runCli(["daemon", "status", "--json"], env, undefined, oldCli)).stdout,
    ) as Status;

    const stopped = await runCli(["daemon", "stop", "--json"], env);

    expect(stopped.code).toBe(0);
    expect(JSON.parse(stopped.stdout)).toEqual({ stopped: true, pid: old.pid, via: "request" });
    expect(isAlive(old.pid)).toBe(false);
    expect(daemonsFor(env.REGENT_STATE_DIR)).toEqual([]);
  });
});

describe("a pinned build", () => {
  it("passes a pinned build on to the Attach wrapper a Layout runs", async () => {
    const config = tempDir("rgc-");
    NodeFS.mkdirSync(NodePath.join(config, "projects"));
    NodeFS.writeFileSync(
      NodePath.join(config, "projects", "demo.toml"),
      `root = "${tempDir("rgp-")}"\n[defaults]\nharness = "codex"\nmodel = "gpt-5"\n`,
    );
    const env = { REGENT_STATE_DIR: stateDir(), REGENT_CONFIG_DIR: config, REGENT_BUILD: "pinned" };
    await runCli(["new", "--project", "demo", "--name", "one", "--json"], env);
    const dryRun = await runCli(["attach", "demo/one", "--dry-run", "--json"], env);
    expect(JSON.parse(dryRun.stdout).request.command).toContain("REGENT_BUILD=pinned");

    await runCli(["daemon", "stop"], env);
  });
});
