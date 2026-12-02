#!/usr/bin/env node
/**
 * A scripted stand-in for `codex app-server --listen unix://PATH`, for testing the real Codex
 * Driver and its transport without a model. It serves JSON-RPC as WebSocket text messages on the
 * socket, as Codex 0.172.0 does, and exits when its stdin ends. One thread; each turn is shaped
 * by its prompt text:
 * - `hang`: a command starts and runs until interrupted. Its background terminal outlives the
 *   interrupt until `thread/backgroundTerminals/clean`.
 * - `stubborn`: as `hang`, but `clean` leaves the terminal running.
 * - `wait-for-steer`: the turn waits for a steer, reads it, and replies `echo: <steer>`.
 * - `approve`: asks a command Approval and replies `approval: <decision>`. An interrupt
 *   withdraws it (`serverRequest/resolved`).
 * - `approve-cut`: asks a command Approval, then the turn ends `interrupted` with no
 *   `turn/interrupt` (Ben's Esc in a TUI), and Codex settles the request (`serverRequest/resolved`).
 * - `approve-in-tui`: asks a command Approval that another client (an attached TUI) answers
 *   50 ms later (`serverRequest/resolved`), and replies `approved in the TUI`.
 * - `elicit`: asks an MCP elicitation and replies `elicitation: <action>`.
 * - `ask-input`: asks `request_user_input` and replies `input: <answers as JSON>`.
 * - `ben-esc`: the turn ends `interrupted` with no `turn/interrupt`: Ben's Esc in a TUI.
 * - `fail`: the turn fails with `model overloaded`.
 * - `then-ben` / `then-self`: replies, then a turn starts that regent did not ask for: one Ben
 *   typed in a TUI (its input carries the TUI's client id), or Codex's own (no input of a client).
 * - anything else: replies `echo: <prompt>`.
 * Queued prompts (`thread/queue/add`) start by themselves when a turn ends. `thread/resume` of
 * `missing` fails as an unknown thread and of `locked` as another writer's.
 * argv, every request received, and every request sent (`asked`) are appended to `$FAKE_CODEX_LOG` as JSON lines.
 */
// @effect-diagnostics nodeBuiltinImport:off -- A plain Node script that stands in for Codex; it has no Effect runtime.
// @effect-diagnostics globalTimers:off -- A plain Node script that stands in for Codex; it has no Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import { WebSocketServer, type WebSocket } from "@effect/platform-node/NodeWS";

const argv = process.argv.slice(2);
const log = (entry: unknown) => {
  if (process.env.FAKE_CODEX_LOG)
    NodeFS.appendFileSync(process.env.FAKE_CODEX_LOG, `${JSON.stringify(entry)}\n`);
};
log({ argv, cwd: process.cwd(), thread: process.env.REGENT_THREAD });

const listen = argv[argv.indexOf("--listen") + 1] ?? "";
const socketPath = listen.replace(/^unix:\/\//, "");

let client: WebSocket | undefined;
const send = (message: Record<string, unknown>) => client?.send(JSON.stringify(message));
const notify = (method: string, params: Record<string, unknown>) => send({ method, params });

let threadId = "";
let turnCounter = 0;
let queueCounter = 0;
let activeTurn: string | undefined;
let nextServerRequest = 1000;
const queue: Array<{ id: string; text: string; clientId: string }> = [];
const terminals = new Set<string>();
let stubborn = false;
let onSteer: ((text: string, clientId: string) => void) | undefined;
let onInterrupt: (() => void) | undefined;
const answers = new Map<number, (result: Record<string, unknown>) => void>();

const userMessage = (turnId: string, text: string, clientId: string | null) =>
  notify("item/started", {
    threadId,
    turnId,
    item: { type: "userMessage", id: `u-${turnId}-${clientId}`, clientId, content: [{ text }] },
  });

const finish = (turnId: string, status: string, text?: string, error?: string) => {
  if (text !== undefined) {
    notify("item/completed", {
      threadId,
      turnId,
      item: { type: "agentMessage", id: `a-${turnId}`, text },
    });
  }
  activeTurn = undefined;
  onSteer = undefined;
  onInterrupt = undefined;
  notify("turn/completed", {
    threadId,
    turn: { id: turnId, status, error: error === undefined ? null : { message: error } },
  });
  const next = queue.shift();
  if (next !== undefined) setTimeout(() => runTurn(next.text, next.clientId), 5);
};

const askServer = (method: string, params: Record<string, unknown>) =>
  new Promise<Record<string, unknown>>((resolve) => {
    const id = nextServerRequest++;
    answers.set(id, resolve);
    send({ id, method, params });
    log({ asked: method, id });
  });

const runTurn = (text: string, clientId: string | null) => {
  const turnId = `turn-${++turnCounter}`;
  activeTurn = turnId;
  notify("turn/started", { threadId, turn: { id: turnId, status: "inProgress" } });
  userMessage(turnId, text, clientId);
  if (text === "hang" || text === "stubborn") {
    stubborn = text === "stubborn";
    const itemId = `cmd-${turnId}`;
    terminals.add(itemId);
    notify("item/started", {
      threadId,
      turnId,
      item: { type: "commandExecution", id: itemId, command: "sleep 1000", status: "inProgress" },
    });
    onInterrupt = () => finish(turnId, "interrupted");
    return;
  }
  if (text === "wait-for-steer") {
    onSteer = (steer, steerClientId) => {
      userMessage(turnId, steer, steerClientId);
      finish(turnId, "completed", `echo: ${steer}`);
    };
    onInterrupt = () => finish(turnId, "interrupted");
    return;
  }
  if (text === "approve") {
    const id = nextServerRequest;
    void askServer("item/commandExecution/requestApproval", {
      threadId,
      turnId,
      itemId: `cmd-${turnId}`,
      command: "rm -rf build",
      cwd: process.cwd(),
      reason: "it deletes files",
    }).then((answer) => {
      if (activeTurn === turnId)
        finish(turnId, "completed", `approval: ${String(answer["decision"])}`);
    });
    onInterrupt = () => {
      answers.delete(id);
      notify("serverRequest/resolved", { threadId, requestId: id });
      finish(turnId, "interrupted");
    };
    return;
  }
  if (text === "approve-cut") {
    const id = nextServerRequest;
    void askServer("item/commandExecution/requestApproval", {
      threadId,
      turnId,
      itemId: `cmd-${turnId}`,
      command: "rm -rf build",
      cwd: process.cwd(),
    });
    setTimeout(() => {
      answers.delete(id);
      notify("serverRequest/resolved", { threadId, requestId: id });
      finish(turnId, "interrupted");
    }, 200);
    return;
  }
  if (text === "approve-in-tui") {
    const id = nextServerRequest;
    void askServer("item/commandExecution/requestApproval", {
      threadId,
      turnId,
      itemId: `cmd-${turnId}`,
      command: "rm -rf build",
      cwd: process.cwd(),
    });
    setTimeout(() => {
      answers.delete(id);
      notify("serverRequest/resolved", { threadId, requestId: id });
      finish(turnId, "completed", "approved in the TUI");
    }, 50);
    return;
  }
  if (text === "ben-esc") {
    setTimeout(() => finish(turnId, "interrupted"), 5);
    return;
  }
  if (text === "elicit") {
    void askServer("mcpServer/elicitation/request", {
      threadId,
      turnId,
      serverName: "docs",
      mode: "form",
      message: "Which page?",
    }).then((answer) => finish(turnId, "completed", `elicitation: ${String(answer["action"])}`));
    return;
  }
  if (text === "ask-input") {
    void askServer("item/tool/requestUserInput", {
      threadId,
      turnId,
      itemId: `input-${turnId}`,
      questions: [
        {
          id: "branch",
          header: "Branch",
          question: "Which branch?",
          isOther: false,
          isSecret: false,
          options: null,
        },
      ],
    }).then((answer) => finish(turnId, "completed", `input: ${JSON.stringify(answer["answers"])}`));
    return;
  }
  if (text === "then-ben" || text === "then-self") {
    setTimeout(() => {
      finish(turnId, "completed", `echo: ${text}`);
      setTimeout(
        () => (text === "then-ben" ? runTurn("typed by Ben", "tui-client-1") : runOwnTurn()),
        5,
      );
    }, 5);
    return;
  }
  if (text === "fail") {
    setTimeout(() => finish(turnId, "failed", undefined, "model overloaded"), 5);
    return;
  }
  setTimeout(() => finish(turnId, "completed", `echo: ${text}`), 5);
};

/** A turn Codex starts by itself: no client's input opens it. */
const runOwnTurn = () => {
  const turnId = `turn-${++turnCounter}`;
  activeTurn = turnId;
  notify("turn/started", { threadId, turn: { id: turnId, status: "inProgress" } });
  notify("item/started", {
    threadId,
    turnId,
    item: { type: "agentMessage", id: `a0-${turnId}`, text: "" },
  });
  setTimeout(() => finish(turnId, "completed", "background work done"), 5);
};

/** Codex answers a start or resume with the model the thread runs: the one asked for, or its default. */
const thread = (id: string, model?: string) => ({
  thread: { id, path: `/fake-codex/${id}.jsonl` },
  model: model ?? "fake-codex-default",
});
const rpcError = (message: string) => ({ code: -32600, message });

const handle = (method: string, params: Record<string, any>): unknown => {
  switch (method) {
    case "initialize":
      return { userAgent: "fake-codex/0.172.0" };
    case "thread/start":
      threadId = `thread-${process.pid}`;
      return thread(threadId, params.model);
    case "thread/resume":
      if (params.threadId === "missing") throw rpcError("thread not found: missing");
      if (params.threadId === "locked")
        throw rpcError("thread locked already has an active writer");
      threadId = params.threadId;
      return thread(threadId, params.model);
    case "turn/start": {
      const text = params.input[0].text as string;
      setTimeout(() => runTurn(text, params.clientUserMessageId ?? null), 0);
      return { turn: { id: `turn-${turnCounter + 1}`, status: "inProgress" } };
    }
    case "thread/queue/add": {
      const id = `q-${++queueCounter}`;
      queue.push({ id, text: params.input[0].text, clientId: params.clientUserMessageId });
      return { queuedSubmission: { id } };
    }
    case "thread/name/set":
      return {};
    case "thread/queue/list":
      return { data: queue.map((entry) => ({ id: entry.id })), nextCursor: null };
    case "thread/queue/delete": {
      const index = queue.findIndex((entry) => entry.id === params.queuedSubmissionId);
      if (index !== -1) queue.splice(index, 1);
      return {};
    }
    case "turn/steer":
      if (activeTurn === undefined) throw rpcError("no active turn to steer");
      setTimeout(() => onSteer?.(params.input[0].text, params.clientUserMessageId), 0);
      return { turnId: activeTurn };
    case "turn/interrupt":
      if (activeTurn === undefined) throw rpcError("no active turn to interrupt");
      setTimeout(() => onInterrupt?.(), 0);
      return {};
    case "thread/backgroundTerminals/clean":
      if (!stubborn) terminals.clear();
      return {};
    case "thread/backgroundTerminals/list":
      return {
        data: [...terminals].map((itemId) => ({
          itemId,
          processId: itemId,
          command: "sleep 1000",
        })),
        nextCursor: null,
      };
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
    if (message.method === undefined) {
      log({ answer: message.id, result: message.result });
      answers.get(message.id)?.(message.result ?? {});
      answers.delete(message.id);
      return;
    }
    log({ method: message.method, params: message.params });
    if (message.id === undefined) return;
    try {
      send({ id: message.id, result: handle(message.method, message.params ?? {}) });
    } catch (error) {
      send({ id: message.id, error });
    }
  });
});
server.listen(socketPath);
process.stdin.resume();
process.stdin.on("end", () => {
  server.close();
  process.exit(0);
});
