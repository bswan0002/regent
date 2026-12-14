/**
 * The vitest setup file (`setupFiles` in vite.config.ts): it runs in each test worker before any
 * test file loads, and removes the `REGENT_*` variables of a live Thread the run was started from
 * (#595, `testEnv.ts`). Only vitest loads it: a test that imported it would scrub the env itself,
 * and so could not show that the setup did.
 *
 * In a live run it also puts a silent `afplay` first on the worker's PATH, for the Harnesses a test
 * starts itself (#905, `silentSounds.ts`).
 */
import { silencePath } from "./silentSounds.ts";
import { scrubRegentEnv } from "./testEnv.ts";

scrubRegentEnv();
if (process.env["REGENT_LIVE"] === "1") silencePath();
