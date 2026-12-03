/**
 * A test Daemon's tie to its test run (#371). vite.config.ts names the test runner's pid in
 * `REGENT_TEST_RUNNER_PID`; a CLI a test runs passes it on to the Daemon it starts, and that Daemon
 * stops once the runner is gone. A run cut off before its cleanup, or a test that starts a Daemon
 * its cleanup does not know about, then leaves no Daemon behind. A Daemon started outside a test
 * run has no runner, so it outlives the CLI that started it, as #1 has it.
 *
 * t3code's counterpart is `apps/server/src/launcherWatch.ts` (commit 73c1866), whose backend polls
 * `process.ppid` and stops when its desktop launcher is gone. Deviation: the Daemon starts detached
 * from a CLI that exits, so its parent says nothing about the test run; it polls the runner's pid
 * instead. A pid the system reuses for another process before a poll keeps the Daemon up; the
 * test's own cleanup still stops it.
 */
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

const TEST_RUNNER_PID_VARIABLE = "REGENT_TEST_RUNNER_PID";

const POLL_INTERVAL = Duration.seconds(1);

/** The runner's pid from `env`, or undefined outside a test run. */
export const testRunnerPid = (env: NodeJS.ProcessEnv): number | undefined => {
  const value = env[TEST_RUNNER_PID_VARIABLE];
  if (value === undefined || !/^\d+$/.test(value)) return undefined;
  const pid = Number(value);
  return pid > 1 ? pid : undefined;
};

const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it runs, as another user.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** Completes once the test runner `pid` has exited; never, for undefined. */
export const awaitRunnerExit = (pid: number | undefined): Effect.Effect<void> => {
  if (pid === undefined) return Effect.never;
  const poll: Effect.Effect<void> = Effect.suspend(() =>
    isRunning(pid)
      ? Effect.sleep(POLL_INTERVAL).pipe(Effect.andThen(poll))
      : Effect.logWarning(`regent Daemon's test runner (pid ${pid}) is gone`),
  );
  return poll;
};
