/**
 * How Claude Code is launched: the `claude` executable, the adapter plugin, and the attached
 * TUI's command line. The driver and the registry entry (`./harness.ts`) read these, so this
 * file imports no harness SDK and the CLI can load it.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Joins the adapter plugin's path once, at module load, and checks PATH synchronously.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { DriverError } from "../headless/Driver.ts";
import type { AttachSpec } from "../harness/HarnessDefinition.ts";
import { REGENT_ROOT } from "../regentFiles.ts";

/** The adapter plugin, loaded into every session regent starts. */
export const ADAPTER_PLUGIN_DIR = NodePath.join(REGENT_ROOT, "plugins", "regent");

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
    detail: "no claude executable on PATH. Install Claude Code, or put it on the daemon's PATH.",
  });

/**
 * The plugin whose channel an attached TUI loads: the installed, allow-listed marketplace plugin
 * (`regent doctor` checks both). Channels need an installed plugin; a `--plugin-dir` one is
 * refused (turn spike, finding 9).
 */
const ADAPTER_CHANNEL = "plugin:regent@regent";

/**
 * The TUI's command line for attach (#1, story 45): `claude --resume <session>` on the Thread's
 * model and permission mode, with regent's channel, which delivers Messages while attached. A
 * Thread with no session yet is born in the TUI with `--session-id` (#11's `regent create --attach`).
 * The wrapper runs it in the Thread's cwd.
 */
export const attachArgv = (input: { readonly spec: AttachSpec }): ReadonlyArray<string> => [
  ...(input.spec.newSession === true
    ? ["--session-id", input.spec.sessionRef]
    : ["--resume", input.spec.sessionRef]),
  ...(input.spec.model === undefined ? [] : ["--model", input.spec.model]),
  "--permission-mode",
  input.spec.permissionMode,
  "--channels",
  ADAPTER_CHANNEL,
  ...input.spec.launchArgs,
];
