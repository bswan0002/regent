/**
 * The CLI's test adapter: runs `regent <args>` in-process against a world's Daemon, as
 * `bin/regent.ts` runs it against the real process, and returns what a user would see. Prior art:
 * t3code's `apps/server/src/cli/doctor.test.ts`, `Command.runWith` with `TestConsole`.
 */
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as TestConsole from "effect/testing/TestConsole";
import * as CliHost from "../src/cli/CliHost.ts";
import { runBuiltin } from "../src/cli/main.ts";
import type { DaemonLauncher } from "../src/client/ensureDaemon.ts";
import type { ShellEnv } from "../src/cli/shellIdentity.ts";

export interface CliRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface CliOptions {
  /**
   * The shell's whole environment, beside `REGENT_STATE_DIR`, which names the world's. Nothing
   * comes from this process's, so the shell is Ben's unless it sets an agent's or a Hook's variables.
   */
  readonly env?: ShellEnv;
  /** Defaults to the world's root, which is in no Project. */
  readonly cwd?: string;
}

/** Console lines as a stream would hold them, each ending in a newline. */
const text = (lines: ReadonlyArray<unknown>) => lines.map((line) => `${String(line)}\n`).join("");

/** A successful `--json` run's output, read as JSON. */
const parsedOutput = (args: ReadonlyArray<string>, result: CliRun) => {
  if (result.code !== 0 || result.stderr !== "") {
    throw new Error(`regent ${args.join(" ")} --json exited ${result.code}: ${result.stderr}`);
  }
  return JSON.parse(result.stdout);
};

/**
 * The CLI against `world`'s running Daemon. `starts` lists each state directory a command asked
 * to start a Daemon in: the launcher only records it, and that start fails.
 */
export const makeCli = (world: { readonly root: string; readonly stateDir: string }) => {
  const starts: Array<string> = [];
  const launcher: DaemonLauncher = {
    spawn: (paths) =>
      Effect.sync(() => {
        starts.push(paths.stateDir);
        return { pid: undefined, code: 1 };
      }),
    stop: () => Effect.die(new Error("The test CLI never stops its world's Daemon.")),
  };

  const run = (args: ReadonlyArray<string>, options: CliOptions = {}) =>
    Effect.gen(function* () {
      // Its own, not `TestConsole.layer`, whose memoized instance every run would share.
      const console = yield* TestConsole.make;
      const code = yield* runBuiltin(args).pipe(
        Effect.provideService(
          CliHost.CliHost,
          CliHost.make({
            env: { ...options.env, REGENT_STATE_DIR: world.stateDir },
            cwd: options.cwd ?? world.root,
            launcher,
          }),
        ),
        Effect.provideService(Console.Console, console),
        Effect.provide(NodeServices.layer),
      );
      return {
        code,
        stdout: text(yield* console.logLines),
        stderr: text(yield* console.errorLines),
      } satisfies CliRun;
    });

  /** `regent <args> --json`, which must succeed with nothing on stderr: its parsed stdout. */
  const json = (args: ReadonlyArray<string>, options?: CliOptions) =>
    Effect.map(run([...args, "--json"], options), (result) => parsedOutput(args, result));

  return { run, json, starts };
};
