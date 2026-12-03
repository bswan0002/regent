/**
 * The real `bin/regent.ts` end to end: the one test of the production adapter, which fills the CLI
 * host from the process and sets its exit code. Every other CLI test runs in-process
 * (`cliInProcess.ts`). Prior art: t3code's `apps/server/src/binCli.test.ts`.
 */
import { describe, expect, it } from "vite-plus/test";
import { runCli } from "./cliProcess.ts";
import { stateDirPerTest, statusOf } from "./cliFixture.ts";

const { newStateDir } = stateDirPerTest();

describe("bin/regent.ts", () => {
  it("prints a --json command's output, and exits 1 with the message on a failure", async () => {
    const env = { REGENT_STATE_DIR: newStateDir() };
    expect(await statusOf(env)).toMatchObject({ threads: 0 });
    expect(await runCli(["show", "leda"], env)).toEqual({
      code: 1,
      stdout: "",
      stderr: 'regent: No live Thread named "leda" anywhere.\n',
    });
  });
});
