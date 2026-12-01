/**
 * How Claude Code is launched outside the Agent SDK: the `claude` executable, the Adapter
 * plugin, and the hidden TUI's and Attached TUI's command lines. The registry entry
 * (`./harness.ts`) reads these, so this file imports no Harness SDK and the CLI can load it.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Resolves the Adapter plugin's path once, at module load, and checks PATH synchronously.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { DriverError } from "../headless/Driver.ts";
import type { AttachSpec, BirthSpec } from "../harness/HarnessDefinition.ts";

/** The Adapter plugin, loaded into every session regent starts or births. */
export const ADAPTER_PLUGIN_DIR = NodePath.resolve(import.meta.dirname, "../../plugins/regent");

/** The `claude` on the launch's PATH, the installed CLI. */
export const findClaude = (env: Readonly<Record<string, string>>): string | undefined => {
  for (const dir of (env["PATH"] ?? "").split(NodePath.delimiter)) {
    if (dir === "") continue;
    const candidate = NodePath.join(dir, "claude");
    try {
      NodeFS.accessSync(candidate, NodeFS.constants.X_OK);
      return candidate;
    } catch {
      // Not here.
    }
  }
  return undefined;
};

export const noClaude = (operation: string) =>
  new DriverError({
    operation,
    detail: "no claude executable on PATH. Install Claude Code, or put it on the Daemon's PATH.",
  });

/** The hidden TUI's command line for a birth (#1, "Driver interface"; #11). */
export const birthArgv = (input: {
  readonly claude: string;
  readonly pluginDir: string;
  readonly spec: BirthSpec;
}): ReadonlyArray<string> => [
  input.claude,
  "--session-id",
  input.spec.sessionId,
  "--model",
  input.spec.model,
  "--permission-mode",
  input.spec.permissionMode,
  // The Adapter's hooks report the birth turn, as they do for the Driver's own sessions.
  "--plugin-dir",
  input.pluginDir,
  // The Role's `[launch] args` (#64), checked against `CLAUDE_ROLE_LAUNCH`.
  ...input.spec.launchArgs,
  // After `--`, so a first Message that starts with "-" is never read as a flag.
  "--",
  input.spec.prompt,
];

/**
 * The plugin whose channel an Attached TUI loads: the installed, allow-listed marketplace plugin
 * (`regent doctor` checks both). Channels need an installed plugin; a `--plugin-dir` one is
 * refused (turn spike, finding 9).
 */
const ADAPTER_CHANNEL = "plugin:regent@regent";

/**
 * The TUI's command line for Attach (#1, story 45): `claude --resume <session>` on the Thread's
 * model and Permission mode, with regent's channel, which delivers Messages while Attached. A
 * Thread with no session yet is born in the TUI with `--session-id` (#11's `regent new --attach`).
 * The wrapper runs it in the Thread's cwd.
 */
export const attachArgv = (input: { readonly spec: AttachSpec }): ReadonlyArray<string> => [
  ...(input.spec.newSession === true
    ? ["--session-id", input.spec.sessionRef]
    : ["--resume", input.spec.sessionRef]),
  "--model",
  input.spec.model,
  "--permission-mode",
  input.spec.permissionMode,
  "--channels",
  ADAPTER_CHANNEL,
  ...input.spec.launchArgs,
];
