/**
 * The daemon side of the socket protocol (see `src/protocol.ts`).
 *
 * Deviation from t3code, which serves `effect/rpc` over HTTP and WebSocket: regent is
 * local-only and its clients include tiny hook commands and a pi extension with no Effect
 * runtime, so the transport is a Unix socket with hand-framed, Schema-checked NDJSON.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Unlinks a stale socket file synchronously before node:net listens, and again on release.
import { commandWorker } from "./commandWorker.ts";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type { SqlError } from "effect/sql/SqlError";
import type { DispatchError, Engine, InvalidPayload, UnknownQuery } from "../engine/Engine.ts";
import { CommandRejected } from "../engine/Module.ts";
import { handshakeCommand } from "../adapters/AdapterModule.ts";
import { hookCommand } from "../claude/hooks.ts";
import type { HookRunsRegistry } from "../hooks/HookRuns.ts";
import {
  type ClientKind,
  type DaemonActivity,
  type ErrorCode,
  Hello,
  makeLineSplitter,
  type ProtocolError,
  protocolMismatchMessage,
  type Call,
  CallFrame,
  type StatusResult,
  type StopResult,
  type Versions,
} from "../protocol.ts";

export class SocketListenError extends Schema.TaggedError<SocketListenError>()(
  "SocketListenError",
  {
    socketPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `The Regent daemon could not listen on ${this.socketPath}: ${String(this.cause)}`;
  }
}

export interface ServerHandlers {
  readonly versions: Versions;
  readonly engine: Engine;
  readonly hookRuns: HookRunsRegistry;
  /** Read for every handshake answer. Left out of the answer if it fails. */
  readonly activity: Effect.Effect<DaemonActivity, SqlError>;
  readonly status: Effect.Effect<StatusResult, SqlError>;
  /**
   * Run before `stop` answers: stops new deliveries and lets sent ones settle (#384). Returns the
   * Threads, as `project:name`, whose sent deliveries are unsettled.
   */
  readonly quiesce: Effect.Effect<ReadonlyArray<string>>;
  /** Called after the result of `stop` is flushed, or once its caller is gone. */
  readonly requestStop: Effect.Effect<void>;
}

const HOOK_ENDED =
  "This shell's hook credential is unknown or its run has ended, so Regent will not act for it.";

const decodeHello = Schema.decodeUnknownExit(Schema.fromJsonString(Hello));
const decodeCall = Schema.decodeUnknownExit(Schema.fromJsonString(CallFrame));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const errorCodes: Partial<Record<string, ErrorCode>> = {
  UnknownCommand: "unknown_command",
  UnknownQuery: "unknown_query",
  InvalidPayload: "invalid_payload",
  CommandRejected: "rejected",
  CommandIdConflict: "command_id_conflict",
};

const toProtocolError = (cause: Cause.Cause<unknown>): ProtocolError => {
  const failure = Cause.findErrorOption(cause);
  if (failure._tag === "Some") {
    const error = failure.value as { readonly _tag?: string; readonly message?: string };
    const code = error._tag === undefined ? undefined : errorCodes[error._tag];
    if (code !== undefined) return { code, message: error.message ?? code };
  }
  return {
    code: "internal",
    message: `The daemon failed to handle the call: ${Cause.pretty(cause)}`,
  };
};

type Idle = Effect.Effect<number | undefined>;

/** Listens until the scope closes. The caller must hold the ownership lock: it unlinks a stale socket. */
export const listen: (
  socketPath: string,
  handlers: ServerHandlers,
) => Effect.Effect<Idle, SocketListenError, Scope.Scope> = Effect.fn("SocketServer.listen")(
  function* (socketPath, handlers) {
    const fibers = yield* FiberSet.make<unknown, unknown>();
    /** Adapter builds that differ from the daemon's, each logged once. */
    const loggedAdapterBuilds = new Set<string>();
    const runFork = yield* FiberSet.runtime(fibers)<never>();
    const commands = commandWorker(socketPath, handlers.versions.build);
    let generation = 0;
    const sockets = new Set<NodeNet.Socket>();

    const handle = (
      call: Exclude<Call, { readonly type: "subscribe" }>,
      hookCredential: string | undefined,
      unidentifiedAgent: boolean,
    ): Effect.Effect<
      unknown,
      SqlError | DispatchError | UnknownQuery | InvalidPayload | CommandRejected
    > => {
      switch (call.type) {
        case "status":
          return handlers.status;
        case "stop":
          return handlers.quiesce.pipe(
            Effect.map((unsettled): StopResult => ({
              type: "stopping",
              pid: process.pid,
              unsettled,
            })),
          );
        case "dispatch": {
          if (hookCredential === undefined) {
            return handlers.engine.dispatch(
              call.command,
              unidentifiedAgent ? { unidentifiedAgent: true } : {},
            );
          }
          // Checked at each command, so a hook's leftover process cannot act once its run ended.
          const hook = handlers.hookRuns.authenticate(hookCredential);
          if (hook === undefined) return Effect.fail(new CommandRejected({ reason: HOOK_ENDED }));
          return handlers.engine.dispatch(call.command, { hook });
        }
        case "query": {
          if (hookCredential === undefined) return handlers.engine.query(call.name, call.input);
          const hook = handlers.hookRuns.authenticate(hookCredential);
          if (hook === undefined) return Effect.fail(new CommandRejected({ reason: HOOK_ENDED }));
          return handlers.engine.query(call.name, call.input, { hook });
        }
        case "claude-hook":
          return handlers.engine.dispatch(hookCommand(call));
      }
    };

    const onConnection = (socket: NodeNet.Socket) => {
      generation++;
      sockets.add(socket);
      socket.setEncoding("utf8");
      socket.on("error", () => {});
      // Losing the caller interrupts reads too. Accepted writes still complete
      // their transaction and publish any commit, even if the reply is lost.
      const reads = new Set<Fiber.Fiber<unknown, unknown>>();
      const trackRead = (fiber: Fiber.Fiber<unknown, unknown>) => {
        reads.add(fiber);
        fiber.addObserver(() => reads.delete(fiber));
      };
      socket.on("close", () => {
        generation++;
        sockets.delete(socket);
        for (const fiber of reads) runFork(Fiber.interrupt(fiber));
      });
      // `done` runs even when the frame cannot be written, so a stop whose caller left still stops.
      const write = (frame: unknown, done?: () => void) => {
        if (socket.destroyed) done?.();
        else socket.write(`${JSON.stringify(frame)}\n`, done);
      };
      // Waits for the socket to take the frame, so a slow reader backs up into the stream's bound.
      const writeAndWait = (frame: unknown) =>
        encodeJson(frame).pipe(
          Effect.orDie,
          Effect.flatMap((line) =>
            Effect.callback<void>((resume) => {
              if (socket.destroyed) return resume(Effect.void);
              socket.write(`${line}\n`, () => resume(Effect.void));
            }),
          ),
        );
      const subscribe = (id: string, name: string, input: unknown) =>
        Effect.scoped(
          Effect.gen(function* () {
            const feed = yield* handlers.engine.stream(name, input);
            yield* Stream.runForEach(feed, (event) => writeAndWait({ id, event }));
            return null;
          }),
        );
      let shell: ((line: string) => void) | undefined;
      let greeted = false;
      let welcomed = false;
      let client: ClientKind = "cli";
      let hookCredential: string | undefined;
      let unidentifiedAgent = false;
      socket.on(
        "data",
        makeLineSplitter((line) => {
          if (shell) return shell(line);
          if (!greeted) {
            greeted = true;
            if (line.startsWith("run/1 ")) {
              shell = commands.accept(line, socket);
              return;
            }
            const hello = decodeHello(line);
            if (hello._tag === "Failure") {
              write({
                type: "error",
                error: { code: "bad_frame", message: "The first frame must be a valid hello." },
              });
              socket.end();
              return;
            }
            const { versions } = handlers;
            const { protocol, build, adapter } = hello.value;
            client = hello.value.client;
            hookCredential = hello.value.hook?.credential;
            unidentifiedAgent = hello.value.unidentifiedAgent === true;
            if (
              hookCredential !== undefined &&
              handlers.hookRuns.authenticate(hookCredential) === undefined
            ) {
              write({ type: "error", error: { code: "rejected", message: HOOK_ENDED } });
              socket.end();
              return;
            }
            // Only the protocol must match. The user's installed plugin runs code from their checkout,
            // so after a pull an adapter's build differs from a daemon started earlier, and
            // refusing it would break the tools until the daemon restarted. A differing
            // adapter build is logged once per build instead.
            const protocolMismatch = protocol !== versions.protocol;
            welcomed = !protocolMismatch;
            const firstOfBuild =
              welcomed &&
              client === "adapter" &&
              build !== versions.build &&
              !loggedAdapterBuilds.has(build);
            if (firstOfBuild) loggedAdapterBuilds.add(build);
            const logBuild = firstOfBuild
              ? Effect.logWarning(
                  "An adapter runs a different Regent build than the daemon; it works, since the protocol matches",
                  { adapterBuild: build, daemonBuild: versions.build, threadId: adapter?.threadId },
                )
              : Effect.void;
            const answer = Effect.result(handlers.activity).pipe(
              Effect.flatMap((activity) =>
                Effect.sync(() => {
                  const report = {
                    protocol: versions.protocol,
                    build: versions.build,
                    ...(activity._tag === "Success" ? { activity: activity.success } : {}),
                  };
                  if (welcomed) {
                    write({ type: "welcome", ...report, pid: process.pid });
                    return;
                  }
                  write({
                    type: "error",
                    error: {
                      code: "protocol_mismatch",
                      message: protocolMismatchMessage(versions.protocol, protocol),
                    },
                    ...report,
                  });
                  socket.end();
                }),
              ),
            );
            // An adapter's handshake is recorded before the answer, so an attention item for a
            // refused adapter exists by the time it hears why.
            const recordHandshake =
              client !== "adapter" || adapter === undefined
                ? Effect.void
                : handlers.engine
                    .dispatch(
                      handshakeCommand(
                        SecureRandom.uuidV4Unsafe(),
                        { ...hello.value, adapter },
                        versions,
                      ),
                    )
                    .pipe(
                      Effect.catchCause((cause) =>
                        Effect.logWarning("An adapter handshake was not recorded", {
                          threadId: adapter.threadId,
                          cause: Cause.pretty(cause),
                        }),
                      ),
                    );
            // Logged before the answer, so it is in the log by the time the adapter is welcomed.
            runFork(logBuild.pipe(Effect.andThen(recordHandshake), Effect.andThen(answer)));
            return;
          }
          // A refused client's later lines are dropped while its refusal is on the way.
          if (!welcomed) return;
          const frame = decodeCall(line);
          if (frame._tag === "Failure") {
            const id = (() => {
              try {
                const parsed: unknown = JSON.parse(line);
                return typeof parsed === "object" &&
                  parsed !== null &&
                  "id" in parsed &&
                  typeof parsed.id === "string"
                  ? parsed.id
                  : "";
              } catch {
                return "";
              }
            })();
            write({
              id,
              ok: false,
              error: { code: "bad_frame", message: "The call frame is not valid." },
            });
            return;
          }
          const { id, call } = frame.value;
          if (call.type === "subscribe") {
            const fiber = runFork(
              Effect.exit(subscribe(id, call.name, call.input)).pipe(
                Effect.flatMap((exit) =>
                  Effect.sync(() =>
                    exit._tag === "Success"
                      ? write({ id, ok: true, result: exit.value })
                      : write({ id, ok: false, error: toProtocolError(exit.cause) }),
                  ),
                ),
              ),
            );
            trackRead(fiber);
            return;
          }
          const fiber = runFork(
            Effect.exit(handle(call, hookCredential, unidentifiedAgent)).pipe(
              Effect.flatMap((exit) =>
                Effect.sync(() =>
                  exit._tag === "Success"
                    ? write({ id, ok: true, result: exit.value }, () => {
                        if (call.type === "stop") runFork(handlers.requestStop);
                      })
                    : write({ id, ok: false, error: toProtocolError(exit.cause) }),
                ),
              ),
            ),
          );
          if (call.type === "query") trackRead(fiber);
        }),
      );
    };

    const server = NodeNet.createServer(onConnection);
    yield* Effect.acquireRelease(
      Effect.callback<void, SocketListenError>((resume) => {
        try {
          NodeFS.rmSync(socketPath, { force: true });
        } catch (cause) {
          resume(Effect.fail(new SocketListenError({ socketPath, cause })));
          return;
        }
        server.once("error", (cause) =>
          resume(Effect.fail(new SocketListenError({ socketPath, cause }))),
        );
        server.listen(socketPath, () => resume(Effect.void));
      }),
      () =>
        Effect.callback<void>((resume) => {
          for (const socket of sockets) socket.destroy();
          server.close(() => {
            commands.close();
            resume(Effect.void);
          });
        }).pipe(Effect.andThen(Effect.sync(() => NodeFS.rmSync(socketPath, { force: true })))),
    );
    // Detect even a short connection that came and went while the idle check slept.
    return Effect.map(FiberSet.size(fibers), (active) =>
      active === 0 && sockets.size === 0 ? generation : undefined,
    );
  },
);
