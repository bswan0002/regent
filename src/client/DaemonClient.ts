/**
 * The one typed daemon client, and the only writer of command envelopes apart from the Claude
 * hook script (ADR-0008, #99 amendment). Payloads go as given, so the daemon still reports a bad
 * one; a fresh result is checked against its Schema but handed on as sent, so no field is dropped,
 * and a replayed one comes back as stored.
 */
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type {
  CommandOperation,
  EventOf,
  InputOf,
  PayloadOf,
  QueryOperation,
  ResultOf,
  StreamOperation,
  Wire,
} from "../engine/Operation.ts";
import type { SocketPathTooLong } from "../paths.ts";
import { StatusResult, StopResult, type Welcome } from "../protocol.ts";
import * as Connection from "./Connection.ts";

/** The daemon sent a result or event its operation's Schema does not describe. */
export class UnreadableResult extends Schema.TaggedError<UnreadableResult>()("UnreadableResult", {
  operation: Schema.String,
  issue: Schema.String,
}) {
  override get message(): string {
    return `The daemon's answer to ${this.operation} is not one this client can read: ${this.issue}`;
  }
}

export type CallError = Connection.CallFailed | Connection.ConnectionLost | UnreadableResult;

/** A command's result, and whether the daemon had already committed its id. */
export interface Reply<R> {
  readonly result: R;
  readonly replayed: boolean;
}

export interface DispatchOptions {
  /** The Thread the command is addressed to, if any. */
  readonly threadId?: string;
  /** Stable across retries of the same command. Defaults to a fresh id. */
  readonly commandId?: string;
}

export interface DaemonClient {
  readonly welcome: Welcome;
  readonly status: Effect.Effect<StatusResult, CallError>;
  /** Asks the daemon to stop; it answers with its pid, then stops. */
  readonly stop: Effect.Effect<StopResult, CallError>;
  readonly dispatch: <Op extends CommandOperation>(
    operation: Op,
    payload: PayloadOf<Op>,
    options?: DispatchOptions,
  ) => Effect.Effect<ResultOf<Op>, CallError>;
  /** `dispatch`, with whether it replayed. */
  readonly dispatchReply: <Op extends CommandOperation>(
    operation: Op,
    payload: PayloadOf<Op>,
    options?: DispatchOptions,
  ) => Effect.Effect<Reply<ResultOf<Op>>, CallError>;
  readonly query: <Op extends QueryOperation>(
    operation: Op,
    input: InputOf<Op>,
  ) => Effect.Effect<ResultOf<Op>, CallError>;
  /** A stream's events. Ends if the daemon ends the stream. */
  readonly subscribe: <Op extends StreamOperation>(
    operation: Op,
    input: InputOf<Op>,
  ) => Stream.Stream<EventOf<Op>, CallError>;
}

const DispatchReply = Schema.Struct({ result: Schema.Unknown, replayed: Schema.Boolean });

/** The value as sent, once its Schema accepts it: decoding would drop fields it does not name. */
const checked = <A>(schema: Wire<A>, operation: string) => {
  const decode = Schema.decodeUnknownExit(schema);
  return (value: unknown): Effect.Effect<A, UnreadableResult> => {
    const exit = decode(value);
    return exit._tag === "Success"
      ? Effect.succeed(value as A)
      : Effect.fail(new UnreadableResult({ operation, issue: String(exit.cause) }));
  };
};

const checkReply = checked(DispatchReply, "dispatch");
const checkStatus = checked(StatusResult, "status");
const checkStop = checked(StopResult, "stop");

export const make = (connection: Connection.Connection): DaemonClient => {
  const dispatchReply = <Op extends CommandOperation>(
    operation: Op,
    payload: PayloadOf<Op>,
    options: DispatchOptions = {},
  ) =>
    connection
      .call({
        type: "dispatch",
        command: {
          commandId: options.commandId ?? SecureRandom.uuidV4Unsafe(),
          type: operation.name,
          ...(options.threadId === undefined ? {} : { threadId: options.threadId }),
          payload,
        },
      })
      .pipe(
        Effect.flatMap(checkReply),
        Effect.flatMap((reply) =>
          // A replay hands back what was stored, perhaps by an earlier build whose result
          // lacked a field this one declares: it replays as stored, unchecked.
          reply.replayed
            ? Effect.succeed({ result: reply.result as ResultOf<Op>, replayed: true })
            : checked(
                operation.result,
                operation.name,
              )(reply.result).pipe(Effect.map((result) => ({ result, replayed: false }))),
        ),
      );
  return {
    welcome: connection.welcome,
    status: connection.call({ type: "status" }).pipe(Effect.flatMap(checkStatus)),
    stop: connection.call({ type: "stop" }).pipe(Effect.flatMap(checkStop)),
    dispatchReply,
    dispatch: (operation, payload, options) =>
      dispatchReply(operation, payload, options).pipe(Effect.map((reply) => reply.result)),
    query: (operation, input) =>
      connection
        .call({ type: "query", name: operation.name, input })
        .pipe(Effect.flatMap(checked(operation.result, operation.name))),
    subscribe: (operation, input) => {
      const check = checked(operation.event, operation.name);
      return connection.subscribe(operation.name, input).pipe(Stream.mapEffect(check));
    },
  };
};

export const connect = (
  socketPath: string,
  options: Connection.ConnectOptions,
): Effect.Effect<
  DaemonClient,
  | SocketPathTooLong
  | Connection.DaemonUnreachable
  | Connection.HandshakeRejected
  | Connection.ConnectionLost,
  Scope.Scope
> => Connection.connect(socketPath, options).pipe(Effect.map(make));
