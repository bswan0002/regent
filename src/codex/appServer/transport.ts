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
 *   so only Ben's user may connect.
 * - The process runs under the pi transport's group watchdog (`../../pi/rpc.ts`): it leads its
 *   own process group, and a pipe only the Daemon holds stops the group if the Daemon dies.
 *   Its stdin is a pipe the Driver never closes: the app-server exits when stdin ends, even
 *   when it listens on a socket (observed on 0.172.0).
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
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as CodexError from "./errors.ts";
import * as CodexProtocol from "./protocol.ts";

/** How long the app-server may take to create its socket. */
const LISTEN_TIMEOUT = Duration.seconds(20);
const LISTEN_POLL = Duration.millis(25);
const TERMINATION_GRACE = Duration.seconds(2);
const TERMINATION_POLL = Duration.millis(20);

/**
 * As the pi transport's watchdog (`../../pi/rpc.ts`), and it also removes the socket's
 * directory, which a dead Daemon cannot. `$1` is that directory, `$2` the cwd.
 */
const GROUP_WATCH_SCRIPT = [
  "D=$1; shift",
  "{ trap '' TERM; read -r _ <&3; kill -TERM 0; sleep 5; rm -rf -- \"$D\"; kill -KILL 0; } </dev/null >/dev/null 2>&1 &",
  'cd -P -- "$1" || exit 125',
  "shift",
  'exec "$@" 3<&-',
].join("\n");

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

/** Signals the process group. False when it is gone. */
const signalGroup = (pid: number, signal: NodeJS.Signals | 0): boolean => {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
};

/** EPERM means a member still lives, so only ESRCH says the group is gone. */
const groupGone = (pid: number): boolean => {
  try {
    process.kill(-pid, 0);
    return false;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === "ESRCH";
  }
};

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
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  // Short and private: socket paths have a ~104-byte limit, and the socket has no auth.
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rgx-"));
  NodeFS.chmodSync(directory, 0o700);
  yield* Scope.addFinalizer(
    scope,
    Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true })),
  );
  const socketPath = NodePath.join(directory, "s.sock");

  const child = yield* spawner
    .spawn(
      ChildProcess.make(
        "/bin/sh",
        [
          "-c",
          GROUP_WATCH_SCRIPT,
          "regent-codex",
          directory,
          options.cwd,
          options.command,
          "app-server",
          "--listen",
          `unix://${socketPath}`,
          ...options.args,
        ],
        {
          env: options.env,
          extendEnv: false,
          detached: true,
          stdin: { stream: "pipe", endOnDone: false },
          additionalFds: { fd3: { type: "input" } },
        },
      ),
    )
    .pipe(
      Effect.mapError(
        (cause) => new CodexError.CodexAppServerSpawnError({ command: options.command, cause }),
      ),
    );
  const pid = Number(child.pid);

  const exit = yield* Deferred.make<number | undefined>();
  yield* child.exitCode.pipe(
    Effect.map(Number),
    Effect.orElseSucceed(() => undefined),
    Effect.flatMap((code) =>
      // The watchdog outlives the app-server and ignores TERM; its group is still ours. The
      // socket is dead with its server: removed now, as a Daemon shutting down may not close
      // this scope before it exits.
      Effect.sync(() => {
        signalGroup(pid, "SIGKILL");
        NodeFS.rmSync(directory, { recursive: true, force: true });
      }).pipe(Effect.andThen(Deferred.succeed(exit, code))),
    ),
    Effect.forkIn(scope),
  );
  // stderr carries Codex's logs; drained so the pipe never fills. Not logged: it may hold prompts.
  yield* child.stderr.pipe(Stream.runDrain, Effect.ignore, Effect.forkIn(scope));
  yield* child.stdout.pipe(Stream.runDrain, Effect.ignore, Effect.forkIn(scope));

  const hasExited = () => Deferred.isDoneUnsafe(exit);
  const terminate = Effect.gen(function* () {
    if (hasExited() || !signalGroup(pid, "SIGTERM")) return yield* Deferred.await(exit);
    yield* Effect.sleep(TERMINATION_POLL).pipe(
      Effect.repeat({ until: () => groupGone(pid) }),
      Effect.timeoutOption(TERMINATION_GRACE),
    );
    if (!hasExited()) signalGroup(pid, "SIGKILL");
    yield* Deferred.await(exit);
  }).pipe(Effect.asVoid, Effect.uninterruptible);
  // Registered right after spawn, so interrupted setup cannot leak the process.
  yield* Scope.addFinalizer(scope, terminate);

  const exitedEarly = Deferred.await(exit).pipe(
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
    terminationError: Deferred.await(exit).pipe(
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
    exited: Deferred.await(exit),
    terminate,
  } satisfies AppServer;
});
