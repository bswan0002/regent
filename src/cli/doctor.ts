/** `regent doctor`: prints each setup check and its fix, and exits nonzero when one fails. */
import * as NodeOS from "node:os";
import { Command, Flag } from "effect/cli";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import { defaultConfigDir } from "../config/Config.ts";
import { type Check, currentHost, type Report, runDoctor } from "../doctor/doctor.ts";
import { BUN_VERSION } from "../regentFiles.ts";
import { CliHost } from "./CliHost.ts";
import { ExitCode, jsonFlag, printJson } from "./output.ts";

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

const LABEL: Record<Check["status"], string> = { ok: "ok  ", warn: "warn", fail: "FAIL" };

/** One line per check, with its fix indented below it. Warnings alone still pass. */
export const formatReport = (report: Report): string => {
  const lines: Array<string> = [];
  for (const check of report.checks) {
    lines.push(`${LABEL[check.status]}  ${check.id}: ${check.summary}`);
    if (check.fix !== undefined && check.status !== "ok") {
      lines.push(
        ...check.fix
          .split("\n")
          .map((line, index) => `      ${index === 0 ? "fix: " : "     "}${line}`),
      );
    }
  }
  const failed = report.checks.filter((check) => check.status === "fail").length;
  const warned = report.checks.filter((check) => check.status === "warn").length;
  lines.push(
    "",
    failed > 0
      ? `${failed} failed, ${plural(warned, "warning")}.`
      : warned > 0
        ? `All checks passed, with ${plural(warned, "warning")}.`
        : "All checks passed.",
  );
  return lines.join("\n");
};

/** The machine doctor checks: this process's, with the CLI host's environment and directories. */
export const cliDoctorHost = Effect.gen(function* () {
  const { env, paths } = yield* CliHost;
  return yield* currentHost({
    env,
    // As `NodeOS.homedir()` reads it, but from the host's environment.
    home: env["HOME"] ?? NodeOS.homedir(),
    nodeVersion: process.versions.node,
    bunVersion: BUN_VERSION,
    stateDir: paths.stateDir,
    configDir: defaultConfigDir(env),
  });
});

/** Prints doctor's report, and exits nonzero when a check failed. */
export const printReport = Effect.fn("cli/doctor.printReport")(function* (
  report: Report,
  json: boolean,
) {
  yield* json ? printJson(report) : Console.log(formatReport(report));
  if (!report.ok) return yield* new ExitCode({ code: 1 });
});

const fixFlag = Flag.Boolean("fix").pipe(
  Flag.withDescription(
    "Settle each delivery stuck in an attached Thread's queue from its TUI's transcript, as a detach would, and leave the TUI open. Off by default.",
  ),
  Flag.withDefault(false),
);

export const doctorCommand = Command.make("doctor", { json: jsonFlag, fix: fixFlag }).pipe(
  Command.withDescription(
    "Check Regent's setup: Node, Claude Code, pi, Codex, OpenCode, Rex, the adapters, the daemon, and Claude trust for each project, and that no attached Thread's queue is stuck. Prints the fix for each problem; changes nothing, except that --fix settles stuck deliveries.",
  ),
  Command.withHandler(({ json, fix }) =>
    Effect.gen(function* () {
      yield* printReport(yield* runDoctor(yield* cliDoctorHost, undefined, { fix }), json);
    }),
  ),
);
