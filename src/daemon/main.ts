/**
 * The daemon process entry. The CLI starts it detached (see `src/client/ensureDaemon.ts`);
 * it reads its state directory from `REGENT_STATE_DIR`. A test daemon also stops when its test
 * runner is gone (`./runnerWatch.ts`).
 */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { putRexOnPath } from "../attach/rexInstall.ts";
import { defaultConfigDir } from "../config/Config.ts";
import { scrubProcessEnv } from "../env.ts";
import { DaemonModules } from "../engine/Module.ts";
import { defaultStateDir } from "../paths.ts";
import { composeDaemon, moduleList, productionPorts } from "./composition.ts";
import * as Daemon from "./Daemon.ts";
import { hydratePathFromLoginShell } from "./loginShellPath.ts";
import { ALREADY_RUNNING_EXIT_CODE } from "./OwnershipLock.ts";
import { awaitRunnerExit, testRunnerPid } from "./runnerWatch.ts";
import { STOP_GRACE } from "./stopGrace.ts";

const productionModules = moduleList(composeDaemon(await productionPorts(defaultConfigDir())));

const armGraceExit = () => {
  // @effect-diagnostics-next-line globalTimers:off -- The grace exit must fire even when the Effect runtime is stuck, so it is a plain unref'd Node timer.
  setTimeout(() => {
    process.stderr.write(
      `Regent daemon did not shut down within ${Duration.format(STOP_GRACE)}; exiting.\n`,
    );
    process.exit(1);
  }, Duration.toMillis(STOP_GRACE)).unref();
};

scrubProcessEnv();
process.once("SIGTERM", armGraceExit);
process.once("SIGINT", armGraceExit);

// Ten minutes keeps bursts of shell commands warm. Zero opts out.
const seconds = Number(process.env["REGENT_DAEMON_IDLE_SECONDS"] ?? 600);
const idleMs =
  Number.isSafeInteger(seconds) && seconds >= 0 && seconds <= 2147483 ? seconds * 1000 : 600_000;

const program = Effect.scoped(
  Effect.gen(function* () {
    yield* hydratePathFromLoginShell(process.env);
    yield* putRexOnPath(process.env);
    const daemon = yield* Daemon.start({ stateDir: defaultStateDir() });
    yield* Effect.logInfo(`Regent daemon ready on ${daemon.paths.socket}`);
    yield* daemon.untilStop.pipe(
      Effect.raceFirst(daemon.untilIdle(idleMs)),
      Effect.tapError((error) =>
        Effect.sync(() => {
          process.exitCode = 1;
        }).pipe(Effect.andThen(Effect.logError(error.message))),
      ),
      Effect.ignore,
      Effect.raceFirst(awaitRunnerExit(testRunnerPid(process.env))),
    );
    yield* Effect.logInfo("Regent daemon stopping");
    armGraceExit();
  }),
).pipe(
  Effect.provideService(DaemonModules, productionModules),
  Effect.catchTags({
    DaemonAlreadyRunning: (error) =>
      Effect.sync(() => {
        process.stderr.write(`${error.message}\n`);
        process.exitCode = ALREADY_RUNNING_EXIT_CODE;
      }),
  }),
);

NodeRuntime.runMain(program);
