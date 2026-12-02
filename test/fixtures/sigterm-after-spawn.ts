/**
 * Preloaded into the CLI with `NODE_OPTIONS=--import`: the CLI sends itself SIGTERM as soon as
 * `child_process.spawn` returns for a `regent-<name>` command (#200) or a Thread's TUI, whose env
 * names the Thread (#209), before the CLI's next line runs.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Patches node:child_process itself, before the CLI loads.
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

const childProcess: typeof import("node:child_process") = NodeModule.createRequire(import.meta.url)(
  "node:child_process",
);
const spawn = childProcess.spawn;
childProcess.spawn = ((...args: Parameters<typeof spawn>) => {
  const child = spawn(...args);
  const options = args.find(
    (arg): arg is { env?: NodeJS.ProcessEnv } => typeof arg === "object" && !Array.isArray(arg),
  );
  if (
    NodePath.basename(String(args[0])).startsWith("regent-") ||
    Boolean(options?.env?.REGENT_THREAD)
  )
    process.kill(process.pid, "SIGTERM");
  return child;
}) as typeof spawn;
// The CLI imports node:child_process as an ES module, whose bindings see the patch only after this.
NodeModule.syncBuiltinESMExports();
