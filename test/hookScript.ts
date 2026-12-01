/**
 * Runs the Adapter plugin's real hook script (`plugins/regent/hooks/regent-hook.pl`) as Claude
 * Code runs it.
 *
 * A test waits on the hook's exit for its effect, not on time: the hook exits once the Daemon
 * answers, and the Daemon answers a `claude-hook` call after it commits the event. In
 * production the hook gives up after 1 s, so that a wedged Daemon never holds a turn; under a
 * loaded machine that budget can run out before the commit, and the test then asserts too
 * soon (#81). `REGENT_HOOK_TIMEOUT` therefore raises it here to just under the test timeout
 * (`testTimeout` in vite.config.ts, 30 s).
 */
// @effect-diagnostics nodeBuiltinImport:off -- Runs the real hook script as a process.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";

export const HOOK_SCRIPT = NodePath.resolve(
  import.meta.dirname,
  "../plugins/regent/hooks/regent-hook.pl",
);

/** Env that makes the hook wait for the Daemon's answer for as long as a test may run. */
export const HOOK_TEST_ENV: Readonly<Record<string, string>> = { REGENT_HOOK_TIMEOUT: "25" };

export interface HookRun {
  readonly code: number;
  /** What the hook printed, which Claude Code reads as the hook's output. */
  readonly stdout: string;
}

/**
 * Runs the hook for `event` with `stdin` as its input and `env` as its whole env, plus
 * {@link HOOK_TEST_ENV} unless `env` sets the timeout itself. Resolves when it has exited and
 * closed its output.
 */
export const runHookScript = (
  event: string,
  stdin: string,
  env: Readonly<Record<string, string>>,
): Effect.Effect<HookRun> =>
  Effect.callback<HookRun>((resume) => {
    const child = NodeChildProcess.spawn("perl", [HOOK_SCRIPT, event], {
      env: { ...HOOK_TEST_ENV, ...env },
      stdio: ["pipe", "pipe", "inherit"],
    });
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => (stdout += text));
    child.once("close", (code) => resume(Effect.succeed({ code: code ?? -1, stdout })));
    child.stdin.end(stdin);
  });
