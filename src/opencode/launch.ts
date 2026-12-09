/**
 * The `opencode serve` command line and config, the TUI attach opens, and an OpenCode role's
 * `[launch]` table (#64), for ADR-0022.
 *
 * A role's args go to `opencode serve`, which serves both modes, so they can carry only
 * OpenCode's global flags, such as `--log-level`. Everything else about a session is set through
 * the server's API, per session: its model, permission rules, and instructions. A role changes
 * OpenCode's config with `[launch] env` `OPENCODE_CONFIG_CONTENT`, which regent merges its own
 * MCP server into.
 *
 * t3code launches `opencode serve` with fixed arguments and no user args
 * (`OpenCodeRuntime.ts:632`, commit 73c1866), so the reserved list is regent's own: the flags
 * that pick the server's address or put the CLI in another mode, and those that print and exit.
 */
import type { AttachSpec } from "../harness/HarnessDefinition.ts";
import { makeRoleLaunch } from "../harness/roleLaunch.ts";
import { OPENCODE_MCP_SERVER } from "./policy.ts";

export const OPENCODE_ROLE_LAUNCH = makeRoleLaunch({
  harness: "opencode",
  reserved: [
    // The server's address and transport: the driver and an attached TUI connect through them.
    "--hostname",
    "--port",
    "--cors",
    "--service",
    "--stdio",
    // Flags that point the CLI at another server, or act on a session regent picks.
    "--standalone",
    "--server",
    "--session",
    "-s",
    "--continue",
    "-c",
    "--prompt",
    "-p",
    "--auto",
    // Flags that print and exit.
    "--help",
    "-h",
    "--version",
    "-v",
    "--wizard",
    "--completions",
  ],
});

/** The arguments after `serve --hostname 127.0.0.1 --port 0`. */
export const buildServeArgs = (launchArgs: ReadonlyArray<string>): ReadonlyArray<string> => [
  ...launchArgs,
];

/** regent's adapter as the server's config names it: a stdio MCP server and its env. */
export interface AdapterLaunch {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The server's `OPENCODE_CONFIG_CONTENT`: the role's own, if it set one, with regent's MCP server
 * under `mcp.servers.regent`. OpenCode merges it over the user's config files, which regent never
 * writes. Fails on a role's content that is not a JSON object.
 */
export const serverConfig = (
  roleContent: string | undefined,
  adapter: AdapterLaunch,
): string | { readonly invalid: string } => {
  let base: Record<string, unknown> = {};
  if (roleContent !== undefined && roleContent.trim().length > 0) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(roleContent);
    } catch {
      parsed = undefined;
    }
    if (!isRecord(parsed)) {
      return { invalid: "the role's OPENCODE_CONFIG_CONTENT is not a JSON object" };
    }
    base = parsed;
  }
  const mcp = isRecord(base["mcp"]) ? base["mcp"] : {};
  const servers = isRecord(mcp["servers"]) ? mcp["servers"] : {};
  return JSON.stringify({
    ...base,
    mcp: {
      ...mcp,
      servers: {
        ...servers,
        [OPENCODE_MCP_SERVER]: {
          type: "local",
          command: [adapter.command, ...adapter.args],
          environment: { ...adapter.env },
        },
      },
    },
  });
};

/**
 * The TUI that attach opens (ADR-0022): OpenCode's TUI as a second client of the Thread's running
 * server, on its session, in the workspace. The session holds the model and permission rules,
 * and the role's args went to the server, so the TUI gets nothing else.
 */
export const buildAttachArgs = (spec: AttachSpec): ReadonlyArray<string> => {
  if (spec.endpoint === undefined) {
    throw new Error("An OpenCode TUI needs the server's endpoint to join.");
  }
  return ["--server", spec.endpoint, "--session", spec.sessionRef, spec.cwd];
};
