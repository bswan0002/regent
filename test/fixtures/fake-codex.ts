#!/usr/bin/env node
/**
 * A stand-in for `codex app-server --listen unix://PATH`, for testing the Codex driver's real
 * transport without a model (`../codexTransport.test.ts`). It serves JSON-RPC as WebSocket text
 * messages on the socket, as Codex 0.172.0 does, and exits when its stdin ends. It opens one
 * thread and answers each prompt with a turn that replies `echo: <prompt>`. What the driver does
 * with Codex's other records is tested in-process, against `../scriptedCodex.ts`.
 *
 * Its argv and cwd are written to `$FAKE_CODEX_LOG` as one JSON line before it listens.
 */
// @effect-diagnostics nodeBuiltinImport:off -- A plain Node script that stands in for Codex; it has no Effect runtime.
// @effect-diagnostics globalTimers:off -- A plain Node script that stands in for Codex; it has no Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import { WebSocketServer, type WebSocket } from "@effect/platform-node/NodeWS";

const argv = process.argv.slice(2);
if (process.env.FAKE_CODEX_LOG) {
  NodeFS.appendFileSync(
    process.env.FAKE_CODEX_LOG,
    `${JSON.stringify({ argv, cwd: process.cwd() })}\n`,
  );
}

const listen = argv[argv.indexOf("--listen") + 1] ?? "";
const socketPath = listen.replace(/^unix:\/\//, "");

let client: WebSocket | undefined;
const notify = (method: string, params: Record<string, unknown>) =>
  client?.send(JSON.stringify({ method, params }));

const threadId = `thread-${process.pid}`;
let turnCounter = 0;

const runTurn = (text: string, clientId: string) => {
  const turnId = `turn-${++turnCounter}`;
  notify("turn/started", { threadId, turn: { id: turnId, status: "inProgress" } });
  notify("item/started", {
    threadId,
    turnId,
    item: { type: "userMessage", id: `u-${turnId}`, clientId, content: [{ text }] },
  });
  notify("item/completed", {
    threadId,
    turnId,
    item: { type: "agentMessage", id: `a-${turnId}`, text: `echo: ${text}` },
  });
  notify("turn/completed", { threadId, turn: { id: turnId, status: "completed", error: null } });
};

const handle = (method: string, params: Record<string, any>): unknown => {
  switch (method) {
    case "initialize":
      return { userAgent: "fake-codex/0.172.0" };
    case "thread/start":
      return { thread: { id: threadId }, model: params.model ?? "fake-codex-default" };
    case "turn/start":
      setTimeout(() => runTurn(params.input[0].text, params.clientUserMessageId), 0);
      return { turn: { id: `turn-${turnCounter + 1}`, status: "inProgress" } };
    default:
      throw { code: -32601, message: `Method not found: ${method}` };
  }
};

const server = NodeHttp.createServer();
const wss = new WebSocketServer({ server });
wss.on("connection", (socket) => {
  client = socket;
  socket.on("message", (data) => {
    const message = JSON.parse(String(data)) as Record<string, any>;
    if (message.method === undefined || message.id === undefined) return;
    try {
      socket.send(
        JSON.stringify({ id: message.id, result: handle(message.method, message.params ?? {}) }),
      );
    } catch (error) {
      socket.send(JSON.stringify({ id: message.id, error }));
    }
  });
});
server.listen(socketPath);
process.stdin.resume();
process.stdin.on("end", () => {
  server.close();
  process.exit(0);
});
