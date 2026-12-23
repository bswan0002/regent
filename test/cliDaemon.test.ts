/**
 * `regent daemon`: starting, inspecting, and stopping a real daemon process. These spawn `bin/regent.ts`
 * against a temp state directory, so they cover the detached spawn, the lock race, and
 * the environment the daemon actually runs with.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Runs the real CLI and daemon as subprocesses against a temporary state directory.
// @effect-diagnostics globalDate:off -- Times a real daemon subprocess, which no TestClock reaches.
// @effect-diagnostics globalTimers:off -- Waits real time for a subprocess that must not appear.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { BUILD_VERSION } from "../src/protocol.ts";
import { daemonsFor, isAlive, runCli, RUNS_CHECKOUT } from "./cliProcess.ts";
import { stateDirPerTest, statusOf } from "./cliFixture.ts";

const { newStateDir } = stateDirPerTest();

describe("regent daemon", () => {
  // A package reports its stamped version, which scripts/smoke-package.sh checks.
  it.skipIf(!RUNS_CHECKOUT)(
    "status starts the daemon when none is running and reports pid, version, and Thread count",
    async () => {
      const env = { REGENT_STATE_DIR: newStateDir() };

      const first = await statusOf(env);
      const second = await statusOf(env);

      expect(first).toMatchObject({ build: BUILD_VERSION, protocol: 4, threads: 0 });
      expect(BUILD_VERSION).toMatch(/^[0-9a-f]+@\d+$/);
      expect(isAlive(first.pid)).toBe(true);
      expect(second.pid).toBe(first.pid);
    },
  );

  // As above: the version it prints is a checkout's commit.
  it.skipIf(!RUNS_CHECKOUT)("status prints a readable summary without --json", async () => {
    const env = { REGENT_STATE_DIR: newStateDir() };
    const run = await runCli(["daemon", "status"], env);
    expect(run.code).toBe(0);
    expect(run.stdout).toMatch(
      /^Regent daemon running: pid \d+, version [0-9a-f]+ \(committed \d{4}-\d\d-\d\dT[\d:]+Z\), protocol 4, 0 Threads\n$/,
    );
  });

  it("stop shuts the daemon down within the grace period", async () => {
    const env = { REGENT_STATE_DIR: newStateDir() };
    const { pid } = await statusOf(env);

    // oxlint-disable-next-line regent/no-wall-clock-in-tests -- times a real daemon subprocess, which no TestClock reaches.
    const started = Date.now();
    const run = await runCli(["daemon", "stop", "--json"], env);

    expect(run.code).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ stopped: true, pid, via: "request", unsettled: [] });
    expect(isAlive(pid)).toBe(false);
    // oxlint-disable-next-line regent/no-wall-clock-in-tests -- times a real daemon subprocess, which no TestClock reaches.
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("stop says in plain text which daemon it stopped", async () => {
    const env = { REGENT_STATE_DIR: newStateDir() };
    const { pid } = await statusOf(env);

    const run = await runCli(["daemon", "stop"], env);

    expect(run.code).toBe(0);
    expect(run.stdout).toBe(`Regent daemon stopped (pid ${pid}).\n`);
  });

  it("stop with no daemon running says so and starts nothing", async () => {
    const env = { REGENT_STATE_DIR: newStateDir() };
    const run = await runCli(["daemon", "stop", "--json"], env);
    expect(run.code).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ stopped: false });
    expect(NodeFS.existsSync(NodePath.join(env.REGENT_STATE_DIR, "daemon.sock"))).toBe(false);
  });

  it("explains a state directory too long for the socket, without a stack trace", async () => {
    const env = {
      REGENT_STATE_DIR: NodePath.join(
        newStateDir(),
        "a-state-directory-name-long-enough-".repeat(3),
      ),
    };
    const run = await runCli(["daemon", "status"], env);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain(NodePath.join(env.REGENT_STATE_DIR, "daemon.sock"));
    expect(run.stderr).toContain("REGENT_STATE_DIR");
    expect(run.stderr).not.toMatch(/\n\s+at /);
  });

  it("reports a daemon that exits at start, with its log", async () => {
    // A database the daemon cannot open, so the real process exits before it listens.
    const env = { REGENT_STATE_DIR: newStateDir() };
    NodeFS.writeFileSync(NodePath.join(env.REGENT_STATE_DIR, "regent.sqlite"), "not a database");
    const run = await runCli(["list"], env);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("The Regent daemon did not start: it exited with code");
    expect(run.stderr).toContain(NodePath.join(env.REGENT_STATE_DIR, "daemon.log"));
  });

  it("starts exactly one daemon when two CLIs race with none running", async () => {
    const env = { REGENT_STATE_DIR: newStateDir() };

    const [a, b, c] = await Promise.all([statusOf(env), statusOf(env), statusOf(env)]);

    expect(b.pid).toBe(a.pid);
    expect(c.pid).toBe(a.pid);

    // No daemon a racing CLI started may come up later, once the winner has stopped.
    await runCli(["daemon", "stop"], env);
    // oxlint-disable-next-line regent/no-real-time-wait-in-tests -- proves no orphan daemon starts later; an absence marks no event to await.
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect(daemonsFor(env.REGENT_STATE_DIR)).toEqual([]);
  });

  it("gives a daemon started from a minimal PATH its login shell's PATH (#480)", async () => {
    const env = { REGENT_STATE_DIR: newStateDir(), PATH: "/usr/bin:/bin" };
    const shell = NodePath.join(env.REGENT_STATE_DIR, "sh");
    NodeFS.writeFileSync(
      shell,
      '#!/bin/sh\nPATH=/login/bin:/usr/bin:/bin\nexport PATH\nexec /bin/sh -c "$2"\n',
    );
    NodeFS.chmodSync(shell, 0o755);
    await statusOf({ ...env, SHELL: shell });

    const log = NodeFS.readFileSync(NodePath.join(env.REGENT_STATE_DIR, "daemon.log"), "utf8");
    expect(log).toContain(`PATH from login shell ${shell}: /login/bin:/usr/bin:/bin`);
  });

  it("starts the daemon detached, without the Claude session variables of the shell that started it", async () => {
    const env = {
      REGENT_STATE_DIR: newStateDir(),
      CLAUDECODE: "1",
      CLAUDE_CODE_SESSION_ID: "parent-session",
      CLAUDE_CONFIG_DIR: "/tmp/regent-test-claude-config",
    };
    const { pid } = await statusOf(env);

    // macOS and Linux `ps` print a process's environment after its command with `e`.
    const ps = NodeChildProcess.execFileSync("ps", ["eww", "-o", "command=", "-p", String(pid)], {
      encoding: "utf8",
    });
    expect(ps).not.toContain("CLAUDECODE=");
    expect(ps).not.toContain("CLAUDE_CODE_SESSION_ID=");
    expect(ps).toContain("CLAUDE_CONFIG_DIR=/tmp/regent-test-claude-config");

    // Its own process group, so a signal to the starting terminal's group misses it.
    const pgid = NodeChildProcess.execFileSync("ps", ["-o", "pgid=", "-p", String(pid)], {
      encoding: "utf8",
    }).trim();
    expect(Number(pgid)).toBe(pid);
  });
});
