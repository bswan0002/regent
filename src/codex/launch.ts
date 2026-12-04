/**
 * The `codex app-server` command line, and a Codex role's `[launch]` table (#64).
 *
 * A role's args go to the app-server, which serves both modes (ADR-0012), so they mostly carry
 * Codex's own overrides: `-c key=value`, `--enable`, `--disable`. They precede regent's own
 * `-c`, so where both set a key, regent's wins. The thread's model, policy, sandbox, and MCP
 * servers are set per thread at `thread/start` and `thread/resume`, which outrank `-c`.
 *
 * t3code launches `codex app-server` with fixed arguments and no user args
 * (`apps/server/src/provider/codexLaunchArgs.ts:19-28`, commit 73c1866), so the reserved list
 * is regent's own: the flags that pick the transport and socket, which the driver and an
 * attached TUI rely on, its authentication, the model regent sets, and the ones that print and
 * exit or sign the user out.
 */
import type { AttachSpec } from "../harness/HarnessDefinition.ts";
import { makeRoleLaunch } from "../harness/roleLaunch.ts";
import { parseCodexModel } from "./policy.ts";

export const CODEX_ROLE_LAUNCH = makeRoleLaunch({
  harness: "codex",
  reserved: [
    // The transport and socket: regent's driver and an attached TUI connect through them.
    "--listen",
    "--stdio",
    "--remote",
    "--ws-auth",
    "--ws-token-file",
    "--ws-token-sha256",
    "--ws-shared-secret-file",
    "--ws-issuer",
    "--ws-audience",
    "--ws-max-clock-skew-seconds",
    // The workspace and the model, which regent sets per thread.
    "-C",
    "--cd",
    "-m",
    "--model",
    // Flags that print and exit, or change who is signed in.
    "--help",
    "-h",
    "--version",
    "-V",
    "--print-startup-config",
    "--startup-sign-out",
    "--startup-client-info",
  ],
});

/** Arguments after `app-server --listen unix://…`. */
export const buildAppServerArgs = (launchArgs: ReadonlyArray<string>): ReadonlyArray<string> => [
  ...launchArgs,
  // A TUI's update prompt would block it; the app-server asks the same of its clients.
  "-c",
  "check_for_update_on_startup=false",
];

/**
 * The TUI that attach opens (#60, ADR-0012): `codex resume` as a second client of the Thread's
 * running app-server, in the workspace. The model and effort are the Thread's, because the TUI
 * sends the user's typed turns with its own, which would otherwise come from the user's `~/.codex`. The
 * role's args went to the app-server, which already applies them, so the TUI gets none.
 */
export const buildAttachArgs = (spec: AttachSpec): ReadonlyArray<string> => {
  if (spec.endpoint === undefined) {
    throw new Error("A Codex TUI needs the app-server's endpoint to join.");
  }
  const { model, effort } = parseCodexModel(spec.model);
  return [
    "resume",
    spec.sessionRef,
    "--remote",
    spec.endpoint,
    "-C",
    spec.cwd,
    ...(model === undefined ? [] : ["-m", model]),
    ...(effort === undefined ? [] : ["-c", `model_reasoning_effort=${effort}`]),
    "-c",
    "check_for_update_on_startup=false",
  ];
};
