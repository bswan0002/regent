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
 * The handshake frames (`hello`, `welcome`, and the error that answers `hello`) are the one
 * part every version must read, because a client meets Daemons of other versions there. They
 * only ever gain optional fields. A Daemon reports its versions and `activity` in both answers,
 * so a newer CLI can tell whether restarting an older Daemon would cut off work.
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

/**
 * What stopping the Daemon now would cut off: Threads with a Headless turn in progress (a turn
 * open, or a delivery not yet taken by the Harness), and Threads whose Lease is held by an
 * Attached TUI or by one being Attached (`attached` and `birth` Leases).
 */
export const DaemonActivity = Schema.Struct({
  turns: Schema.Number,
  attached: Schema.Number,
});
export type DaemonActivity = typeof DaemonActivity.Type;

/** Optional, because Daemons from before #25 do not send it. */
export const Welcome = Schema.Struct({
  type: Schema.Literal("welcome"),
  protocol: Schema.Number,
  build: Schema.String,
  pid: Schema.Number,
  activity: Schema.optionalKey(DaemonActivity),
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

/** The error that answers `hello`. The Daemon's fields are optional: Daemons from before #25 omit them. */
const HelloError = Schema.Struct({
  type: Schema.Literal("error"),
  error: ProtocolError,
  protocol: Schema.optionalKey(Schema.Number),
  build: Schema.optionalKey(Schema.String),
  activity: Schema.optionalKey(DaemonActivity),
});

/** The first frame the Daemon writes: `welcome`, or an error that ends the connection. */
export const HelloResult = Schema.Union([Welcome, HelloError]);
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

/** A protocol and build version pair, as a Daemon or client runs it. */
export interface Versions {
  readonly protocol: number;
  readonly build: string;
}

export const currentVersions: Versions = { protocol: PROTOCOL_VERSION, build: BUILD_VERSION };

/**
 * Orders two `major.minor.patch` builds: negative when `a` is older. Prerelease and build
 * suffixes are ignored. Deviation from t3code's `compareExactServiceVersions`
 * (`apps/server/src/cloud/serviceProtocol.ts:209`), which also orders prerelease tags: regent
 * publishes no prereleases. Builds that do not parse are unordered and compare as 0, so the CLI
 * never restarts a Daemon it cannot prove older.
 */
export const compareBuilds = (a: string, b: string): number => {
  const parse = (build: string) => {
    const match = /^(\d+)\.(\d+)\.(\d+)/.exec(build);
    return match === null ? undefined : [Number(match[1]), Number(match[2]), Number(match[3])];
  };
  const left = parse(a);
  const right = parse(b);
  if (left === undefined || right === undefined) return 0;
  for (let index = 0; index < 3; index++) {
    if (left[index] !== right[index]) return left[index]! - right[index]!;
  }
  return 0;
};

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
