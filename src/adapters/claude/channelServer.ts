/**
 * The Claude Adapter's channel server: the stdio MCP server in regent's Claude plugin
 * (`plugins/regent/.mcp.json`). In a session regent launched (`REGENT_THREAD` set) it handshakes
 * with the Daemon and serves `regent_send` and `regent_threads`. In any other session it serves
 * no tools, so Ben's own Claude sessions are unaffected (#1, story 56).
 *
 * It declares the `claude/channel` capability so that an Attached session can receive Messages
 * as channel notifications. Pushing them arrives with Attach (#9, #10); Headless sessions get
 * their Messages from the Driver, and their Adapter only serves tools (#1, "Adapters").
 *
 * Ported from the relay spike's channel server (`~/Dev/relay/spike/claude-marketplace/plugins/relay/server.ts`),
 * with its defects fixed (`docs/research/harness-integration-notes.md`):
 * - `ben` is a real recipient, so agents never report him offline (`AgentLink`).
 * - It runs with `node` on an absolute path, not `bun --cwd`, so it keeps the session's cwd.
 * - Shutdown is detected from the transport closing plus a parent-pid watchdog, never from stdin
 *   events alone, which Bun fired spuriously.
 *
 * Follows t3code's `alwaysLoad` treatment (`apps/server/src/mcp/toolkits/message/tools.ts`,
 * commit 73c1866): both tools carry `_meta: {"anthropic/alwaysLoad": true}`, so Claude Code does
 * not defer them behind ToolSearch. Deviation: t3code serves its tools with `effect/ai`'s
 * `McpServer` over HTTP. regent's server must speak stdio, declare an experimental capability,
 * and send a custom notification method, which the MCP SDK's low-level `Server` supports.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import * as Effect from "effect/Effect";
import { BUILD_VERSION } from "../../protocol.ts";
import * as AgentLink from "../AgentLink.ts";

/** Keeps Claude Code from deferring the tools behind ToolSearch. */
const ALWAYS_LOAD = { "anthropic/alwaysLoad": true } as const;

export interface ChannelEnv {
  readonly REGENT_THREAD?: string | undefined;
  readonly REGENT_TOKEN?: string | undefined;
  readonly REGENT_SOCKET?: string | undefined;
  /** Claude Code gives every MCP server its session id. */
  readonly CLAUDE_CODE_SESSION_ID?: string | undefined;
}

export interface ChannelServer {
  readonly server: Server;
  /** Whether regent launched this session, so the tools are served. */
  readonly enabled: boolean;
  /** Connects the server and handshakes with the Daemon. */
  readonly start: (transport: Transport) => Promise<void>;
  readonly close: () => Promise<void>;
}

const log = (line: string) => process.stderr.write(`regent channel: ${line}\n`);

export const makeChannelServer = (
  env: ChannelEnv,
  overrides: Pick<AgentLink.AgentLinkOptions, "protocol" | "build"> = {},
): ChannelServer => {
  const threadId = env.REGENT_THREAD ?? "";
  const token = env.REGENT_TOKEN ?? "";
  const socketPath = env.REGENT_SOCKET ?? "";
  const enabled = threadId !== "" && token !== "" && socketPath !== "";
  const link = enabled
    ? AgentLink.make({
        socketPath,
        threadId,
        token,
        harness: "claude",
        session: () => env.CLAUDE_CODE_SESSION_ID,
        ...overrides,
      })
    : undefined;

  const server = new Server(
    { name: "regent", version: BUILD_VERSION },
    {
      capabilities: enabled ? { tools: {}, experimental: { "claude/channel": {} } } : { tools: {} },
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
              _meta: ALWAYS_LOAD,
            },
            {
              name: AgentLink.THREADS_TOOL,
              description: AgentLink.THREADS_DESCRIPTION,
              inputSchema: AgentLink.THREADS_INPUT_SCHEMA as unknown as {
                type: "object";
                properties: Record<string, object>;
              },
              annotations: { readOnlyHint: true },
              _meta: ALWAYS_LOAD,
            },
          ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    const text = (value: unknown) => (typeof value === "string" ? value : undefined);
    let reply: AgentLink.ToolReply;
    if (link === undefined) {
      reply = {
        text: "regent tools work only in sessions regent launched.",
        isError: true,
      };
    } else if (request.params.name === AgentLink.SEND_TOOL) {
      const to = text(args["to"]);
      const body = text(args["body"]);
      const mode = text(args["mode"]);
      const clientRequestId = text(args["client_request_id"]);
      reply =
        to === undefined || body === undefined
          ? { text: "regent_send needs `to` and `body`.", isError: true }
          : await Effect.runPromise(
              link.send({
                to,
                body,
                ...(mode === undefined ? {} : { mode }),
                ...(clientRequestId === undefined ? {} : { client_request_id: clientRequestId }),
              }),
            );
    } else if (request.params.name === AgentLink.THREADS_TOOL) {
      reply = await Effect.runPromise(link.threads);
    } else {
      reply = { text: `No regent tool named ${request.params.name}.`, isError: true };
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
      if (link === undefined) return;
      const state = await Effect.runPromise(link.handshake);
      if (state.state === "connected") log(`connected to the Daemon for Thread ${threadId}`);
      else log(`${state.state}: ${state.reason}`);
    },
    close: async () => {
      if (link !== undefined) await Effect.runPromise(link.close);
      await server.close();
    },
  };
};
