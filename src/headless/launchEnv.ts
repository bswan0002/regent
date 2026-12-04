/**
 * The environment of a process regent launches for a Thread: a headless process or an attached
 * TUI. The adapter plugin's hooks and channel are inert without it.
 *
 * t3code's counterpart is the Claude query env (`apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts:1789-1799`,
 * commit 73c1866): the scrubbed host env (`src/env.ts`) plus the thread id
 * (`PortScanner.AGENT_THREAD_ENV`). regent adds the socket, the launch token, and its channel server's file,
 * so the in-harness adapter can reach the daemon (amendment 4 of #1); t3code serves its tools over
 * HTTP MCP instead. `REGENT_HEADLESS` marks a headless launch; a TUI leaves it unset.
 *
 * A role's `[launch] env` (#64) goes over the host env and under regent's variables, which a
 * role cannot name (`../harness/roleLaunch.ts`).
 *
 * The scrub drops the starting pane's identity, `REX_*` among it (#66, `../env.ts`). An attached
 * TUI passes the pane variables of the pane regent opened for it as `ownPane`; they go over the
 * host env and under the role's env, so a role that names a `REX_*` variable (the user's explicit
 * choice) still wins.
 *
 * An attached TUI's PATH is the role's, then the pane's, then the entries of its headless
 * process's PATH that those lack (#220). A role's PATH thus wins, as its other variables do, then
 * a PATH typed in a terminal, and a layout's pane with Rex's bare PATH still finds what the agent
 * found headless.
 */
import { mergePathEntries, scrubbedEnv } from "../env.ts";
import { entryFile, LAYOUT, REGENT_ROOT } from "../regentFiles.ts";

/** The PATH of a headless launch with the role's `[launch] env`: the daemon's, or the role's own. */
export const launchPath = (roleEnv: Readonly<Record<string, string>>): string | undefined =>
  scrubbedEnv(process.env, roleEnv)["PATH"];

export const launchEnv = (input: {
  readonly threadId: string;
  readonly socketPath: string;
  /** The launch's token (`launchToken.ts`). */
  readonly token: string;
  /** Set for a headless process; unset for a TUI. */
  readonly headless: boolean;
  /** The role's `[launch] env`. */
  readonly roleEnv: Readonly<Record<string, string>>;
  /** The pane variables of the pane an attached TUI runs in (`ownPaneEnv`). */
  readonly ownPane?: Readonly<Record<string, string>>;
  /** For an attached TUI: the PATH its headless process gets, from the daemon. */
  readonly headlessPath?: string | undefined;
}): Record<string, string> => {
  const env = scrubbedEnv(process.env, {
    ...input.ownPane,
    ...input.roleEnv,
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
  });
  if (input.headlessPath !== undefined) {
    const path = mergePathEntries(input.roleEnv["PATH"], process.env["PATH"], input.headlessPath);
    if (path !== undefined) env["PATH"] = path;
  }
  return env;
};
