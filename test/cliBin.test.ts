/**
 * The real `bin/regent.ts` end to end: the one test of the production adapter, which fills the CLI
 * host from the process and sets its exit code. Every other CLI test runs in-process
 * (`cliInProcess.ts`). Prior art: t3code's `apps/server/src/binCli.test.ts`.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Runs the real CLI as a subprocess, reading and closing its stdout.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { BIN, runCli, RUNS_ON_NODE, RUNTIME } from "./cliProcess.ts";
import { stateDirPerTest, statusOf } from "./cliFixture.ts";

const { newStateDir } = stateDirPerTest();

/**
 * A scratch config directory per test. Without one the CLI and Daemon read the developer's
 * Regent config, where a project rooted at this checkout changes the CLI's answers (#672).
 */
const scratchEnv = () => {
  const configDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rgc-"));
  onTestFinished(() => NodeFS.rmSync(configDir, { recursive: true, force: true }));
  return { REGENT_STATE_DIR: newStateDir(), REGENT_CONFIG_DIR: configDir };
};

describe("bin/regent.ts", () => {
  it("prints a --json command's output, and exits 1 with the message on a failure", async () => {
    const env = scratchEnv();
    expect(await statusOf(env)).toMatchObject({ threads: 0 });
    expect(await runCli(["show", "leda"], env)).toEqual({
      code: 1,
      stdout: "",
      stderr: 'regent: No live Thread named "leda" anywhere.\n',
    });
  });

  // Plain Bun's console passes process.stdout by, so it never ends. bin/regent.compiled.ts mends that.
  it.skipIf(process.versions["bun"] !== undefined)(
    "ends list --watch with exit 0 and nothing on stderr once its reader closes stdout",
    async () => {
      const env = scratchEnv();
      const configDir = env.REGENT_CONFIG_DIR;
      expect(await statusOf(env)).toMatchObject({ threads: 0 });
      const watch = NodeChildProcess.spawn(RUNTIME, [BIN, "list", "--watch", "--json", "--all"], {
        env: { ...process.env, REGENT_THREAD: "", REGENT_TOKEN: "", ...env },
        cwd: configDir,
      });
      let stderr = "";
      watch.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
      const exited = new Promise<number | null>((resolve) => watch.on("close", resolve));
      const first = await new Promise<string>((resolve) =>
        watch.stdout.setEncoding("utf8").once("data", resolve),
      );
      expect(JSON.parse(first)).toMatchObject({ project: null, threads: [] });

      watch.stdout.destroy();
      // A pipe tells its writer the reader is gone only when written to: change the list.
      expect((await runCli(["create", "--name", "one", "--json"], env, configDir)).code).toBe(0);
      expect({ code: await exited, stderr }).toEqual({ code: 0, stderr: "" });
    },
  );

  // V8's cache, which a compiled regent has no use for.
  it.skipIf(!RUNS_ON_NODE)(
    "keeps Node's compile cache under XDG_CACHE_HOME, unless NODE_DISABLE_COMPILE_CACHE is set",
    async () => {
      const env = scratchEnv();
      const cacheHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rgcc-"));
      onTestFinished(() => NodeFS.rmSync(cacheHome, { recursive: true, force: true }));
      const cacheDir = NodePath.join(cacheHome, "regent", "compile-cache");
      const cached = () =>
        NodeFS.existsSync(cacheDir) ? NodeFS.readdirSync(cacheDir, { recursive: true }).length : 0;

      // No inherited environment: this process's NODE_COMPILE_CACHE or NODE_DISABLE_COMPILE_CACHE
      // would decide the CLI's cache in place of the test's.
      const run = (extra: Record<string, string>) =>
        runCli(["--version"], { ...env, XDG_CACHE_HOME: cacheHome, ...extra }, undefined, {
          inherit: false,
        });
      const off = await run({ NODE_DISABLE_COMPILE_CACHE: "1" });
      expect({ code: off.code, cached: cached() }).toEqual({ code: 0, cached: 0 });

      expect(await run({})).toEqual({ ...off, code: 0 });
      expect(cached()).toBeGreaterThan(0);
    },
  );
});
