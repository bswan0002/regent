/** A benchmark owns its Daemon even when a Rex pane starts the next CLI after cleanup. */
export const runnerEnv = {
  REGENT_TEST_RUNNER_PID: String(process.pid),
};
