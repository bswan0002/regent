/**
 * The vitest setup file (`setupFiles` in vite.config.ts): it runs in each test worker before any
 * test file loads, and removes the `REGENT_*` variables of a live Thread the run was started from
 * (#595, `testEnv.ts`). Only vitest loads it: a test that imported it would scrub the env itself,
 * and so could not show that the setup did.
 */
import { scrubRegentEnv } from "./testEnv.ts";

scrubRegentEnv();
