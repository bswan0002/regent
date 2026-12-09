import { makeRoleLaunch } from "../harness/roleLaunch.ts";
import { entryFile } from "../regentFiles.ts";

/** regent's pi adapter, loaded into every session regent starts or attaches. */
export const PI_ADAPTER_EXTENSION = entryFile("piExtension");

/** A Thread's effort as pi takes it: `--thinking`, which pi applies over a model's `:level`. */
const thinking = (effort: string | undefined): ReadonlyArray<string> =>
  effort === undefined ? [] : ["--thinking", effort];

/**
 * The `pi --mode rpc` command line.
 *
 * Adapted from t3code `buildPiRpcLaunch` (`packages/provider-pi/src/server/mcpInjection.ts:249-324`,
 * commit 73c1866), MIT, see THIRD_PARTY_NOTICES.md. Kept: the order `--mode rpc --session <file>`
 * first. Deviations:
 * - regent runs the user's own `pi` launcher with their packages (#1, story 35), so there are no
 *   generated extensions, MCP credentials, or tool restrictions to append. The one extension
 *   added is regent's own adapter, from the repo path (`src/adapters/pi/extension.ts`, #6).
 * - A role's `[launch] args` (#64) follow regent's own flags and precede the adapter's `-e`.
 *   They are checked when the role is validated (`PI_ROLE_LAUNCH`), not here.
 * - `--model` is passed on every launch, as #1 asks of Claude, so a resumed session never
 *   runs on whatever model pi last used. Only a Thread whose first launch has not reported
 *   pi's default yet has none (#245).
 */
export const buildPiRpcLaunch = (input: {
  readonly sessionPath: string | undefined;
  readonly model: string | undefined;
  /** pi's thinking level (#808), which beats a `provider/id:level` suffix on the model. */
  readonly effort?: string | undefined;
  /** The role's `[launch] args`. */
  readonly launchArgs: ReadonlyArray<string>;
  /** The adapter extension, loaded with `-e`. */
  readonly extensionPath?: string;
}): ReadonlyArray<string> => [
  "--mode",
  "rpc",
  ...(input.sessionPath === undefined ? [] : ["--session", input.sessionPath]),
  ...(input.model === undefined ? [] : ["--model", input.model]),
  ...thinking(input.effort),
  ...input.launchArgs,
  ...(input.extensionPath === undefined ? [] : ["-e", input.extensionPath]),
];

/**
 * The `pi` TUI command line for attach (#1, story 45): `pi --session <file>`, on the Thread's
 * model, with regent's adapter. pi restores the session's cwd itself (handoff spike, pi 1).
 */
export const buildPiAttachLaunch = (input: {
  readonly sessionPath: string;
  readonly model: string | undefined;
  /** pi's thinking level (#808). */
  readonly effort?: string | undefined;
  /** The role's `[launch] args`. */
  readonly launchArgs: ReadonlyArray<string>;
  /** regent's adapter. Absent: none. */
  readonly extensionPath?: string;
}): ReadonlyArray<string> => [
  "--session",
  input.sessionPath,
  ...(input.model === undefined ? [] : ["--model", input.model]),
  ...thinking(input.effort),
  ...input.launchArgs,
  ...(input.extensionPath === undefined ? [] : ["-e", input.extensionPath]),
];

/**
 * A pi role's `[launch]` table. The reserved flags are t3code's (`RESERVED_PI_LAUNCH_ARGUMENTS`,
 * `mcpInjection.ts:15-33`, commit 73c1866), plus `--model`, which regent sets on every launch,
 * `--provider`, which would change how pi reads it, and `--no-extensions`, which would unload
 * regent's adapter. t3code lets a launch set both: its pi settings have no model of their own.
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
