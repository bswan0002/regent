/**
 * Custom subcommands, as `git <name>` runs `git-<name>`: `regent <name>`, when `<name>` is no
 * built-in command, runs the executable `regent-<name>` from PATH with the remaining arguments
 * verbatim, the terminal, and its exit code. Built-in commands always win. Worktrunk's `wt-<name>`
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
 * Runs it and exits with its code, or 128 plus the signal that killed it, as git does. The
 * terminal's signals (Ctrl-C, Ctrl-\, a hangup) reach it through the tty, so regent ignores them
 * and outlives it; a SIGTERM sent to regent alone is passed on. This runs outside
 * `NodeRuntime.runMain`, which would end regent on the first Ctrl-C while the command still runs.
 */
export const runCustomSubcommand = ({ path, args }: CustomSubcommand): void => {
  for (const signal of ["SIGINT", "SIGQUIT", "SIGHUP"] as const) process.on(signal, () => {});
  const child = NodeChildProcess.spawn(path, [...args], { stdio: "inherit" });
  process.on("SIGTERM", () => child.kill("SIGTERM"));
  child.once("error", (error) => {
    process.stderr.write(`regent: ${path}: ${error.message}\n`);
    process.exitCode = 1;
  });
  child.once("exit", (code, signal) => {
    process.exitCode = code ?? 128 + (signal === null ? 0 : NodeOS.constants.signals[signal]);
  });
};
