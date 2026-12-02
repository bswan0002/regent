// @effect-diagnostics-next-line nodeBuiltinImport:off -- Resolves the Adapter extension's path once, at module load.
import * as NodePath from "node:path";
import { makeRoleLaunch } from "../harness/roleLaunch.ts";

/** regent's pi Adapter, loaded into every session regent starts or Attaches. */
export const PI_ADAPTER_EXTENSION = NodePath.resolve(
  import.meta.dirname,
  "../adapters/pi/extension.ts",
);

/**
 * The `pi --mode rpc` command line.
 *
 * Adapted from t3code `buildPiRpcLaunch` (`packages/provider-pi/src/server/mcpInjection.ts:249-324`,
 * commit 73c1866), MIT, see THIRD_PARTY_NOTICES.md. Kept: the order `--mode rpc --session <file>`
 * first. Deviations:
 * - regent runs Ben's own `pi` launcher with his packages (#1, story 35), so there are no
 *   generated extensions, MCP credentials, or tool restrictions to append. The one extension
 *   added is regent's own Adapter, from the repo path (`src/adapters/pi/extension.ts`, #6).
 * - A Role's `[launch] args` (#64) follow regent's own flags and precede the Adapter's `-e`.
 *   They are checked when the Role is validated (`PI_ROLE_LAUNCH`), not here.
 * - `--model` is passed on every launch, as #1 asks of Claude, so a resumed session never
 *   runs on whatever model pi last used. Only a Thread whose first launch has not reported
 *   pi's default yet has none (#245).
 */
export const buildPiRpcLaunch = (input: {
  readonly sessionPath: string | undefined;
  /** Undefined: pi's own default (#245). */
  readonly model: string | undefined;
  /** The Role's `[launch] args`. */
  readonly launchArgs: ReadonlyArray<string>;
  /** The Adapter extension, loaded with `-e`. */
  readonly extensionPath?: string;
}): ReadonlyArray<string> => [
  "--mode",
  "rpc",
  ...(input.sessionPath === undefined ? [] : ["--session", input.sessionPath]),
  ...(input.model === undefined ? [] : ["--model", input.model]),
  ...input.launchArgs,
  ...(input.extensionPath === undefined ? [] : ["-e", input.extensionPath]),
];

/**
 * The `pi` TUI command line for Attach (#1, story 45): `pi --session <file>`, on the Thread's
 * model, with regent's Adapter. pi restores the session's cwd itself (handoff spike, pi 1).
 */
export const buildPiAttachLaunch = (input: {
  readonly sessionPath: string;
  readonly model: string | undefined;
  /** The Role's `[launch] args`. */
  readonly launchArgs: ReadonlyArray<string>;
  /** regent's Adapter. Absent: none. */
  readonly extensionPath?: string;
}): ReadonlyArray<string> => [
  "--session",
  input.sessionPath,
  ...(input.model === undefined ? [] : ["--model", input.model]),
  ...input.launchArgs,
  ...(input.extensionPath === undefined ? [] : ["-e", input.extensionPath]),
];

/**
 * A pi Role's `[launch]` table. The reserved flags are t3code's (`RESERVED_PI_LAUNCH_ARGUMENTS`,
 * `mcpInjection.ts:15-33`, commit 73c1866), plus `--model`, which regent sets on every launch,
 * `--provider`, which would change how pi reads it, and `--no-extensions`, which would unload
 * regent's Adapter. t3code lets a launch set both: its pi settings have no model of their own.
 */
export const PI_ROLE_LAUNCH = makeRoleLaunch({
  harness: "pi",
  reserved: [
    "--continue",
    "-c",
    "--export",
    "--fork",
    "--help",
    "-h",
    "--list-models",
    "--mode",
    "--model",
    "--provider",
    "--no-extensions",
    "-ne",
    "--no-session",
    "--print",
    "-p",
    "--resume",
    "-r",
    "--session",
    "--session-id",
    "--version",
    "-v",
  ],
});
