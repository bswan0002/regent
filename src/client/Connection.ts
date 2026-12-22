/**
 * A client connection to the daemon socket: the handshake and the frames. Commands, queries, and
 * streams go through the typed client over it (`DaemonClient.ts`), which the CLI, the adapters,
 * the TUI, and the tests share, so tests drive the daemon exactly as the CLI does.
 */
import * as NodeNet from "node:net";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Cause from "effect/Cause";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import {
  type AdapterIdentity,
  BUILD_VERSION,
  type ClientKind,
  DaemonActivity,
  HelloResult,
  makeLineSplitter,
  PROTOCOL_VERSION,
  readActivity,
  ProtocolError,
  ResultFrame,
  type Call,
  type Welcome,
} from "../protocol.ts";
import { checkSocketPath, type SocketPathTooLong } from "../paths.ts";

/** No daemon took the connection, so nothing the client meant to do happened. */
export class DaemonUnreachable extends Schema.TaggedError<DaemonUnreachable>()(
  "DaemonUnreachable",
  {
    socketPath: Schema.String,
    reason: Schema.Literals(["absent", "refused", "other"]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `No Regent daemon is listening on ${this.socketPath} (${this.detail}).`;
  }
}

export class HandshakeRejected extends Schema.TaggedError<HandshakeRejected>()(
  "HandshakeRejected",
  {
    error: ProtocolError,
    /** The daemon's own report, from daemons that send one (#25 on). */
    daemon: Schema.optionalKey(
      Schema.Struct({
        protocol: Schema.Number,
        build: Schema.String,
        activity: Schema.optionalKey(DaemonActivity),
      }),
    ),
  },
) {
  override get message(): string {
    return this.error.message;
  }
}

/** The daemon answered the call with an error. */
export class CallFailed extends Schema.TaggedError<CallFailed>()("CallFailed", {
  error: ProtocolError,
}) {
  override get message(): string {
    return this.error.message;
  }
}

/**
 * The connection ended before a result arrived. The call may or may not have taken effect:
 * retry a command only with the same command id.
 */
export class ConnectionLost extends Schema.TaggedError<ConnectionLost>()("ConnectionLost", {
  socketPath: Schema.String,
}) {
  override get message(): string {
    return `The connection to the Regent daemon at ${this.socketPath} closed before it answered. The call may or may not have taken effect.`;
  }
}

export interface Connection {
  readonly welcome: Welcome;
  readonly call: (call: Call) => Effect.Effect<unknown, CallFailed | ConnectionLost>;
  /** A `subscribe` call's events. Ends if the daemon ends the stream. */
  readonly subscribe: (
    name: string,
    input: unknown,
  ) => Stream.Stream<unknown, CallFailed | ConnectionLost>;
}

export interface ConnectOptions {
  readonly client: ClientKind;
  /** A single subscription owns this connection until it closes. Apply
   * backpressure at the socket, which a multiplexed client cannot do. */
  readonly singleStream?: boolean;
  /** Overrides for tests that play an out-of-date client. */
  readonly protocol?: number;
  readonly build?: string;
  /** An adapter's identity, sent in `hello`. */
  readonly adapter?: AdapterIdentity;
  /** A hook run's credential, sent in `hello` (`../hooks/HookRuns.ts`). */
  readonly hook?: { readonly credential: string };
  /** An agent's shell that cannot show which Thread it is, sent in `hello` (#771). */
  readonly unidentifiedAgent?: true;
}

const decodeHelloResult = Schema.decodeUnknownExit(Schema.fromJsonString(HelloResult));
const decodeResult = Schema.decodeUnknownExit(Schema.fromJsonString(ResultFrame));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const unreachableReason = (error: NodeJS.ErrnoException) =>
  error.code === "ENOENT" ? "absent" : error.code === "ECONNREFUSED" ? "refused" : "other";

export const connect: (
  socketPath: string,
  options: ConnectOptions,
) => Effect.Effect<
  Connection,
  SocketPathTooLong | DaemonUnreachable | HandshakeRejected | ConnectionLost,
  Scope.Scope
> = Effect.fn("Connection.connect")(function* (socketPath, options) {
  yield* checkSocketPath(socketPath);
  const socket = yield* Effect.acquireRelease(
    Effect.callback<NodeNet.Socket, DaemonUnreachable>((resume) => {
      const socket = NodeNet.createConnection(socketPath);
      const onError = (error: NodeJS.ErrnoException) =>
        resume(
          Effect.fail(
            new DaemonUnreachable({
              socketPath,
              reason: unreachableReason(error),
              detail: error.code ?? error.message,
            }),
          ),
        );
      socket.once("error", onError);
      socket.once("connect", () => {
        socket.off("error", onError);
        resume(Effect.succeed(socket));
      });
    }),
    (socket) => Effect.sync(() => socket.destroy()),
  );
  socket.setEncoding("utf8");
  // Errors after connect surface as "close"; the listener keeps them from throwing.
  socket.on("error", () => {});

  const welcome = Deferred.makeUnsafe<Welcome, HandshakeRejected | ConnectionLost>();
  const pending = new Map<string, Deferred.Deferred<unknown, CallFailed | ConnectionLost>>();
  const streams = new Map<string, Queue.Queue<unknown, CallFailed | ConnectionLost | Cause.Done>>();
  let welcomed = false;
  let nextId = 0;
  const lost = new ConnectionLost({ socketPath });

  socket.on(
    "data",
    makeLineSplitter((line) => {
      if (!welcomed) {
        welcomed = true;
        const frame = decodeHelloResult(line);
        if (frame._tag === "Failure") {
          Deferred.doneUnsafe(welcome, Effect.fail(lost));
        } else if (frame.value.type === "welcome") {
          const { protocol, build, pid } = frame.value;
          const activity = readActivity(frame.value.activity);
          Deferred.doneUnsafe(
            welcome,
            Effect.succeed({
              protocol,
              build,
              pid,
              ...(activity === undefined ? {} : { activity }),
            }),
          );
        } else {
          const { error, protocol, build } = frame.value;
          const activity = readActivity(frame.value.activity);
          Deferred.doneUnsafe(
            welcome,
            Effect.fail(
              new HandshakeRejected({
                error,
                ...(protocol === undefined || build === undefined
                  ? {}
                  : {
                      daemon: {
                        protocol,
                        build,
                        ...(activity === undefined ? {} : { activity }),
                      },
                    }),
              }),
            ),
          );
        }
        return;
      }
      const frame = decodeResult(line);
      if (frame._tag === "Failure") return;
      const stream = streams.get(frame.value.id);
      if (stream !== undefined) {
        if ("event" in frame.value) {
          Queue.offerUnsafe(stream, frame.value.event);
          if (options.singleStream && Queue.sizeUnsafe(stream) >= 8) socket.pause();
          return;
        }
        streams.delete(frame.value.id);
        if (frame.value.ok) Queue.endUnsafe(stream);
        else
          Queue.failCauseUnsafe(stream, Cause.fail(new CallFailed({ error: frame.value.error })));
        return;
      }
      if ("event" in frame.value) return;
      const waiter = pending.get(frame.value.id);
      if (waiter === undefined) return;
      pending.delete(frame.value.id);
      Deferred.doneUnsafe(
        waiter,
        frame.value.ok
          ? Effect.succeed(frame.value.result)
          : Effect.fail(new CallFailed({ error: frame.value.error })),
      );
    }),
  );
  socket.on("close", () => {
    Deferred.doneUnsafe(welcome, Effect.fail(lost));
    for (const waiter of pending.values()) Deferred.doneUnsafe(waiter, Effect.fail(lost));
    pending.clear();
    for (const stream of streams.values()) Queue.failCauseUnsafe(stream, Cause.fail(lost));
    streams.clear();
  });

  const write = (frame: unknown) =>
    encodeJson(frame).pipe(
      Effect.orDie,
      Effect.flatMap((line) => Effect.sync(() => socket.write(`${line}\n`))),
    );

  yield* write({
    type: "hello",
    protocol: options.protocol ?? PROTOCOL_VERSION,
    build: options.build ?? BUILD_VERSION,
    client: options.client,
    ...(options.adapter === undefined ? {} : { adapter: options.adapter }),
    ...(options.hook === undefined ? {} : { hook: options.hook }),
    ...(options.unidentifiedAgent === true ? { unidentifiedAgent: true } : {}),
  });

  return {
    welcome: yield* Deferred.await(welcome),
    call: (call) =>
      Effect.suspend(() => {
        if (socket.destroyed) return Effect.fail(lost);
        const id = String(nextId++);
        const waiter = Deferred.makeUnsafe<unknown, CallFailed | ConnectionLost>();
        pending.set(id, waiter);
        return write({ id, call }).pipe(Effect.andThen(Deferred.await(waiter)));
      }),
    subscribe: (name, input) =>
      Stream.unwrap(
        Effect.gen(function* () {
          if (socket.destroyed) return yield* lost;
          const id = String(nextId++);
          const queue = yield* Queue.unbounded<unknown, CallFailed | ConnectionLost | Cause.Done>();
          streams.set(id, queue);
          yield* write({ id, call: { type: "subscribe", name, input } });
          const feed = Stream.fromQueue(queue);
          if (!options.singleStream) return feed;
          return feed.pipe(
            Stream.tap(() =>
              Effect.sync(() => {
                if (socket.isPaused() && Queue.sizeUnsafe(queue) < 4) socket.resume();
              }),
            ),
          );
        }),
      ),
  } satisfies Connection;
});
