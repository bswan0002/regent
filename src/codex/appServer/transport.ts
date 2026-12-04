/**
 * One `codex app-server --listen unix://…` process and the JSON-RPC connection to it (ADR-0012).
 * The Daemon starts one per Codex Thread, so an Attached TUI can later join the same process as
 * a second client (`codex resume <id> --remote unix://…`).
 *
 * The app-server speaks JSON-RPC as WebSocket text messages on its unix socket. This module
 * frames them as newline-delimited `Stdio`, so t3code's protocol (`./protocol.ts`) runs over it
 * unchanged.
 *
 * Prior art: t3code's `CodexAppServerClient.layerCommand`
 * (`packages/effect-codex-app-server/src/client.ts`, commit 73c1866) spawns `codex app-server`
 * and wires its stdio to the protocol. Deviations, each with its reason:
 * - `--listen unix://<socket>` and a WebSocket client in place of stdio, so a TUI can share
 *   the process (ADR-0012). The client is `ws`, which `@effect/platform-node` already ships, as
 *   the Codex spike's was (`~/Dev/relay/codex-spike/lib.ts`); Node's own WebSocket cannot dial
 *   a unix socket.
 * - The socket lives in a fresh `0700` directory: the app-server authenticates no one on it,
 *   so only the user's user may connect.
 * - The process runs under `../../headless/watchedProcess.ts`, which stops it if the Daemon
 *   dies and removes the socket's directory, which a dead Daemon cannot. Its stdin is a pipe
 *   that module never closes: the app-server exits when stdin ends, even when it listens on a
 *   socket (observed on 0.172.0).
 * - One app-server serves one Thread, so t3code's `thread_unload_delay_secs=0` and its
 *   originator override, which serve its many-thread process, are left out.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Makes the socket directory and dials the unix socket.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { WebSocket } from "@effect/platform-node/NodeWS";
import type * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { spawnWatched } from "../../headless/watchedProcess.ts";
import * as CodexError from "./errors.ts";
import * as CodexProtocol from "./protocol.ts";

/** How long the app-server may take to create its socket. */
const LISTEN_TIMEOUT = Duration.seconds(20);
const LISTEN_POLL = Duration.millis(25);

export interface AppServerOptions {
  /** The `codex` CLI. */
  readonly command: string;
  /** Arguments after `app-server --listen unix://…`, such as `-c key=value` overrides. */
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly onRequest: (
    request: CodexProtocol.CodexAppServerIncomingRequest,
  ) => Effect.Effect<unknown, CodexError.CodexAppServerError>;
  readonly onNotification: (
    notification: CodexProtocol.CodexAppServerIncomingNotification,
  ) => Effect.Effect<void>;
}

export interface AppServer {
  readonly pid: number;
  /** The unix socket a TUI joins with `--remote unix://<socketPath>`. */
  readonly socketPath: string;
  readonly request: (
    method: string,
    params?: unknown,
  ) => Effect.Effect<unknown, CodexError.CodexAppServerError>;
  readonly notify: (
    method: string,
    params?: unknown,
  ) => Effect.Effect<void, CodexError.CodexAppServerError>;
  /** The exit code, once the process has exited. */
  readonly exited: Effect.Effect<number | undefined>;
  /** Stops the process group and resolves once it is gone. */
  readonly terminate: Effect.Effect<void>;
}

/** Opens a WebSocket on the unix socket, or fails with why it could not. */
const dial = (socketPath: string) =>
  Effect.callback<WebSocket, Error>((resume) => {
    const ws = new WebSocket("ws://localhost/", {
      createConnection: () => NodeNet.createConnection(socketPath),
    });
    const onError = (error: Error) => resume(Effect.fail(error));
    ws.once("error", onError);
    ws.once("open", () => {
      ws.off("error", onError);
      resume(Effect.succeed(ws));
    });
  });

/** The WebSocket's messages as newline-delimited input, and each written frame as one message. */
const webSocketStdio = Effect.fn("CodexTransport.webSocketStdio")(function* (ws: WebSocket) {
  const input = yield* Queue.unbounded<Uint8Array, Cause.Done<void>>();
  const encoder = new TextEncoder();
  ws.on("message", (data) => {
    Queue.offerUnsafe(input, encoder.encode(`${String(data)}\n`));
  });
  ws.once("close", () => {
    Queue.endUnsafe(input);
  });
  const decoder = new TextDecoder();
  const send = (frame: string) =>
    Effect.callback<void, Error>((resume) => {
      ws.send(frame, (error) => resume(error == null ? Effect.void : Effect.fail(error)));
    });
  return Stdio.make({
    args: Effect.succeed([]),
    stdin: Stream.fromQueue(input),
    stdout: () =>
      Sink.forEach((chunk: string | Uint8Array) => {
        const text = typeof chunk === "string" ? chunk : decoder.decode(chunk);
        // A failed send means the socket is closing; its close ends the protocol's input.
        return Effect.forEach(
          text.split("\n").filter((line) => line.length > 0),
          (line) => send(line).pipe(Effect.orDie),
          { discard: true },
        );
      }),
    stderr: () => Sink.drain,
  });
});

export const startAppServer = Effect.fn("CodexTransport.startAppServer")(function* (
  options: AppServerOptions,
) {
  const scope = yield* Effect.scope;

  // Short and private: socket paths have a ~104-byte limit, and the socket has no auth.
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rgx-"));
  NodeFS.chmodSync(directory, 0o700);
  // For a spawn that fails; once the process runs, the watched process removes it.
  yield* Scope.addFinalizer(
    scope,
    Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true })),
  );
  const socketPath = NodePath.join(directory, "s.sock");

  const child = yield* spawnWatched({
    name: "regent-codex",
    command: options.command,
    args: ["app-server", "--listen", `unix://${socketPath}`, ...options.args],
    cwd: options.cwd,
    env: options.env,
    grace: "2 seconds",
    cleanupDirectory: directory,
  }).pipe(
    Effect.mapError(
      (cause) => new CodexError.CodexAppServerSpawnError({ command: options.command, cause }),
    ),
  );
  const pid = child.pid;

  const exited = child.exited.pipe(Effect.map(({ code }) => code ?? undefined));
  // stderr carries Codex's logs; drained so the pipe never fills. Not logged: it may hold prompts.
  yield* child.stderr.pipe(Stream.runDrain, Effect.ignore, Effect.forkIn(scope));
  yield* child.stdout.pipe(Stream.runDrain, Effect.ignore, Effect.forkIn(scope));
  const exitedEarly = exited.pipe(
    Effect.flatMap((code) =>
      Effect.fail(
        new CodexError.CodexAppServerProcessExitedError({
          ...(code === undefined ? {} : { code }),
          pid,
        }),
      ),
    ),
  );
  // The socket file can exist before the server accepts on it, so dialing is what is retried.
  const connected = dial(socketPath).pipe(
    Effect.mapError(
      (cause) =>
        new CodexError.CodexAppServerTransportError({ operation: "read-input-stream", pid, cause }),
    ),
    Effect.retry({ schedule: Schedule.spaced(LISTEN_POLL) }),
    Effect.timeoutOrElse({
      duration: LISTEN_TIMEOUT,
      orElse: () =>
        Effect.fail(
          new CodexError.CodexAppServerTransportError({
            operation: "read-input-stream",
            pid,
            cause: new Error(`the app-server did not accept connections on ${socketPath}`),
          }),
        ),
    }),
  );
  const ws = yield* Effect.acquireRelease(Effect.raceFirst(connected, exitedEarly), (socket) =>
    Effect.sync(() => socket.terminate()),
  );
  const stdio = yield* webSocketStdio(ws);
  const protocol = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
    stdio,
    terminationError: exited.pipe(
      Effect.map(
        (code) =>
          new CodexError.CodexAppServerProcessExitedError({
            ...(code === undefined ? {} : { code }),
            pid,
          }),
      ),
    ),
    onRequest: options.onRequest,
    onNotification: options.onNotification,
  });

  return {
    pid,
    socketPath,
    request: protocol.request,
    notify: protocol.notify,
    exited,
    terminate: child.terminate,
  } satisfies AppServer;
});
