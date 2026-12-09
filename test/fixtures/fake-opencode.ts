#!/usr/bin/env node
/**
 * A stand-in for `opencode serve`, for testing the OpenCode driver's real transport without a
 * model (`../openCodeServer.test.ts`). It listens on the port it is given (0: any), prints the
 * URL as OpenCode 2.4 does, requires HTTP Basic auth as `opencode` with `$OPENCODE_PASSWORD`,
 * and sends events on `/api/event` as server-sent events with heartbeat comments. It answers
 * each prompt with an execution that replies `echo: <prompt>`. What the driver does with
 * OpenCode's other events is tested in-process, against `../scriptedOpenCode.ts`.
 *
 * Its argv, cwd and the env the driver set are written to `$FAKE_OPENCODE_LOG` as one JSON
 * line before it listens. `FAKE_OPENCODE_FAIL=1` makes it exit before it listens.
 */
// @effect-diagnostics nodeBuiltinImport:off -- A plain Node script that stands in for OpenCode; it has no Effect runtime.
// @effect-diagnostics globalTimers:off -- A plain Node script that stands in for OpenCode; it has no Effect runtime.
// @effect-diagnostics globalDate:off -- A plain Node script that stands in for OpenCode; it has no Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";

const argv = process.argv.slice(2);
if (process.env.FAKE_OPENCODE_LOG) {
  NodeFS.appendFileSync(
    process.env.FAKE_OPENCODE_LOG,
    `${JSON.stringify({
      argv,
      cwd: process.cwd(),
      password: process.env.OPENCODE_PASSWORD,
      inheritedPassword: process.env.OPENCODE_SERVER_PASSWORD,
      config: process.env.OPENCODE_CONFIG_CONTENT,
    })}\n`,
  );
}
if (process.env.FAKE_OPENCODE_FAIL === "1") {
  process.stderr.write("Error: no provider is configured\n");
  process.exit(2);
}

const expected = `Basic ${Buffer.from(`opencode:${process.env.OPENCODE_PASSWORD ?? ""}`).toString("base64")}`;
const clients = new Set<NodeHttp.ServerResponse>();
const sessions = new Map<string, { model?: unknown }>();
let counter = 0;

const emit = (type: string, data: Record<string, unknown>) => {
  const frame = JSON.stringify({ id: `evt_${++counter}`, created: Date.now(), type, data });
  for (const client of clients) client.write(`data: ${frame}\n\n`);
};

const readBody = (request: NodeHttp.IncomingMessage) =>
  new Promise<Record<string, unknown> | undefined>((resolve) => {
    let text = "";
    request.on("data", (chunk) => (text += chunk));
    request.on("end", () => resolve(text.length === 0 ? undefined : JSON.parse(text)));
  });

const json = (response: NodeHttp.ServerResponse, status: number, body: unknown) => {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
};

const server = NodeHttp.createServer(async (request, response) => {
  if (request.headers.authorization !== expected) {
    return json(response, 401, { name: "Unauthorized" });
  }
  const url = new URL(request.url ?? "/", "http://localhost");
  const parts = url.pathname.split("/");
  const sessionId = parts[3] ?? "";
  const body = await readBody(request);
  const route = `${request.method} ${parts.map((part) => (part.startsWith("ses_") ? ":id" : part)).join("/")}`;
  switch (route) {
    case "GET /api/event": {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(": heartbeat\n\n");
      clients.add(response);
      request.on("close", () => clients.delete(response));
      return;
    }
    case "POST /api/session": {
      const id = String(body?.["id"]);
      sessions.set(id, { model: body?.["model"] });
      emit("session.created", { sessionID: id });
      return json(response, 200, { data: { id, model: body?.["model"] } });
    }
    case "GET /api/session/:id":
      return sessions.has(sessionId)
        ? json(response, 200, { data: { id: sessionId } })
        : json(response, 404, { name: "NotFoundError" });
    case "PUT /api/experimental/session/:id/instructions/entries/regent":
    case "PUT /api/session/:id/environment":
      return json(response, 200, { data: null });
    case "POST /api/session/:id/prompt": {
      const inboxID = `msg_${++counter}`;
      const text = String(body?.["text"]);
      json(response, 200, { data: { id: inboxID, sessionID: sessionId } });
      emit("session.inbox.enqueued", {
        sessionID: sessionId,
        inboxID,
        item: { type: "user", payload: { text, metadata: body?.["metadata"] } },
      });
      emit("session.execution.started", { sessionID: sessionId });
      emit("session.inbox.delivered", { sessionID: sessionId, inboxID });
      emit("session.text.ended", { sessionID: sessionId, text: `echo: ${text}` });
      emit("session.execution.succeeded", { sessionID: sessionId });
      return;
    }
    default:
      return json(response, 404, { name: "NotFoundError" });
  }
});

const port = Number(argv[argv.indexOf("--port") + 1] ?? "0");
server.listen(port, "127.0.0.1", () => {
  const address = server.address();
  if (typeof address === "object" && address !== null) {
    process.stdout.write(`Server listening on http://127.0.0.1:${address.port}\n`);
  }
});
