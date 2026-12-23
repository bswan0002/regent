/**
 * The environment of a process regent launches for a Thread: a headless process or an attached
 * TUI. The adapter plugin's hooks and channel are inert without it.
 *
 * A Thread has one launch environment, which the daemon builds (#497): `threadEnv`, the daemon's
 * own environment, then the role's `[launch] env` (#64) on top, the role's PATH before the
 * daemon's. A headless launch and an attached TUI start from the same one. The daemon's
 * environment holds its login shell's PATH (#480, `../daemon/loginShellPath.ts`).
 *
 * t3code's counterpart has one source too: `fixPath` (`apps/server/src/os-jank.ts:141`, commit
 * 73c1866) reads the login shell's environment into the server's once, and every child starts
 * from it: a provider with `environment ?? process.env` (`provider/ClaudeProvider.ts:685`), an
 * integrated terminal with the server's env plus its own overrides (`terminal/Manager.ts:1743`,
 * `createTerminalSpawnEnv`). Its Claude query env (`Adapters/ClaudeAdapterV2.ts:1789-1799`) is that
 * env scrubbed (`../env.ts`) plus the thread id. regent adds the socket, the launch token, and its
 * channel server's file, so the in-harness adapter can reach the daemon (amendment 4 of #1);
 * t3code serves its tools over HTTP MCP instead. `REGENT_HEADLESS` marks a headless launch; a TUI
 * leaves it unset.
 *
 * Deviation: t3code owns its terminals, so it never has a pane to reconcile. Rex opens an attached
 * TUI's pane, and its environment is Rex's, whose PATH puts `/usr/bin` before Homebrew's. The
 * wrapper takes the Thread's environment from the daemon (`AttachLaunchEnv`), and the pane adds
 * only its terminal's kind, its color controls, and its own pane variables (`paneEnv`), never
 * PATH. The daemon's terminal kind and color controls are dropped even where the pane has none: a
 * daemon an agent's shell started holds that shell's `NO_COLOR`.
 *
 * Never taking the pane's PATH reverses #220, which put it first so that a PATH typed in a
 * terminal would win: in a layout's pane nothing was typed.
 *
 * A role's variables go over the daemon's and the pane's, so a role that names a `REX_*`
 * variable (the user's explicit choice) still wins, and under regent's, which a role cannot name
 * (`../harness/roleLaunch.ts`).
 */
import { mergePathEntries, PANE_DECIDED_VARIABLES, scrubbedEnv } from "../env.ts";
import { entryFile, LAYOUT, REGENT_ROOT } from "../regentFiles.ts";

/**
 * The variables `launchEnv` sets on each launch, which a daemon started from an agent's shell
 * holds as that agent's. None of them is the Thread's: an attached TUI must not inherit
 * `REGENT_HEADLESS`, nor an installed regent's launch a checkout's `REGENT_ROOT`.
 */
export const LAUNCH_VARIABLES: ReadonlyArray<string> = [
  "REGENT_THREAD",
  "REGENT_HEADLESS",
  "REGENT_SOCKET",
  "REGENT_TOKEN",
  "REGENT_CHANNEL_SERVER",
  "REGENT_CLI",
  "REGENT_ROOT",
  "REGENT_NODE",
];

/**
 * A Thread's launch environment, without regent's own variables: `base` (the daemon's
 * environment) scrubbed, then the role's `[launch] env`, whose PATH goes before `base`'s rather
 * than replacing it. The daemon builds it; only `base` is ever another process's in a test.
 */
export const threadEnv = (
  roleEnv: Readonly<Record<string, string>>,
  base: NodeJS.ProcessEnv = process.env,
): Record<string, string> => {
  const env = scrubbedEnv(base, roleEnv);
  for (const name of LAUNCH_VARIABLES) delete env[name];
  const path = mergePathEntries(roleEnv["PATH"], base["PATH"]);
  if (path === undefined) delete env["PATH"];
  else env["PATH"] = path;
  return env;
};

/** The PATH of a Thread's launches with the role's `[launch] env`: the role's, then the daemon's. */
export const launchPath = (roleEnv: Readonly<Record<string, string>>): string | undefined =>
  threadEnv(roleEnv)["PATH"];

export const launchEnv = (input: {
  readonly threadId: string;
  readonly socketPath: string;
  /** The launch's token (`launchToken.ts`). */
  readonly token: string;
  /** Set for a headless process; unset for a TUI. */
  readonly headless: boolean;
  /** The Thread's environment, from the daemon (`threadEnv`). */
  readonly thread: Readonly<Record<string, string>>;
  /** For an attached TUI: the variables of the pane it runs in (`paneEnv`). */
  readonly pane?: Readonly<Record<string, string>>;
  /** The variables the role's `[launch] env` names, already in `thread`: the pane's do not win. */
  readonly roleNames?: ReadonlyArray<string>;
}): Record<string, string> => {
  const env: Record<string, string> = { ...input.thread };
  if (input.pane !== undefined) {
    const roleNames = new Set(input.roleNames);
    for (const name of PANE_DECIDED_VARIABLES) if (!roleNames.has(name)) delete env[name];
    for (const [name, value] of Object.entries(input.pane)) {
      if (name !== "PATH" && !roleNames.has(name)) env[name] = value;
    }
  }
  return {
    ...env,
    REGENT_THREAD: input.threadId,
    ...(input.headless ? { REGENT_HEADLESS: "1" } : {}),
    REGENT_SOCKET: input.socketPath,
    REGENT_TOKEN: input.token,
    // The adapter plugin's channel launcher runs this file, from this regent's checkout or
    // package, on the daemon's own Node: a `node` on PATH may be too old.
    REGENT_CHANNEL_SERVER: entryFile("claudeChannel"),
    // The adapter plugin's Claude band (#491) runs this regent's CLI, on REGENT_NODE, for the
    // Thread's children: a `regent` on PATH may be another regent, or none.
    REGENT_CLI: entryFile("cli"),
    // A launcher from before #398 reads only this. Claude reads a local plugin in place, so an
    // unpulled checkout's launcher can meet this daemon (#471). Only a checkout has its `.ts`.
    // Remove once no such launcher can run.
    ...(LAYOUT === "checkout" ? { REGENT_ROOT } : {}),
    REGENT_NODE: process.execPath,
  };
};
