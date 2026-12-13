// Production "tui" command and app, with the no-start port from test/cliInProcess.ts.
// No connection to a host Daemon even if the fixture exits before this client starts.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

const checkout = process.argv[2];
const home = process.env.HOME;
if (
  !home ||
  !/^\/((private\/)?tmp)\/regent-demo-[A-Za-z0-9]{6}$/.test(home) ||
  process.env.REGENT_STATE_DIR !== home + "/state" ||
  process.env.REGENT_CONFIG_DIR !== home + "/config" ||
  process.cwd() !== home + "/orchard" ||
  !NodeFS.statSync(home + "/state/daemon.sock").isSocket()
)
  throw new Error("Run demo/main.mjs to set up an isolated fixture first.");

const fromProduct = NodeModule.createRequire(NodePath.join(checkout, "package.json"));
const [{ runBuiltin }, CliHost, Effect, NodeServices, NodeRuntime] = await Promise.all([
  import(NodePath.join(checkout, "src/cli/main.ts")),
  import(NodePath.join(checkout, "src/cli/CliHost.ts")),
  import(fromProduct.resolve("effect/Effect")),
  import(fromProduct.resolve("@effect/platform-node/NodeServices")),
  import(fromProduct.resolve("@effect/platform-node/NodeRuntime")),
]);

runBuiltin(["tui", "--ascii"]).pipe(
  Effect.tap((code) =>
    Effect.sync(() => {
      process.exitCode = code;
    }),
  ),
  Effect.provideService(
    CliHost.CliHost,
    CliHost.make({
      env: process.env,
      cwd: process.cwd(),
      interactive: true,
      launcher: {
        spawn: () => Effect.succeed({ pid: undefined, code: 1 }),
        stop: () => Effect.die(new Error("The demo cannot stop a Daemon.")),
      },
    }),
  ),
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain,
);
