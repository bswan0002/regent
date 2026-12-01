/**
 * The Daemon socket protocol: newline-delimited JSON over a Unix socket.
 *
 * Every connection opens with a `hello` frame that carries the protocol and
 * build versions. The Daemon answers `welcome`, or `error` with code
 * `protocol_mismatch` and closes the connection. After that, each call carries a
 * client-chosen `id` and gets exactly one result frame with the same `id`. A `subscribe` call
 * first gets any number of event frames with its `id`, and a result frame only if its stream
 * ends or fails.
 *
 * "Call" and "result" name the transport on purpose: Request and Reply are domain terms
 * (Messages between Threads, see GLOSSARY.md).
 */
import * as Schema from "effect/Schema";
import packageJson from "../package.json" with { type: "json" };

/** Bump on any change a client of the previous version cannot read. */
export const PROTOCOL_VERSION = 2;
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

const StatusCall = Schema.Struct({ type: Schema.Literal("status") });
const StopCall = Schema.Struct({ type: Schema.Literal("stop") });
const DispatchCall = Schema.Struct({
  type: Schema.Literal("dispatch"),
  command: CommandEnvelope,
});
const QueryCall = Schema.Struct({
  type: Schema.Literal("query"),
  name: Schema.String,
  input: Schema.optionalKey(Schema.Unknown),
});

/** A live stream, such as Peek. It runs until the client closes the connection. */
const SubscribeCall = Schema.Struct({
  type: Schema.Literal("subscribe"),
  name: Schema.String,
  input: Schema.optionalKey(Schema.Unknown),
});

/**
 * One Claude Code hook event, from the Adapter plugin's hook command. `input` is the hook's
 * stdin as Claude wrote it. The Daemon turns it into an engine command whose id is derived
 * from the event, so a duplicate event is ignored.
 */
const ClaudeHookCall = Schema.Struct({
  type: Schema.Literal("claude-hook"),
  threadId: Schema.String,
  token: Schema.String,
  event: Schema.String,
  input: Schema.Unknown,
});
export type ClaudeHookCall = typeof ClaudeHookCall.Type;

export const Call = Schema.Union([
  StatusCall,
  StopCall,
  DispatchCall,
  QueryCall,
  SubscribeCall,
  ClaudeHookCall,
]);
export type Call = typeof Call.Type;

export const CallFrame = Schema.Struct({
  id: Schema.String,
  call: Call,
});
export type CallFrame = typeof CallFrame.Type;

export const ErrorCode = Schema.Literals([
  "protocol_mismatch",
  "bad_frame",
  "unknown_command",
  "unknown_query",
  "invalid_payload",
  "rejected",
  "command_id_conflict",
  "internal",
]);
export type ErrorCode = typeof ErrorCode.Type;

export const ProtocolError = Schema.Struct({
  code: ErrorCode,
  message: Schema.String,
});
export type ProtocolError = typeof ProtocolError.Type;

export const ResultFrame = Schema.Union([
  Schema.Struct({ id: Schema.String, ok: Schema.Literal(true), result: Schema.Unknown }),
  Schema.Struct({ id: Schema.String, ok: Schema.Literal(false), error: ProtocolError }),
  Schema.Struct({ id: Schema.String, event: Schema.Unknown }),
]);
export type ResultFrame = typeof ResultFrame.Type;

/** The first frame the Daemon writes: `welcome`, or an error that ends the connection. */
export const HelloResult = Schema.Union([
  Welcome,
  Schema.Struct({ type: Schema.Literal("error"), error: ProtocolError }),
]);
export type HelloResult = typeof HelloResult.Type;

export const StatusResult = Schema.Struct({
  type: Schema.Literal("status"),
  pid: Schema.Number,
  protocol: Schema.Number,
  build: Schema.String,
  threads: Schema.Number,
});
export type StatusResult = typeof StatusResult.Type;

export const StopResult = Schema.Struct({
  type: Schema.Literal("stopping"),
  pid: Schema.Number,
});
export type StopResult = typeof StopResult.Type;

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
