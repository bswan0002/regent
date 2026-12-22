/**
 * A shell command opens one connection to the existing, private Daemon socket.
 * The first line negotiates the exact build before the shell sends any credentials.
 * A separate V8 isolate runs the parser, local filesystem calls and formatters so
 * none of them can stall the Daemon. Like a standalone CLI it uses normal RPC for
 * commands and queries, including per-call hook authentication.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Worker ownership and socket transfer belong to the Node listener.
import type * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";
import { entryFile } from "../regentFiles.ts";

// Only audited, non-interactive builtins. A new command starts in its own process.
const remote = new Set([
  "list",
  "wait",
  "show",
  "create",
  "rename",
  "archive",
  "unarchive",
  "stop",
  "attach",
  "detach",
  "set",
  "send",
  "peek",
  "budget",
  "roles",
  "requests",
  "summarize",
  "workspace",
  "answer",
  "cancel",
  "inbox",
  "approve",
  "deny",
  "project",
  "pr",
  "hooks",
]);

export const commandWorker = (socketPath: string, build: string) => {
  let worker: NodeWorkerThreads.Worker | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  let active = 0;
  const close = () => {
    clearTimeout(idle);
    void worker?.terminate();
    worker = undefined;
  };
  const start = () => {
    const child = new NodeWorkerThreads.Worker(entryFile("cliWorker"), {
      workerData: NodePath.dirname(socketPath),
      // Do not inherit the Daemon's shell, credentials or login PATH.
      env: { REGENT_BUILD: build },
      resourceLimits: { maxYoungGenerationSizeMb: 1 },
    });
    child.on("error", () => {}); // Ports close on exit. Never replay a request.
    child.on("exit", () => {
      if (worker === child) worker = undefined;
    });
    return child;
  };
  const accept = (line: string, socket: NodeNet.Socket) => {
    const [, version, command] = line.split(" ");
    if (!command || !remote.has(command) || version !== build) {
      socket.end("N");
      return () => {};
    }
    clearTimeout(idle);
    const { port1, port2 } = new NodeWorkerThreads.MessageChannel();
    active++;
    socket.once("close", () => {
      port1.close();
      if (--active === 0) {
        // @effect-diagnostics-next-line globalTimers:off -- Lifetime of the socket server's idle JS worker, cleared on server close.
        idle = setTimeout(close, 30_000).unref();
      }
    });
    port1.on("message", (frame: Uint8Array) => {
      if (socket.destroyed) return;
      // Ack each streamed line only once the socket has taken it. A slow
      // reader then backs up into the same bounded stream as the Node CLI.
      if (frame[0] === 83 /* S */) socket.write(frame, () => port1.postMessage("written"));
      else socket.write(frame);
    });
    port1.on("close", () => socket.end());
    try {
      worker ??= start();
      worker.postMessage({ port: port2, command }, [port2]);
    } catch {
      port1.close();
      port2.close();
      socket.end("N");
    }
    return (data: string) => port1.postMessage(data);
  };
  return { accept, close };
};
