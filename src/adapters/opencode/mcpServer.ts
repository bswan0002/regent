/**
 * The OpenCode adapter (ADR-0022): a stdio MCP server the OpenCode driver puts in its server's
 * config (`mcp.servers.regent`), serving regent's agent tools (`../stdioToolServer.ts`).
 *
 * One OpenCode server runs one Thread's session, so the driver names that session in the
 * adapter's env (`REGENT_OPENCODE_SESSION`), beside `REGENT_THREAD`, `REGENT_TOKEN`, and
 * `REGENT_SOCKET`: OpenCode names no session in a tool call. The driver picks the session id before
 * the server starts, so the env can carry it. A subagent session's calls come through the same
 * server and act for the Thread, as its own work.
 *
 * There is no push: the driver delivers Messages through the server's session inbox, so the
 * server only serves tools.
 */
import { OPENCODE_HARNESS } from "../../opencode/harness.ts";
import type * as AgentLink from "../AgentLink.ts";
import { makeStdioToolServer, type StdioAdapterEnv } from "../stdioToolServer.ts";

export interface OpenCodeAdapterEnv extends StdioAdapterEnv {
  readonly REGENT_OPENCODE_SESSION?: string | undefined;
}

export const makeOpenCodeAdapterServer = (
  env: OpenCodeAdapterEnv,
  overrides: Pick<AgentLink.AgentLinkOptions, "protocol" | "build"> = {},
) => {
  const session = env.REGENT_OPENCODE_SESSION;
  return makeStdioToolServer(env, {
    harness: "opencode",
    subagentTool: OPENCODE_HARNESS.subagentTool,
    sessionOf: () => (session === undefined || session === "" ? undefined : session),
    noSession:
      "Regent cannot tell which OpenCode session this server serves (no REGENT_OPENCODE_SESSION), so it cannot act for it.",
    overrides,
  });
};
