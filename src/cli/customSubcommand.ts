/**
 * Custom subcommands: `regent <name>` runs `regent-<name>` from PATH, as `git <name>` runs
 * `git-<name>`, and a built-in command always wins. Worktrunk's `wt-<name>`
 * (`src/commands/custom.rs`) is the counterpart; regent has no aliases to try first.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Runs the user's command as a child with an inherited terminal, which only node:child_process gives.
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { findOnPath } from "../doctor/probe.ts";

export interface CustomSubcommand {
  readonly path: string;
  readonly args: ReadonlyArray<string>;
}

/**
 * The `regent-<name>` that `argv` runs, if any. The name must be the first argument: a global flag
 * before it, or a name that is a path, leaves `argv` to the built-in parser and its errors.
 */
export const findCustomSubcommand = (
  argv: ReadonlyArray<string>,
  builtins: ReadonlySet<string>,
  env: Readonly<Record<string, string | undefined>>,
): CustomSubcommand | undefined => {
  const [name, ...args] = argv;
  if (name === undefined || name === "" || name.startsWith("-") || builtins.has(name)) {
    return undefined;
  }
  if (name.includes(NodePath.sep)) return undefined;
  const path = findOnPath(`regent-${name}`, env);
  return path === undefined ? undefined : { path, args };
};

/**
 * Runs it, and passes `exit` its code, or 128 plus the signal that killed it, as git does. The
 * terminal's signals (Ctrl-C, Ctrl-\, a hangup) reach it through the tty, so regent ignores them
 * and outlives it; a SIGTERM sent to regent alone is passed on. This runs outside
 * `NodeRuntime.runMain`, which would end regent on the first Ctrl-C while the command still runs.
 */
export const runCustomSubcommand = (
  { path, args }: CustomSubcommand,
  exit: (code: number) => void,
): void => {
  for (const signal of ["SIGINT", "SIGQUIT", "SIGHUP"] as const) process.on(signal, () => {});
  // Registered before spawning: a SIGTERM between the spawn and the handler would end regent by
  // default and orphan the command (#200). The handler runs only once this function returns.
  let child: NodeChildProcess.ChildProcess | undefined;
  process.on("SIGTERM", () => child?.kill("SIGTERM"));
  child = NodeChildProcess.spawn(path, [...args], { stdio: "inherit" });
  child.once("error", (error) => {
    process.stderr.write(`regent: ${path}: ${error.message}\n`);
    exit(1);
  });
  child.once("exit", (code, signal) => {
    exit(code ?? 128 + (signal === null ? 0 : NodeOS.constants.signals[signal]));
  });
};
