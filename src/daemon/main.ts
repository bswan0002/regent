/**
 * The Daemon process entry. The CLI starts it detached (see `src/client/ensureDaemon.ts`);
 * it reads its state directory from `REGENT_STATE_DIR`.
 */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { defaultConfigDir } from "../config/Config.ts";
import { scrubProcessEnv } from "../env.ts";
import { DaemonModules } from "../engine/Module.ts";
import { defaultStateDir } from "../paths.ts";
import { makeHeadlessModule } from "../headless/HeadlessModule.ts";
import { makeRexHiddenTui } from "../birth/HiddenTui.ts";
import { loadHarnessRegistry } from "../harness/HarnessRegistry.ts";
import * as AdapterHub from "../adapters/AdapterHub.ts";
import { makeAdapterModule } from "../adapters/AdapterModule.ts";
import { makeAttachModule } from "../attach/AttachModule.ts";
import { makeRexLayout } from "../attach/Layout.ts";
import { makeAttentionModule } from "../attention/AttentionModule.ts";
import { makeRequestsModule } from "../requests/RequestsModule.ts";
import { makeWorkspacesModule } from "../workspaces/WorkspacesModule.ts";
import { makeThreadsModule } from "../threads/ThreadsModule.ts";
import * as Daemon from "./Daemon.ts";
import { ALREADY_RUNNING_EXIT_CODE } from "./OwnershipLock.ts";
import { STOP_GRACE } from "./stopGrace.ts";

/** Domain modules the production Daemon runs, with every built-in Harness's real Driver. */
const harnesses = await loadHarnessRegistry();
/** Shared by Headless, which delivers through it, and Attach, where Adapters register. */
const adapters = AdapterHub.make();

const productionModules = [
  makeThreadsModule({ configDir: defaultConfigDir(), harnesses }),
  makeAttentionModule({ configDir: defaultConfigDir() }),
  makeAdapterModule,
  makeHeadlessModule({
    configDir: defaultConfigDir(),
    harnesses,
    hiddenTui: makeRexHiddenTui(),
    adapters,
  }),
  makeAttachModule({
    configDir: defaultConfigDir(),
    harnesses,
    layout: makeRexLayout(),
    adapters,
  }),
  makeRequestsModule({ configDir: defaultConfigDir(), harnesses }),
  makeWorkspacesModule({ configDir: defaultConfigDir() }),
];

const armGraceExit = () => {
  // @effect-diagnostics-next-line globalTimers:off -- The grace exit must fire even when the Effect runtime is stuck, so it is a plain unref'd Node timer.
  setTimeout(() => {
    process.stderr.write(
      `regent Daemon did not shut down within ${Duration.format(STOP_GRACE)}; exiting.\n`,
    );
    process.exit(1);
  }, Duration.toMillis(STOP_GRACE)).unref();
};

scrubProcessEnv();
process.once("SIGTERM", armGraceExit);
process.once("SIGINT", armGraceExit);

const program = Effect.scoped(
  Effect.gen(function* () {
    const daemon = yield* Daemon.start({ stateDir: defaultStateDir() });
    yield* Effect.logInfo(`regent Daemon ready on ${daemon.paths.socket}`);
    yield* daemon.untilStop.pipe(
      Effect.tapError((error) =>
        Effect.sync(() => {
          process.exitCode = 1;
        }).pipe(Effect.andThen(Effect.logError(error.message))),
      ),
      Effect.ignore,
    );
    yield* Effect.logInfo("regent Daemon stopping");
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
