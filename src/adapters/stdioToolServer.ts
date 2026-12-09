/**
 * A stdio MCP server serving regent's agent tools, for a harness whose driver delivers Messages
 * itself and needs only the tools from its adapter: Codex (ADR-0012) and OpenCode (ADR-0022).
 * The driver puts the server in the harness's config with `REGENT_THREAD`, `REGENT_TOKEN`, and
 * `REGENT_SOCKET` in its env; each harness says how a call names its session.
 *
 * Follows the Claude channel server (`./claude/channelServer.ts`) and t3code's
 * `T3CODE_THREAD_ID` in `mcp_servers.*.env` (`CodexAdapterV2.ts:1728-1810`, commit 73c1866).
 * Deviation: t3code serves its tools over HTTP MCP with a bearer token and binds the session
 * when it issues the token; regent's server is stdio, as its Claude one is.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import * as Effect from "effect/Effect";
import { BUILD_VERSION } from "../protocol.ts";
import type { HarnessName } from "../harness/HarnessDefinition.ts";
import * as AgentLink from "./AgentLink.ts";

export interface StdioAdapterEnv {
  readonly REGENT_THREAD?: string | undefined;
  readonly REGENT_TOKEN?: string | undefined;
  readonly REGENT_SOCKET?: string | undefined;
}

export interface StdioToolServer {
  readonly server: Server;
  readonly enabled: boolean;
  readonly start: (transport: Transport) => Promise<void>;
  readonly close: () => Promise<void>;
}

export interface StdioToolServerOptions {
  readonly harness: HarnessName;
  readonly subagentTool: string | undefined;
  /** The harness session a tool call comes from, read from its `_meta`, or undefined. */
  readonly sessionOf: (meta: unknown) => string | undefined;
  /** What the agent is told when a call names no session. */
  readonly noSession: string;
  readonly overrides?: Pick<AgentLink.AgentLinkOptions, "protocol" | "build">;
}

export const makeStdioToolServer = (
  env: StdioAdapterEnv,
  options: StdioToolServerOptions,
): StdioToolServer => {
  const threadId = env.REGENT_THREAD ?? "";
  const token = env.REGENT_TOKEN ?? "";
  const socketPath = env.REGENT_SOCKET ?? "";
  const enabled = threadId !== "" && token !== "" && socketPath !== "";
  /** The session the last call came from. */
  let session: string | undefined;
  const link = enabled
    ? AgentLink.make({
        socketPath,
        threadId,
        token,
        harness: options.harness,
        session: () => session,
        ...options.overrides,
      })
    : undefined;

  const server = new Server(
    { name: "regent", version: BUILD_VERSION },
    {
      capabilities: { tools: {} },
      ...(enabled ? { instructions: AgentLink.agentInstructions(options.subagentTool) } : {}),
    },
  );

  const tools = AgentLink.agentTools(options.subagentTool);

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools:
      link === undefined
        ? []
        : tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema as unknown as {
              type: "object";
              properties: Record<string, object>;
            },
            ...(tool.readOnly ? { annotations: { readOnlyHint: true } } : {}),
          })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    const calling = options.sessionOf(request.params._meta);
    const tool = tools.find((candidate) => candidate.name === request.params.name);
    let reply: AgentLink.ToolReply;
    if (link === undefined) {
      reply = { text: "Regent tools work only in sessions Regent launched.", isError: true };
    } else if (calling === undefined) {
      reply = { text: options.noSession, isError: true };
    } else if (tool === undefined) {
      reply = { text: `No Regent tool named ${request.params.name}.`, isError: true };
    } else {
      if (session !== undefined && session !== calling) {
        // Another session: drop the connection, so the next handshake proves the new one.
        await Effect.runPromise(link.close);
      }
      session = calling;
      reply = await Effect.runPromise(tool.run(link, args));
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

/**
 * Runs a stdio tool server as a process's entry. It exits when the harness goes away: the
 * transport closing (stdin reaching its end) is the usual signal, and a parent-pid watchdog covers
 * a parent that died without closing the pipe, as the Claude channel server's entry does.
 */
export const runStdioToolServer = async (adapter: StdioToolServer, name: string) => {
  const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
  /** How often the watchdog checks the parent. `REGENT_WATCHDOG_MS` overrides it for tests. */
  const watchdogMs = Number(process.env["REGENT_WATCHDOG_MS"] ?? 1_000);
  const parent = process.ppid;
  let stopping = false;
  const shutdown = (why: string) => {
    if (stopping) return;
    stopping = true;
    process.stderr.write(`regent ${name} adapter: shutting down (${why})\n`);
    void adapter
      .close()
      .catch(() => undefined)
      .finally(() => process.exit(0));
  };
  adapter.server.onclose = () => shutdown("transport closed");
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
  // @effect-diagnostics-next-line globalTimers:off -- A plain unref'd Node timer outside any Effect runtime.
  setInterval(() => {
    if (process.ppid !== parent || process.ppid === 1) shutdown("parent exited");
  }, watchdogMs).unref();
  process.stdin.once("end", () => shutdown("stdin ended"));
  await adapter.start(new StdioServerTransport());
};
