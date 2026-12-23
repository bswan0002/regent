/**
 * A newer CLI restarting a real daemon process from an older build (#25). The older build is a
 * clone of this checkout's HEAD with one empty commit dated an hour earlier, so it runs the
 * committed code under an older build identity, from its own directory, as a second checkout
 * would. Skipped outside a git checkout, where every build is the package version.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Builds a second checkout and runs real CLI and daemon processes.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vite-plus/test";
import { describeBuild } from "../src/buildIdentity.ts";
import { BUILD_VERSION } from "../src/protocol.ts";
import { entryFile } from "../src/regentFiles.ts";
import { daemonsFor, isAlive, killDaemonsIn, runCli, RUNS_CHECKOUT } from "./cliProcess.ts";

const REPO = NodePath.resolve(import.meta.dirname, "..");
const inCheckout = NodeFS.existsSync(NodePath.join(REPO, ".git"));

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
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

/** A checkout of HEAD in `parent` whose build is an hour older than this one's. Returns its CLI. */
const olderCheckout = (parent: string) => {
  const dir = NodePath.join(parent, "regent");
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
  return entryFile("cli", dir);
};

/** A state directory whose daemons are killed after the test. */
const stateDir = () => {
  const dir = tempDir("rg-");
  cleanups.push(() => killDaemonsIn(dir));
  return dir;
};

interface Status {
  readonly pid: number;
  readonly build: string;
}

interface ShownThread {
  readonly turnState: string;
  readonly recentTurns: ReadonlyArray<unknown>;
}

/** Each check runs a CLI process, so it gets a second or so. */
const POLL = { timeout: 15_000, interval: 200 };

/** The prompts the fake pi took, from the complete lines of its log. */
const promptsIn = (log: string) =>
  (NodeFS.existsSync(log) ? NodeFS.readFileSync(log, "utf8") : "")
    .split("\n")
    .slice(0, -1)
    .flatMap((line) => {
      const command = (JSON.parse(line) as { command?: { type: string; message: string } }).command;
      return command?.type === "prompt" ? [command.message] : [];
    });

/** Resolves with the fake pi's prompts once it has taken `count`, watching its log's directory. */
const untilPrompts = (log: string, count: number, signal: AbortSignal) =>
  new Promise<Array<string>>((resolve, reject) => {
    const watcher = NodeFS.watch(NodePath.dirname(log), { signal });
    const check = () => {
      const prompts = promptsIn(log);
      if (prompts.length < count) return;
      watcher.close();
      resolve(prompts);
    };
    watcher.on("change", check);
    watcher.on("error", reject);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    check();
  });

/**
 * A config directory with one pi project, `demo`, and a PATH whose `pi` is the scripted fake
 * (`fixtures/fake-pi.ts`), whose run of a Message ending in `hang` lasts until it is aborted.
 */
const fakePiProject = () => {
  const config = tempDir("rgc-");
  NodeFS.mkdirSync(NodePath.join(config, "projects"));
  NodeFS.writeFileSync(
    NodePath.join(config, "projects", "demo.toml"),
    `root = "${tempDir("rgp-")}"\n[defaults]\nharness = "pi"\nmodel = "fake/model"\n`,
  );
  const bin = tempDir("rgb-");
  const pi = NodePath.join(bin, "pi");
  NodeFS.writeFileSync(
    pi,
    `#!/bin/sh\nexec "${process.execPath}" "${NodePath.join(import.meta.dirname, "fixtures", "fake-pi.ts")}" "$@"\n`,
  );
  NodeFS.chmodSync(pi, 0o755);
  return {
    REGENT_CONFIG_DIR: config,
    PATH: `${bin}:${process.env["PATH"] ?? ""}`,
    // A login shell that prints no PATH, so a real `pi` on the user's never comes before the fake.
    SHELL: "/usr/bin/true",
    FAKE_PI_LOG: NodePath.join(bin, "pi.log"),
  };
};

describe.skipIf(!inCheckout)("a newer CLI against a daemon process from an older build", () => {
  // One older checkout serves every case, set up within the hook's own time limit.
  let oldCli = "";
  beforeAll(() => {
    const parent = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rg-old-"));
    oldCli = olderCheckout(parent);
    return () => NodeFS.rmSync(parent, { recursive: true, force: true });
  });

  // A package's version does not order against a checkout's commit.
  it.skipIf(!RUNS_CHECKOUT)(
    "stops the older idle daemon, starts its own, and completes the command",
    async () => {
      const env = { REGENT_STATE_DIR: stateDir() };

      const oldRun = await runCli(["daemon", "status", "--json"], env, undefined, { bin: oldCli });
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

      // The older CLI leaves the newer daemon alone and still talks to it.
      const olderAgain = await runCli(["daemon", "status", "--json"], env, undefined, {
        bin: oldCli,
      });
      expect(JSON.parse(olderAgain.stdout)).toMatchObject({
        pid: current.pid,
        build: BUILD_VERSION,
      });

      const stopped = await runCli(["daemon", "stop", "--json"], env);
      expect(JSON.parse(stopped.stdout)).toEqual({
        stopped: true,
        pid: current.pid,
        via: "request",
        unsettled: [],
      });
      expect(daemonsFor(env.REGENT_STATE_DIR)).toEqual([]);
    },
  );

  // After a `git pull`, every CLI is newer than a daemon whose agents keep working (#210).
  // A package's version does not order against a checkout's commit.
  it.skipIf(!RUNS_CHECKOUT)(
    "uses a busy older daemon on the same protocol, and `daemon restart` moves it to this build",
    async ({ signal }) => {
      const env = { ...fakePiProject(), REGENT_STATE_DIR: stateDir() };
      const cli = (args: ReadonlyArray<string>, bin?: string) =>
        runCli(args, env, undefined, { ...(bin === undefined ? {} : { bin }), signal });
      // The Message's delivery commits with the command, so the Thread is busy once it answers.
      const created = await cli(
        ["create", "--project", "demo", "--name", "one", "--json", "hang"],
        oldCli,
      );
      expect(created.code).toBe(0);
      // pi has the prompt, so the restart cuts a turn pi started.
      await untilPrompts(env.FAKE_PI_LOG, 1, signal);
      const [oldPid] = daemonsFor(env.REGENT_STATE_DIR);

      const shown = await cli(["show", "demo:one", "--json"]);
      expect(shown.code).toBe(0);
      expect(JSON.parse(shown.stdout)).toMatchObject({ name: "one", turnState: "working" });
      expect(shown.stderr).toMatch(
        /^regent: the daemon runs an older build \([0-9a-f]+ \(committed [^)]+\)\) than this CLI \([0-9a-f]+ \(committed [^)]+\)\) and did not restart, because 1 Thread has a headless turn in progress\. Run `regent daemon restart` to move it to the new build\.\n$/,
      );
      const sent = await cli(["send", "demo:one", "After the restart.", "--json"]);
      expect(sent.code).toBe(0);
      expect(daemonsFor(env.REGENT_STATE_DIR)).toEqual([oldPid]);

      const restarted = await cli(["daemon", "restart"]);

      expect(restarted.stderr).toBe("");
      expect(restarted.code).toBe(0);
      expect(restarted.stdout).toContain(
        `Restarting the Regent daemon (pid ${oldPid}) from version `,
      );
      expect(restarted.stdout).toContain(
        "Headless turns cut, which the new daemon continues: demo:one.",
      );
      const [, newPid] = /Regent daemon restarted: pid (\d+),/.exec(restarted.stdout) ?? [];
      expect(restarted.stdout).toContain(
        `Regent daemon restarted: pid ${newPid}, version ${describeBuild(BUILD_VERSION)}.`,
      );
      expect(isAlive(oldPid!)).toBe(false);
      expect(daemonsFor(env.REGENT_STATE_DIR)).toEqual([Number(newPid)]);
      // The new daemon continues the cut turn, for free, with the Message sent meanwhile.
      const prompts = await untilPrompts(env.FAKE_PI_LOG, 2, signal);
      expect(prompts).toHaveLength(2);
      expect(prompts[1]).toContain("Regent was restarted");
      expect(prompts[1]).toContain("After the restart.");
      await expect
        .poll(
          async () =>
            (JSON.parse((await cli(["show", "demo:one", "--json"])).stdout) as ShownThread)
              .recentTurns.length,
          POLL,
        )
        .toBe(2);
    },
  );

  // A live suite outlasts commits to its checkout: a later CLI would count as newer, and a busy
  // daemon refuses a newer CLI's every command (#193).
  it("leaves a daemon from an older checkout alone when REGENT_BUILD pins both to one build", async () => {
    const env = { REGENT_STATE_DIR: stateDir(), REGENT_BUILD: "pinned" };
    const old = JSON.parse(
      (await runCli(["daemon", "status", "--json"], env, undefined, { bin: oldCli })).stdout,
    ) as Status;
    expect(old.build).toBe("pinned");

    const newRun = await runCli(["daemon", "status", "--json"], env);
    expect(newRun.stderr).toBe("");
    expect(JSON.parse(newRun.stdout)).toMatchObject({ pid: old.pid, build: "pinned" });

    await runCli(["daemon", "stop"], env);
  });

  it("stops an older daemon with `daemon stop`", async () => {
    const env = { REGENT_STATE_DIR: stateDir() };
    const old = JSON.parse(
      (await runCli(["daemon", "status", "--json"], env, undefined, { bin: oldCli })).stdout,
    ) as Status;

    const stopped = await runCli(["daemon", "stop", "--json"], env);

    expect(stopped.code).toBe(0);
    expect(JSON.parse(stopped.stdout)).toEqual({
      stopped: true,
      pid: old.pid,
      via: "request",
      unsettled: [],
    });
    expect(isAlive(old.pid)).toBe(false);
    expect(daemonsFor(env.REGENT_STATE_DIR)).toEqual([]);
  });
});

describe("a pinned build", () => {
  it("passes a pinned build on to the attach wrapper a layout runs", async () => {
    const config = tempDir("rgc-");
    NodeFS.mkdirSync(NodePath.join(config, "projects"));
    NodeFS.writeFileSync(
      NodePath.join(config, "projects", "demo.toml"),
      `root = "${tempDir("rgp-")}"\n[defaults]\nharness = "codex"\nmodel = "gpt-5"\n`,
    );
    const env = { REGENT_STATE_DIR: stateDir(), REGENT_CONFIG_DIR: config, REGENT_BUILD: "pinned" };
    await runCli(["create", "--project", "demo", "--name", "one", "--json"], env);
    const dryRun = await runCli(["attach", "demo:one", "--dry-run", "--json"], env);
    expect(JSON.parse(dryRun.stdout).request.command).toContain("REGENT_BUILD=pinned");

    await runCli(["daemon", "stop"], env);
  });
});
