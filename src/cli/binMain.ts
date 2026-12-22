/**
 * The CLI's production adapter, which `bin/regent.ts` loads after turning on the compile cache: the only CLI code that reads
 * `process.argv` and `process.cwd()`, reads `process.env` for the CLI, and sets `process.exitCode`. A custom subcommand runs here, outside the in-process runner.
 */
// @effect-diagnostics-next-line nodeBuiltinImport:off -- The executable's private handoff descriptor.
import * as NodeFS from "node:fs";
import * as Schema from "effect/Schema";
import { FollowState } from "./follow.ts";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as CliHost from "./CliHost.ts";
import { findCustomSubcommand, runCustomSubcommand } from "./customSubcommand.ts";
import { builtinNames, runBuiltin } from "./main.ts";
import { processLauncher } from "../client/ensureDaemon.ts";

const argv = process.argv.slice(2);
// Only these read-only commands outlive their Daemon. Neither uses stdin.
const resume =
  process.env["REGENT_CLI_RESUME"] === "1" && (argv[0] === "list" || argv[0] === "wait")
    ? Schema.decodeSync(Schema.fromJsonString(FollowState))(NodeFS.readFileSync(0, "utf8"))
    : undefined;
delete process.env["REGENT_CLI_RESUME"];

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
        ...(resume && resume.command === argv[0] ? { resume } : {}),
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
