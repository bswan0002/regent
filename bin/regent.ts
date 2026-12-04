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
      }),
    ),
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
} else {
  runCustomSubcommand(custom, setExitCode);
}
