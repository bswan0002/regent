/**
 * A stand-in for a test runner, as `daemonLifetime.process.test.ts` runs it: it starts a daemon
 * through the real CLI, prints `regent daemon status --json`, and stays alive until it is killed.
 * With `watched`, it names itself as the runner in `REGENT_TEST_RUNNER_PID`, as vite.config.ts
 * does for a test run; with `unwatched`, it clears it, as a shell that is not a test runner has.
 * The state directory is `REGENT_STATE_DIR` from its environment.
 */
// @effect-diagnostics nodeBuiltinImport:off -- A plain Node script that plays a test runner process.
// @effect-diagnostics globalTimers:off -- Keeps the process alive until the test kills it.
import { runnerEnv } from "../../bench/runner.ts";
import { runCli } from "../cliProcess.ts";

const mode = process.argv[2];
if (mode !== "watched" && mode !== "unwatched") {
  throw new Error(`Usage: daemon-runner.ts watched|unwatched, got ${mode}`);
}
const stateDir = process.env.REGENT_STATE_DIR;
if (stateDir === undefined) throw new Error("REGENT_STATE_DIR is not set");

const run = await runCli(["daemon", "status", "--json"], {
  REGENT_STATE_DIR: stateDir,
  ...(mode === "watched" ? runnerEnv : { REGENT_TEST_RUNNER_PID: "" }),
});
if (run.code !== 0) throw new Error(`regent daemon status failed: ${run.stderr}`);
process.stdout.write(run.stdout);
setInterval(() => {}, 60_000);
