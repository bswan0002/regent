/**
 * A test's daemon dies with its test runner (#371), however the test ends: a run cut off before its
 * cleanup must not leave daemons behind. A daemon started outside a test run keeps outliving the
 * process that started it.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Runs a runner process that starts a real daemon, and kills the runner.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { isAlive, killDaemonsIn, runCli } from "./cliProcess.ts";
import { connect, tempStateDir } from "./harness.ts";
import { statePaths } from "../src/paths.ts";
import { waitOutsideDaemon } from "./realWait.ts";

const RUNNER = NodePath.join(import.meta.dirname, "fixtures", "daemon-runner.ts");

/** A state directory whose daemons are killed before it is removed. */
const stateDir = Effect.gen(function* () {
  const dir = yield* tempStateDir;
  yield* Effect.addFinalizer(() => Effect.promise(() => killDaemonsIn(dir)));
  return dir;
});

/** The runner in its own process, killed when the scope closes if it still runs. */
const startRunner = (dir: string, mode: "watched" | "unwatched") =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const child = NodeChildProcess.spawn(process.execPath, [RUNNER, mode], {
        env: { ...process.env, REGENT_STATE_DIR: dir },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const run = { child, output: "", errors: "", closed: false };
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => (run.output += chunk));
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (run.errors += chunk));
      child.on("close", () => (run.closed = true));
      return run;
    }),
    (run) =>
      Effect.sync(() => {
        if (!run.closed) run.child.kill("SIGKILL");
      }),
  );

type Runner = Effect.Success<ReturnType<typeof startRunner>>;

/** The pid of the daemon the runner started, once it has printed its status. */
const daemonPid = (run: Runner) =>
  waitOutsideDaemon(
    "the runner's CLI starts a daemon and prints its status",
    () => run.output.endsWith("\n") || run.closed,
    { timeoutMs: 20_000 },
  ).pipe(
    Effect.map(() => {
      expect(run.output, run.errors).not.toBe("");
      return (JSON.parse(run.output) as { pid: number }).pid;
    }),
  );

describe("a daemon's lifetime", () => {
  it.live("a test daemon exits when its test runner is SIGKILLed", () =>
    Effect.gen(function* () {
      const dir = yield* stateDir;
      const run = yield* startRunner(dir, "watched");
      const pid = yield* daemonPid(run);
      expect(isAlive(pid)).toBe(true);

      run.child.kill("SIGKILL");

      yield* waitOutsideDaemon("the daemon finds its runner gone and exits", () => !isAlive(pid), {
        timeoutMs: 15_000,
      });
    }).pipe(Effect.scoped),
  );

  it.live("a daemon started outside a test run outlives the process that started it", () =>
    Effect.gen(function* () {
      const dir = yield* stateDir;
      const run = yield* startRunner(dir, "unwatched");
      const pid = yield* daemonPid(run);

      run.child.kill("SIGKILL");
      yield* waitOutsideDaemon("the runner exits", () => run.closed);
      // oxlint-disable-next-line regent/no-real-time-wait-in-tests -- proves the daemon stays up past several of a runner watch's polls; an absence marks no event to await.
      yield* Effect.sleep("3 seconds");

      expect(isAlive(pid)).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.live("an idle daemon exits and the next command starts a fresh one", () =>
    Effect.gen(function* () {
      const dir = yield* stateDir;
      const status = Effect.promise(() =>
        runCli(["daemon", "status", "--json"], {
          REGENT_STATE_DIR: dir,
          REGENT_DAEMON_IDLE_SECONDS: "1",
        }),
      ).pipe(
        Effect.map((run) => {
          expect(run.code, run.stderr).toBe(0);
          return (JSON.parse(run.stdout) as { pid: number }).pid;
        }),
      );
      const pid = yield* status;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const client = yield* connect(statePaths(dir).socket);
          // oxlint-disable-next-line regent/no-real-time-wait-in-tests -- the real subprocess must cross multiple idle deadlines with this client connected.
          yield* Effect.sleep("3 seconds");
          expect((yield* client.status).pid).toBe(pid);
        }),
      );
      yield* waitOutsideDaemon("idle daemon closes its process", () => !isAlive(pid), {
        timeoutMs: 15_000,
      });
      expect(yield* status).not.toBe(pid);
    }).pipe(Effect.scoped),
  );

  it("names this test run's runner to the daemons its tests start", () => {
    const runner = Number(process.env.REGENT_TEST_RUNNER_PID);
    // The runner's main process: this worker's parent, or this process under a threads pool.
    expect([process.ppid, process.pid]).toContain(runner);
  });
});
