/**
 * The Claude adapter's channel server: the stdio MCP server in regent's Claude plugin. The
 * plugin's launcher (`plugins/regent/channel/regent-channel.pl`) runs the file regent names in
 * `REGENT_CHANNEL_SERVER`, because the plugin Claude Code reads may hold none of regent's files.
 * In a session regent launched (`REGENT_THREAD` set) it handshakes with the daemon and serves
 * `regent_send` and `regent_threads`. In any other session it serves no tools, so the user's own
 * Claude sessions are unaffected (#1, story 56).
 *
 * It declares the `claude/channel` capability so that an attached session receives Messages as
 * channel notifications (#10). In an attached TUI (no `REGENT_HEADLESS`) it registers as the
 * Thread's live adapter once Claude Code has initialized it, and pushes each delivery the daemon
 * sends it; a push wakes an idle TUI, or waits for the running turn to end (channels cannot
 * steer, so the daemon never asks it to). The hooks, not the channel, report the turn the push
 * starts. Headless sessions get their Messages from the driver, and their adapter only serves
 * tools (#1, "adapters").
 *
 * Ported from the relay spike's channel server (`~/Dev/relay/spike/claude-marketplace/plugins/relay/server.ts`),
 * with its defects fixed (`docs/research/harness-integration-notes.md`):
 * - `human` is a real recipient, so agents never report them offline (`AgentLink`).
 * - It runs with `node` on an absolute path, not `bun --cwd`, so it keeps the session's cwd.
 * - Without regent's env the launcher serves a tool-less MCP server itself, so the user's own sessions
 *   never start Node or show the plugin as failed.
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
import * as Fiber from "effect/Fiber";
import { BUILD_VERSION } from "../../protocol.ts";
import type { AdapterFrame } from "../AdapterHub.ts";
import * as AgentLink from "../AgentLink.ts";
import { CLAUDE_HARNESS } from "../../claude/harness.ts";

/** The notification Claude Code shows the model as `<channel source="regent" …>`. */
const CHANNEL_NOTIFICATION = "notifications/claude/channel";

/** Keeps Claude Code from deferring the tools behind ToolSearch. */
const ALWAYS_LOAD = { "anthropic/alwaysLoad": true } as const;

export interface ChannelEnv {
  readonly REGENT_THREAD?: string | undefined;
  readonly REGENT_TOKEN?: string | undefined;
  readonly REGENT_SOCKET?: string | undefined;
  /** Set for a headless launch, whose Messages come from the driver. */
  readonly REGENT_HEADLESS?: string | undefined;
  /** Claude Code gives every MCP server its session id. */
  readonly CLAUDE_CODE_SESSION_ID?: string | undefined;
}

export interface ChannelServer {
  readonly server: Server;
  /** Whether regent launched this session, so the tools are served. */
  readonly enabled: boolean;
  /** Connects the server and handshakes with the daemon. */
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
      ...(enabled
        ? { instructions: AgentLink.agentInstructions(CLAUDE_HARNESS.subagentTool) }
        : {}),
    },
  );

  const tools = AgentLink.agentTools(CLAUDE_HARNESS.subagentTool);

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
            _meta: ALWAYS_LOAD,
          })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    const tool = tools.find((candidate) => candidate.name === request.params.name);
    let reply: AgentLink.ToolReply;
    if (link === undefined) {
      reply = {
        text: "Regent tools work only in sessions Regent launched.",
        isError: true,
      };
    } else if (tool === undefined) {
      reply = { text: `No Regent tool named ${request.params.name}.`, isError: true };
    } else {
      reply = await Effect.runPromise(tool.run(link, args));
    }
    return {
      content: [{ type: "text", text: reply.text }],
      ...(reply.isError ? { isError: true } : {}),
    };
  });

  /**
   * The last delivery handed to Claude Code. It outlives a lost connection to the daemon, so the
   * reconnect reports it, and the daemon settles what the lost connection dropped (#650).
   */
  let handed: string | null = null;

  /**
   * Pushes a delivery to Claude Code. Interrupts never come: an attached TUI cannot be stopped.
   * The headline goes first, since the transcript shows only the first line (#504). A push counts
   * as handed from when it goes to the stdio transport, so a reconnect during the write does not
   * call it lost and push it twice; a write that fails takes it back.
   */
  const onFrame = (frame: AdapterFrame) => {
    if (frame.type !== "deliver") return;
    const before = handed;
    handed = frame.deliveryId;
    const content =
      frame.headline === undefined ? frame.prompt : `${frame.headline}\n\n${frame.prompt}`;
    server
      .notification({
        method: CHANNEL_NOTIFICATION,
        // Meta keys may hold letters, digits, and underscores only.
        params: { content, meta: { delivery_id: frame.deliveryId } },
      })
      .catch((error: unknown) => {
        if (handed === frame.deliveryId) handed = before;
        log(`a delivery was not pushed: ${String(error)}`);
      });
  };

  const attached = link !== undefined && (env.REGENT_HEADLESS ?? "") === "";
  let listening: Fiber.Fiber<void> | undefined;
  if (attached) {
    // Claude Code reads channel notifications only once it has initialized the server.
    server.oninitialized = () => {
      listening ??= Effect.runFork(
        link
          .listen(onFrame, () => handed)
          .pipe(
            Effect.andThen(
              Effect.sync(() => {
                log("a newer adapter for the Thread took over");
              }),
            ),
          ),
      );
    };
  }

  return {
    server,
    enabled,
    start: async (transport) => {
      await server.connect(transport);
      if (link === undefined) return;
      const state = await Effect.runPromise(link.handshake);
      if (state.state === "connected") log(`connected to the daemon for Thread ${threadId}`);
      else log(`${state.state}: ${state.reason}`);
    },
    close: async () => {
      if (listening !== undefined) await Effect.runPromise(Fiber.interrupt(listening));
      if (link !== undefined) await Effect.runPromise(link.close);
      await server.close();
    },
  };
};
