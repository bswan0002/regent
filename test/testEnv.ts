/**
 * Scrubs a test worker's env. `test/setup.ts`, the vitest setup file, runs it in each worker
 * before any test file loads.
 *
 * A test run inside a live Thread inherits that Thread's `REGENT_*` variables: `REGENT_THREAD`,
 * `REGENT_TOKEN`, `REGENT_SOCKET`, `REGENT_STATE_DIR`, and the rest. Everything a test starts
 * would inherit them in turn, workspace commands, layouts, and hooks a test's Daemon runs among
 * them, and could reach the live Daemon they name (#595). So the setup removes every one of them.
 * A test that needs one sets it itself.
 *
 * It keeps the variables that configure the test run rather than describe a Thread:
 * `REGENT_TEST_*` (`REGENT_TEST_RUNNER_PID` from vite.config.ts, `REGENT_TEST_BIN`) and
 * `REGENT_LIVE*` (the live tests' switch and fixtures).
 *
 * Follows t3code's `packages/shared/src/testing/providerEnv.ts` (commit 73c1866, MIT, see
 * THIRD_PARTY_NOTICES.md), a root setup file that deletes the provider credentials and T3 state an
 * agent's shell carries, by prefix, but a list it keeps. Deviations: regent keeps by prefix, not
 * by name, and has no switch such as `T3CODE_TEST_KEEP_PROVIDER_ENV` to keep them all, since no
 * test wants a live Thread's identity.
 */
const KEPT_PREFIXES: ReadonlyArray<string> = ["REGENT_TEST_", "REGENT_LIVE"];

/** Removes every `REGENT_*` variable from `env` but those that configure the test run. */
export const scrubRegentEnv = (env: NodeJS.ProcessEnv = process.env): void => {
  for (const name of Object.keys(env)) {
    if (!name.startsWith("REGENT_")) continue;
    if (KEPT_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
    delete env[name];
  }
};
