#!/usr/bin/env node
/**
 * The CLI's production adapter: the only CLI code that reads `process.argv`, `process.env`, and
 * `process.cwd()`, and sets `process.exitCode`. A custom subcommand runs here, outside the in-process runner.
 */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as CliHost from "../src/cli/CliHost.ts";
import { findCustomSubcommand, runCustomSubcommand } from "../src/cli/customSubcommand.ts";
import { builtinNames, runBuiltin } from "../src/cli/main.ts";
import { processLauncher } from "../src/client/ensureDaemon.ts";

const argv = process.argv.slice(2);

/**
 * Settles once a write to stdout fails, such as EPIPE when the reader closed the pipe. Node emits a
 * failed write as a stream error, which crashes the process unhandled; regent drops the output
 * instead, as t3code's server does (`apps/server/src/bin.ts:33-46`, commit 73c1866), and a command
 * that runs until stopped ends on it (`CliHost.stdoutClosed`).
 */
const stdoutClosed = new Promise<void>((resolve) => {
  process.stdout.on("error", () => resolve());
});
const setExitCode = (code: number) => {
  process.exitCode = code;
};
const custom = findCustomSubcommand(argv, builtinNames, process.env);
if (custom === undefined) {
  runBuiltin(argv).pipe(
    Effect.flatMap((code) => Effect.sync(() => setExitCode(code))),
    Effect.provideService(
      CliHost.CliHost,
      CliHost.make({
        env: process.env,
        cwd: process.cwd(),
        launcher: processLauncher,
        interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
        stdoutClosed: Effect.promise(() => stdoutClosed),
      }),
    ),
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
} else {
  runCustomSubcommand(custom, setExitCode);
}
