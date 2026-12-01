/** The Attach module's operations that clients call (`engine/Operation.ts`). */
import * as Schema from "effect/Schema";
import { AdapterFrame } from "../adapters/AdapterHub.ts";
import { AgentCredentials } from "../adapters/agentIdentity.ts";
import { Dropped } from "../engine/boundedFeed.ts";
import { commandOperation, streamOperation } from "../engine/Operation.ts";
import { DetachResult } from "./detach.ts";

export const THREAD_ATTACH = "thread.attach";
export const ATTACH_WRAPPER_READY = "attach.wrapper-ready";
export const ATTACH_STARTED = "attach.started";
export const ATTACH_EXITED = "attach.exited";
export const ADAPTER_DELIVERIES = "adapter.deliveries";

export const AttachResult = Schema.Struct({
  /**
   * `attaching`: the TUI opens once the Headless process has exited. `focused`: the Thread was
   * already Attached, and its block was focused. `attached`: it was already Attached in a block
   * regent does not know (its Layout's wrapper ran outside Rex), so nothing was focused.
   * `pending`: an earlier Attach is still opening.
   */
  outcome: Schema.Literals(["attaching", "focused", "attached", "pending"]),
  thread: Schema.String,
  /** The Headless turn was running, so it stops at its next tool boundary first. */
  midTurn: Schema.Boolean,
  rexSession: Schema.String,
});
export type AttachResult = typeof AttachResult.Type;

export const ThreadAttach = commandOperation(THREAD_ATTACH, {
  payload: Schema.Struct({}),
  result: AttachResult,
});

/** The attached-run wrapper proves itself with its launch file's Attach id and token. */
const WrapperReport = { attachId: Schema.String, token: Schema.String };

/** What the wrapper runs, from `attach.wrapper-ready`. */
export const WrapperLaunch = Schema.Struct({
  command: Schema.String,
  args: Schema.Array(Schema.String),
  cwd: Schema.String,
  /** The Role's `[launch] env` (#64), which the wrapper sets under regent's variables. */
  env: Schema.Record(Schema.String, Schema.String),
});
export type WrapperLaunch = typeof WrapperLaunch.Type;

export const AttachWrapperReady = commandOperation(ATTACH_WRAPPER_READY, {
  payload: Schema.Struct({
    ...WrapperReport,
    pid: Schema.Number,
    processStart: Schema.String,
    /** The Rex block the wrapper runs in (`REX_BLOCK`), when it knows. */
    block: Schema.optionalKey(Schema.String),
  }),
  result: WrapperLaunch,
});

export const AttachStarted = commandOperation(ATTACH_STARTED, {
  payload: Schema.Struct({ ...WrapperReport, pid: Schema.Number, processStart: Schema.String }),
  result: Schema.NullOr(DetachResult),
});

export const AttachExited = commandOperation(ATTACH_EXITED, {
  payload: Schema.Struct({
    ...WrapperReport,
    code: Schema.optionalKey(Schema.NullOr(Schema.Number)),
    signal: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
  result: Schema.NullOr(DetachResult),
});

/**
 * An Attached Thread's Adapter registers here and gets its deliveries. A reader that falls
 * behind gets a `dropped` marker, as every stream the engine bounds does.
 */
export const AdapterDeliveries = streamOperation(ADAPTER_DELIVERIES, {
  input: Schema.Struct({ from: AgentCredentials }),
  event: Schema.Union([AdapterFrame, Dropped]),
});
