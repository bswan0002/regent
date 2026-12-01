/**
 * The Codex Adapter (ADR-0012): a stdio MCP server the Codex Driver puts in its thread's config
 * (`mcp_servers.regent`), serving `regent_send` and `regent_threads`.
 *
 * Codex passes its own env to no stdio MCP server, so the Driver sets `REGENT_THREAD`,
 * `REGENT_TOKEN`, and `REGENT_SOCKET` in the server's `env` (Codex spike, Q3 #4). The session
 * that proves the Thread comes with each call instead: Codex puts the calling thread's id in
 * `_meta["x-codex-turn-metadata"].thread_id`, the counterpart of Claude's
 * `CLAUDE_CODE_SESSION_ID`. A nested `codex` started from the agent's shell inherits the token
 * but calls as its own thread, so the Daemon refuses it (`agentIdentity.ts`).
 *
 * There is no push: Codex shows the model no MCP notification (Codex spike, Q3 #5), and the
 * Driver delivers Messages through the app-server, so the server only serves tools.
 *
 * Follows the Claude channel server (`../claude/channelServer.ts`) and t3code's
 * `T3CODE_THREAD_ID` in `mcp_servers.*.env` (`CodexAdapterV2.ts:1728-1810`, commit 73c1866).
 * Deviation: t3code serves its tools over HTTP MCP with a bearer token and binds the session
 * when it issues the token; regent's server is stdio, as its Claude one is, and learns the
 * session from each call.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import * as Effect from "effect/Effect";
import { BUILD_VERSION } from "../../protocol.ts";
import * as AgentLink from "../AgentLink.ts";

export interface CodexAdapterEnv {
  readonly REGENT_THREAD?: string | undefined;
  readonly REGENT_TOKEN?: string | undefined;
  readonly REGENT_SOCKET?: string | undefined;
}

export interface CodexAdapterServer {
  readonly server: Server;
  readonly enabled: boolean;
  readonly start: (transport: Transport) => Promise<void>;
  readonly close: () => Promise<void>;
}

/** The calling Codex thread's id, from a tool call's `_meta`. */
const callingThread = (meta: unknown): string | undefined => {
  if (typeof meta !== "object" || meta === null) return undefined;
  const turn = (meta as Record<string, unknown>)["x-codex-turn-metadata"];
  if (typeof turn !== "object" || turn === null) return undefined;
  const threadId = (turn as Record<string, unknown>)["thread_id"];
  return typeof threadId === "string" && threadId.length > 0 ? threadId : undefined;
};

export const makeCodexAdapterServer = (
  env: CodexAdapterEnv,
  overrides: Pick<AgentLink.AgentLinkOptions, "protocol" | "build"> = {},
): CodexAdapterServer => {
  const threadId = env.REGENT_THREAD ?? "";
  const token = env.REGENT_TOKEN ?? "";
  const socketPath = env.REGENT_SOCKET ?? "";
  const enabled = threadId !== "" && token !== "" && socketPath !== "";
  /** The Codex thread the last call came from. One server serves one Codex thread. */
  let session: string | undefined;
  const link = enabled
    ? AgentLink.make({
        socketPath,
        threadId,
        token,
        harness: "codex",
        session: () => session,
        ...overrides,
      })
    : undefined;

  const server = new Server(
    { name: "regent", version: BUILD_VERSION },
    {
      capabilities: { tools: {} },
      ...(enabled ? { instructions: AgentLink.AGENT_INSTRUCTIONS } : {}),
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools:
      link === undefined
        ? []
        : [
            {
              name: AgentLink.SEND_TOOL,
              description: AgentLink.SEND_DESCRIPTION,
              inputSchema: AgentLink.SEND_INPUT_SCHEMA as unknown as {
                type: "object";
                properties: Record<string, object>;
              },
            },
            {
              name: AgentLink.THREADS_TOOL,
              description: AgentLink.THREADS_DESCRIPTION,
              inputSchema: AgentLink.THREADS_INPUT_SCHEMA as unknown as {
                type: "object";
                properties: Record<string, object>;
              },
              annotations: { readOnlyHint: true },
            },
          ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    const calling = callingThread(request.params._meta);
    let reply: AgentLink.ToolReply;
    if (link === undefined) {
      reply = { text: "regent tools work only in sessions regent launched.", isError: true };
    } else if (calling === undefined) {
      reply = {
        text: "regent cannot tell which Codex thread made this call (no x-codex-turn-metadata), so it cannot act for it.",
        isError: true,
      };
    } else {
      if (session !== undefined && session !== calling) {
        // Another Codex thread: drop the connection, so the next handshake proves the new one.
        await Effect.runPromise(link.close);
      }
      session = calling;
      if (request.params.name === AgentLink.SEND_TOOL) {
        reply = await Effect.runPromise(link.send(args));
      } else if (request.params.name === AgentLink.THREADS_TOOL) {
        reply = await Effect.runPromise(link.threads);
      } else {
        reply = { text: `No regent tool named ${request.params.name}.`, isError: true };
      }
    }
    return {
      content: [{ type: "text", text: reply.text }],
      ...(reply.isError ? { isError: true } : {}),
    };
  });

  return {
    server,
    enabled,
    start: async (transport) => {
      await server.connect(transport);
    },
    close: async () => {
      if (link !== undefined) await Effect.runPromise(link.close);
      await server.close();
    },
  };
};
