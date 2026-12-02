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
 * only ever gain optional fields, and a client reads them leniently: a frame from another version
 * must never fail to decode. A Daemon reports its versions and `activity` in both answers,
 * so a newer CLI can tell whether restarting an older Daemon would cut off work.
 *
 * "Call" and "result" name the transport on purpose: Request and Reply are domain terms
 * (Messages between Threads, see GLOSSARY.md).
 */
import * as Schema from "effect/Schema";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Resolves the checkout root once, at module load.
import * as NodePath from "node:path";
import packageJson from "../package.json" with { type: "json" };
import { readBuild } from "./buildIdentity.ts";

/** Bump on any change a client of the previous version cannot read. */
export const PROTOCOL_VERSION = 4;
/**
 * A build that tests pin with `REGENT_BUILD`: a live suite pins its CLIs and Daemon to one build,
 * so a commit to the checkout mid-run does not make its later CLIs newer than its Daemon (#193).
 */
export const PINNED_BUILD: string | undefined = process.env["REGENT_BUILD"];
/** See `buildIdentity.ts`: `<short hash>@<commit time>` in a checkout, else the package version. */
export const BUILD_VERSION: string =
  PINNED_BUILD ?? readBuild(NodePath.resolve(import.meta.dirname, ".."), packageJson.version);

export const ClientKind = Schema.Literals(["cli", "hook", "adapter", "wrapper"]);
export type ClientKind = typeof ClientKind.Type;

/**
 * Who an Adapter speaks for: its Thread, its launch's token, and its Harness session (see
 * `src/adapters/agentIdentity.ts`). An Adapter sends it in `hello`, so the Daemon can raise an
 * Attention item for the right Thread even when it refuses the Adapter's versions.
 */
export const AdapterIdentity = Schema.Struct({
  threadId: Schema.String,
  token: Schema.String,
  session: Schema.String,
  /** The Adapter's own Harness. Not checked against the registry: it only names the Adapter. */
  harness: Schema.String,
  /** The model its Harness runs, when the Adapter knows it (pi), for a Thread with none (#245). */
  model: Schema.optionalKey(Schema.String),
});
export type AdapterIdentity = typeof AdapterIdentity.Type;

export const Hello = Schema.Struct({
  type: Schema.Literal("hello"),
  protocol: Schema.Number,
  build: Schema.String,
  client: ClientKind,
  /** Adapters only. Older Daemons ignore it. */
  adapter: Schema.optionalKey(AdapterIdentity),
  /**
   * A CLI run by a Hook: the run's credential (`src/hooks/HookRuns.ts`). The Daemon takes the
   * connection's commands as the Hook's, and refuses the connection once the run has ended.
   */
  hook: Schema.optionalKey(Schema.Struct({ credential: Schema.String })),
});
export type Hello = typeof Hello.Type;

/**
 * What stopping the Daemon now would cut off: Threads with a Headless turn in progress (a turn
 * open, or a delivery not yet taken by the Harness), and Threads Attached or being Attached (an
 * Attach recorded, as `regent list` shows them: a shared Codex Attach holds no Lease, #243). A
 * running Claude subagent counts as a turn. `background` counts Threads whose Headless process
 * reports background work pending (Claude background tasks or a scheduled wakeup), which a stop
 * would kill.
 */
export const DaemonActivity = Schema.Struct({
  turns: Schema.Number,
  attached: Schema.Number,
  background: Schema.Number,
});
export type DaemonActivity = typeof DaemonActivity.Type;

/**
 * `activity` as Daemons of any version send it. Counts added after the first are optional: a
 * Daemon that omits `background` predates Claude Headless (#5), so it has none.
 */
const ActivityReport = Schema.Struct({
  turns: Schema.Number,
  attached: Schema.Number,
  background: Schema.optionalKey(Schema.Number),
});
const decodeActivityReport = Schema.decodeUnknownOption(ActivityReport);

/**
 * A handshake's `activity`, or undefined when the Daemon sent none or one this client cannot
 * read. Undefined means "unknown", which never allows a restart.
 */
export const readActivity = (report: unknown): DaemonActivity | undefined => {
  if (report === undefined) return undefined;
  const decoded = decodeActivityReport(report);
  return decoded._tag === "Some" ? { background: 0, ...decoded.value } : undefined;
};

/** `activity` is read with `readActivity`: Daemons from before #25 do not send it. */
const WelcomeFrame = Schema.Struct({
  type: Schema.Literal("welcome"),
  protocol: Schema.Number,
  build: Schema.String,
  pid: Schema.Number,
  activity: Schema.optionalKey(Schema.Unknown),
});

/** A Daemon's welcome, as a client holds it. */
export interface Welcome {
  readonly protocol: number;
  readonly build: string;
  readonly pid: number;
  readonly activity?: DaemonActivity;
}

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
  activity: Schema.optionalKey(Schema.Unknown),
});

/** The first frame the Daemon writes: `welcome`, or an error that ends the connection. */
export const HelloResult = Schema.Union([WelcomeFrame, HelloError]);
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
