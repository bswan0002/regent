/**
 * The Daemon socket protocol: newline-delimited JSON over a Unix socket.
 *
 * Every connection opens with a `hello` frame that carries the protocol and
 * build versions. The Daemon answers `welcome`, or `error` with code
 * `protocol_mismatch` and closes the connection. After that, each request
 * carries a client-chosen `id` and gets exactly one reply with the same `id`.
 */
import * as Schema from "effect/Schema";
import packageJson from "../package.json" with { type: "json" };

/** Bump on any change a client of the previous version cannot read. */
export const PROTOCOL_VERSION = 1;
export const BUILD_VERSION: string = packageJson.version;

export const ClientKind = Schema.Literals(["cli", "hook", "adapter", "wrapper"]);
export type ClientKind = typeof ClientKind.Type;

export const Hello = Schema.Struct({
  type: Schema.Literal("hello"),
  protocol: Schema.Number,
  build: Schema.String,
  client: ClientKind,
});
export type Hello = typeof Hello.Type;

export const Welcome = Schema.Struct({
  type: Schema.Literal("welcome"),
  protocol: Schema.Number,
  build: Schema.String,
  pid: Schema.Number,
});
export type Welcome = typeof Welcome.Type;

/** A command as a client sends it. `commandId` is chosen by the client and stays stable across retries. */
export const CommandEnvelope = Schema.Struct({
  commandId: Schema.String,
  type: Schema.String,
  threadId: Schema.optionalKey(Schema.String),
  payload: Schema.Unknown,
});
export type CommandEnvelope = typeof CommandEnvelope.Type;

export const StatusRequest = Schema.Struct({ type: Schema.Literal("status") });
export const StopRequest = Schema.Struct({ type: Schema.Literal("stop") });
export const DispatchRequest = Schema.Struct({
  type: Schema.Literal("dispatch"),
  command: CommandEnvelope,
});
export const QueryRequest = Schema.Struct({
  type: Schema.Literal("query"),
  name: Schema.String,
  input: Schema.optionalKey(Schema.Unknown),
});

export const Request = Schema.Union([StatusRequest, StopRequest, DispatchRequest, QueryRequest]);
export type Request = typeof Request.Type;

export const RequestFrame = Schema.Struct({
  id: Schema.String,
  request: Request,
});
export type RequestFrame = typeof RequestFrame.Type;

export const ErrorCode = Schema.Literals([
  "protocol_mismatch",
  "bad_frame",
  "unknown_command",
  "unknown_query",
  "invalid_payload",
  "rejected",
  "command_id_conflict",
  "shutting_down",
  "internal",
]);
export type ErrorCode = typeof ErrorCode.Type;

export const ProtocolError = Schema.Struct({
  code: ErrorCode,
  message: Schema.String,
});
export type ProtocolError = typeof ProtocolError.Type;

export const ReplyFrame = Schema.Union([
  Schema.Struct({ id: Schema.String, ok: Schema.Literal(true), result: Schema.Unknown }),
  Schema.Struct({ id: Schema.String, ok: Schema.Literal(false), error: ProtocolError }),
]);
export type ReplyFrame = typeof ReplyFrame.Type;

/** The first frame the Daemon writes: `welcome`, or an error that ends the connection. */
export const HelloReply = Schema.Union([
  Welcome,
  Schema.Struct({ type: Schema.Literal("error"), error: ProtocolError }),
]);
export type HelloReply = typeof HelloReply.Type;

export interface StatusResult {
  readonly type: "status";
  readonly pid: number;
  readonly protocol: number;
  readonly build: string;
  readonly threads: number;
}

export const protocolMismatchMessage = (daemon: number, client: number): string =>
  `The Daemon speaks protocol ${daemon} and this client speaks protocol ${client}. ` +
  (daemon < client
    ? "Run `regent daemon stop`, then retry so a current Daemon starts."
    : "Update this client to the regent version the Daemon runs, or stop the Daemon with a matching `regent daemon stop`.");

/** Splits a byte stream into LF-terminated lines. Splits on LF only, as t3code's pi RPC framing does. */
export const makeLineSplitter = (onLine: (line: string) => void) => {
  let buffered = "";
  return (chunk: string) => {
    buffered += chunk;
    let index = buffered.indexOf("\n");
    while (index !== -1) {
      const line = buffered.slice(0, index);
      buffered = buffered.slice(index + 1);
      if (line.length > 0) onLine(line);
      index = buffered.indexOf("\n");
    }
  };
};
