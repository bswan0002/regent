/**
 * Preloaded into the CLI with `NODE_OPTIONS=--import`: the CLI sends itself SIGTERM the moment
 * `child_process.spawn` returns, before the next line runs. That is the window #200 found, which
 * load on a CI runner opened: a SIGTERM there must still reach the child.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Patches node:child_process itself, before the CLI loads.
import * as NodeModule from "node:module";

const childProcess: typeof import("node:child_process") = NodeModule.createRequire(import.meta.url)(
  "node:child_process",
);
const spawn = childProcess.spawn;
childProcess.spawn = ((...args: Parameters<typeof spawn>) => {
  const child = spawn(...args);
  process.kill(process.pid, "SIGTERM");
  return child;
}) as typeof spawn;
NodeModule.syncBuiltinESMExports();
