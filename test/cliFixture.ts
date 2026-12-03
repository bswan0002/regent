/**
 * Shared by the process tests that run the real CLI against a real Daemon process: the Daemon's
 * spawn, lock race and env (`cliDaemon.test.ts`), and the smoke test of the binary
 * (`cliBin.test.ts`). A test of a command's output or exit code runs it in-process instead
 * (`cliInProcess.ts`).
 */
// @effect-diagnostics nodeBuiltinImport:off -- Makes and removes real temporary state directories.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, expect } from "vite-plus/test";
import { runCli } from "./cliProcess.ts";

/**
 * After each test, stops the Daemon in each state directory through the CLI, then removes the
 * directory. `newStateDir` makes one in a fresh temp directory. `stopFirst` takes one a test made
 * inside another, such as `<root>/state`, and stops it before `root` is removed.
 */
export const stateDirPerTest = () => {
  const stateDirs: Array<string> = [];
  afterEach(async () => {
    for (const dir of stateDirs.splice(0)) {
      await runCli(["daemon", "stop"], { REGENT_STATE_DIR: dir });
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
  return {
    newStateDir: () => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rg-"));
      stateDirs.push(dir);
      return dir;
    },
    stopFirst: (dir: string) => {
      stateDirs.unshift(dir);
    },
  };
};

/** `regent daemon status --json`, which starts the Daemon when none is running. */
export const statusOf = async (env: Record<string, string>) => {
  const run = await runCli(["daemon", "status", "--json"], env);
  expect(run.stderr).toBe("");
  expect(run.code).toBe(0);
  return JSON.parse(run.stdout) as {
    pid: number;
    build: string;
    protocol: number;
    threads: number;
  };
};
