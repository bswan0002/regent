/**
 * The Codex adapter (ADR-0012): a stdio MCP server the Codex driver puts in its thread's config
 * (`mcp_servers.regent`), serving regent's agent tools (`../stdioToolServer.ts`).
 *
 * Codex passes its own env to no stdio MCP server, so the driver sets `REGENT_THREAD`,
 * `REGENT_TOKEN`, and `REGENT_SOCKET` in the server's `env` (Codex spike, Q3 #4). The session
 * that proves the Thread comes with each call instead: Codex puts the calling thread's id in
 * `_meta["x-codex-turn-metadata"].thread_id`, the counterpart of Claude's
 * `CLAUDE_CODE_SESSION_ID`. A nested `codex` started from the agent's shell inherits the token
 * but calls as its own thread, so the daemon refuses it (`agentIdentity.ts`).
 *
 * There is no push: Codex shows the model no MCP notification (Codex spike, Q3 #5), and the
 * driver delivers Messages through the app-server, so the server only serves tools.
 */
import { CODEX_HARNESS } from "../../codex/harness.ts";
import type * as AgentLink from "../AgentLink.ts";
import { makeStdioToolServer, type StdioAdapterEnv } from "../stdioToolServer.ts";

/** The calling Codex thread's id, from a tool call's `_meta`. */
const callingThread = (meta: unknown): string | undefined => {
  if (typeof meta !== "object" || meta === null) return undefined;
  const turn = (meta as Record<string, unknown>)["x-codex-turn-metadata"];
  if (typeof turn !== "object" || turn === null) return undefined;
  const threadId = (turn as Record<string, unknown>)["thread_id"];
  return typeof threadId === "string" && threadId.length > 0 ? threadId : undefined;
};

export const makeCodexAdapterServer = (
  env: StdioAdapterEnv,
  overrides: Pick<AgentLink.AgentLinkOptions, "protocol" | "build"> = {},
) =>
  makeStdioToolServer(env, {
    harness: "codex",
    subagentTool: CODEX_HARNESS.subagentTool,
    sessionOf: callingThread,
    noSession:
      "Regent cannot tell which Codex thread made this call (no x-codex-turn-metadata), so it cannot act for it.",
    overrides,
  });
