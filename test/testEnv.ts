/**
 * Scrubs a test worker's env. `test/setup.ts`, the vitest setup file, runs it in each worker
 * before any test file loads.
 *
 * A test run inside a live Thread inherits that Thread's `REGENT_*` variables, and everything
 * the test starts would inherit them in turn: workspace commands, layouts, and hooks a test's
 * Daemon runs among them, which could then reach the live Daemon they name (#595). A test that
 * needs one sets it itself.
 *
 * It keeps the variables that configure the test run rather than describe a Thread.
 *
 * Follows t3code's `packages/shared/src/testing/providerEnv.ts` (commit 73c1866, MIT, see
 * THIRD_PARTY_NOTICES.md), a root setup file that deletes, by prefix, the provider credentials and
 * T3 state an agent's shell carries, but the names it keeps. Deviation: no switch such as
 * `T3CODE_TEST_KEEP_PROVIDER_ENV` keeps them all, as no test wants a live Thread's identity.
 */
const KEPT = new Set([
  // vite.config.ts sets it, so the Daemons a test starts stop with the run (#371).
  "REGENT_TEST_RUNNER_PID",
  // The CLI the tests run (cliProcess.ts).
  "REGENT_TEST_BIN",
  "REGENT_TEST_RUNTIME",
  // The SQLite a run on Bun loads (scripts/bun/test.sh).
  "REGENT_SQLITE_LIB",
  // The live tests' switch and workspace.
  "REGENT_LIVE",
  "REGENT_LIVE_CODEX_WORKSPACE",
  // Marks the run testEnv.test.ts starts of itself.
  "REGENT_TEST_ENV_INNER",
]);

/** Removes every `REGENT_*` variable from `env` but those that configure the test run. */
export const scrubRegentEnv = (env: NodeJS.ProcessEnv = process.env): void => {
  for (const name of Object.keys(env)) {
    if (name.startsWith("REGENT_") && !KEPT.has(name)) delete env[name];
  }
};
