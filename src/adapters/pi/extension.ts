/**
 * The pi Adapter: a pi extension the pi Driver loads from this repo path with `-e` (#1,
 * "Adapters"). In a session regent launched (`REGENT_THREAD` set) it registers `regent_send` and
 * `regent_threads` and handshakes with the Daemon at `session_start`. In any other session it
 * does nothing, so Ben's own pi sessions are unaffected.
 *
 * Delivering Messages through the extension (`pi.sendMessage`) arrives with Attach (#9, #10):
 * Headless pi Threads get their Messages from the Driver's RPC prompt.
 *
 * Follows t3code's generated pi extension (`packages/provider-pi/src/server/mcpExtensionSource.ts`,
 * commit 73c1866):
 * - Tools are registered in the factory, because pi keeps the first registration of a name
 *   (`:503-521`), and the factory re-runs on session replacement.
 * - It warns instead of failing when its env is missing (`:417-427`), and retries a failed
 *   connection later rather than at load.
 * - `exposure: "direct"` keeps the tools loaded up front, pi's counterpart of Claude Code's
 *   `alwaysLoad`.
 * Deviations: t3code's extension is generated into a cache directory and bridges to an HTTP MCP
 * endpoint with a bearer token. regent's lives in the repo and talks to the Daemon socket through
 * the same `AgentLink` as the Claude Adapter, proving its Thread with the launch token and the
 * session file (`agentIdentity.ts`).
 */
import * as Effect from "effect/Effect";
import * as AgentLink from "../AgentLink.ts";

/** The parts of pi's `ExtensionAPI` this extension uses. */
export interface PiExtensionApi {
  readonly on: (
    event: "session_start" | "session_shutdown",
    handler: (event: unknown, ctx: PiContext) => Promise<void> | void,
  ) => void;
  readonly registerTool: (tool: PiTool) => void;
}

export interface PiContext {
  readonly hasUI?: boolean;
  readonly sessionManager: { readonly getSessionFile: () => string | undefined };
  readonly ui?: {
    readonly notify?: (message: string, level: "info" | "warning" | "error") => void;
  };
}

export interface PiToolResult {
  readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>;
  readonly details: Record<string, unknown>;
  readonly isError?: boolean;
}

export interface PiTool {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly promptSnippet?: string;
  readonly promptGuidelines?: ReadonlyArray<string>;
  readonly exposure?: "direct";
  readonly parameters: unknown;
  readonly execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: PiContext | undefined,
  ) => Promise<PiToolResult>;
}

export interface PiExtensionEnv {
  readonly REGENT_THREAD?: string | undefined;
  readonly REGENT_TOKEN?: string | undefined;
  readonly REGENT_SOCKET?: string | undefined;
}

const result = (reply: AgentLink.ToolReply): PiToolResult => ({
  content: [{ type: "text", text: reply.text }],
  details: {},
  ...(reply.isError ? { isError: true } : {}),
});

/** The extension, for an env and version overrides; pi calls the default export. */
export const makeExtension =
  (env: PiExtensionEnv, overrides: Pick<AgentLink.AgentLinkOptions, "protocol" | "build"> = {}) =>
  (pi: PiExtensionApi): void => {
    const threadId = env.REGENT_THREAD ?? "";
    const token = env.REGENT_TOKEN ?? "";
    const socketPath = env.REGENT_SOCKET ?? "";
    if (threadId === "") return;
    if (token === "" || socketPath === "") {
      pi.on("session_start", (_event, ctx) => {
        ctx.ui?.notify?.(
          "regent: REGENT_TOKEN or REGENT_SOCKET is missing, so regent tools are off.",
          "warning",
        );
      });
      return;
    }
    let session: string | undefined;
    const link = AgentLink.make({
      socketPath,
      threadId,
      token,
      harness: "pi",
      session: () => session,
      ...overrides,
    });
    const remember = (ctx: PiContext | undefined) => {
      const file = ctx?.sessionManager.getSessionFile();
      if (file !== undefined) session = file;
    };

    pi.registerTool({
      name: AgentLink.SEND_TOOL,
      label: "regent send",
      description: AgentLink.SEND_DESCRIPTION,
      promptSnippet: "Message another agent's Thread, or Ben as ben",
      promptGuidelines: [AgentLink.AGENT_INSTRUCTIONS],
      exposure: "direct",
      parameters: AgentLink.SEND_INPUT_SCHEMA,
      execute: async (_id, params, _signal, _onUpdate, ctx) => {
        remember(ctx);
        const text = (value: unknown) => (typeof value === "string" ? value : undefined);
        const to = text(params["to"]);
        const body = text(params["body"]);
        if (to === undefined || body === undefined) {
          return result({ text: "regent_send needs `to` and `body`.", isError: true });
        }
        const mode = text(params["mode"]);
        const clientRequestId = text(params["client_request_id"]);
        return result(
          await Effect.runPromise(
            link.send({
              to,
              body,
              ...(mode === undefined ? {} : { mode }),
              ...(clientRequestId === undefined ? {} : { client_request_id: clientRequestId }),
            }),
          ),
        );
      },
    });
    pi.registerTool({
      name: AgentLink.THREADS_TOOL,
      label: "regent threads",
      description: AgentLink.THREADS_DESCRIPTION,
      promptSnippet: "List the Threads you can message with regent_send",
      exposure: "direct",
      parameters: AgentLink.THREADS_INPUT_SCHEMA,
      execute: async (_id, _params, _signal, _onUpdate, ctx) => {
        remember(ctx);
        return result(await Effect.runPromise(link.threads));
      },
    });

    pi.on("session_start", async (_event, ctx) => {
      remember(ctx);
      const state = await Effect.runPromise(link.handshake);
      if (state.state !== "connected") {
        ctx.ui?.notify?.(`regent: ${state.state}: ${state.reason}`, "warning");
      }
    });
    pi.on("session_shutdown", async () => {
      await Effect.runPromise(link.close);
    });
  };

export default makeExtension(process.env);
