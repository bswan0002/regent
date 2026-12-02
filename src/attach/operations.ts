/** The Attach module's operations that clients call (`engine/Operation.ts`). */
import * as Schema from "effect/Schema";
import { AdapterFrame } from "../adapters/AdapterHub.ts";
import { AgentCredentials } from "../adapters/agentIdentity.ts";
import { HookPrincipal } from "../engine/Module.ts";
import { commandOperation, streamOperation } from "../engine/Operation.ts";
import { DetachResult } from "./detach.ts";

export const THREAD_ATTACH = "thread.attach";
export const ATTACH_WRAPPER_READY = "attach.wrapper-ready";
export const ATTACH_STARTED = "attach.started";
export const ATTACH_EXITED = "attach.exited";
export const ATTACH_CLAIMABLE = "attach.claimable";
export const THREAD_DETACH = "thread.detach";
export const ATTACH_INSTRUCTIONS = "attach.instructions";
export const ADAPTER_DELIVERIES = "adapter.deliveries";

/** Who asked for an Attach: Ben, an agent Attaching its own descendant, or a Hook by name. */
export const RequestedBy = Schema.Union([
  Schema.Literals(["ben", "agent"]),
  Schema.TemplateLiteral(["hook:", Schema.String]),
]);
export type RequestedBy = typeof RequestedBy.Type;

/** The Attach an `attach.ended` event ended, for the Hooks it runs (`../hooks/HooksModule.ts`). */
const attachViewFields = {
  id: Schema.String,
  requestedBy: RequestedBy,
  origin: Schema.NullOr(Schema.String),
  block: Schema.NullOr(Schema.String),
};

/** The Attach a Mode Hook is told of: the Thread's own, or its Parent's. */
export const HookAttach = Schema.Struct({
  ...attachViewFields,
  /** After a Detach: who ran `regent detach`, or null when the TUI closed by itself. */
  detachedBy: Schema.optionalKey(Schema.NullOr(RequestedBy)),
});
export type HookAttach = typeof HookAttach.Type;

export const EndedAttach = Schema.Struct({
  ...attachViewFields,
  /** Its TUI ran: an Attach that never got one changed no Mode a Hook follows. */
  ran: Schema.Boolean,
  /** Who asked `regent detach` to close it, or null when its TUI ended by itself. */
  detachedBy: Schema.NullOr(RequestedBy),
  /** The Hook that asked to close it, whose causation depth the Detach carries. */
  hook: Schema.optionalKey(HookPrincipal),
});
export type EndedAttach = typeof EndedAttach.Type;

export const AttachResult = Schema.Struct({
  /**
   * `attaching`: the TUI opens once the Headless process has exited. `focused`: the Thread was
   * already Attached, and its block was focused. `attached`: it was already Attached, and
   * nothing was focused: its block is unknown (its TUI runs outside Rex), or focus was not asked.
   * `pending`: an earlier Attach is still opening.
   */
  outcome: Schema.Literals(["attaching", "focused", "attached", "pending"]),
  thread: Schema.String,
  /** The Headless turn was running, so it stops at its next tool boundary first. */
  midTurn: Schema.Boolean,
  rexSession: Schema.String,
  /** With `here`, while `attaching`: the Attach that `attach.claimable` waits on. */
  attachId: Schema.optionalKey(Schema.String),
  /** The Rex block the Thread's TUI already runs in, when it is Attached and regent knows it. */
  block: Schema.optionalKey(Schema.String),
});
export type AttachResult = typeof AttachResult.Type;

export const ThreadAttach = commandOperation(THREAD_ATTACH, {
  payload: Schema.Struct({
    /** The Rex block the Attach was asked from (GLOSSARY: Origin). */
    origin: Schema.optionalKey(Schema.String),
    /** Whether the Layout takes focus. Defaults to true for Ben's Attach, false otherwise. */
    focus: Schema.optionalKey(Schema.Boolean),
    /**
     * `regent attach --here`: the caller runs the TUI itself, so no Layout opens. It claims the
     * Thread's pending Attach, or starts its own.
     */
    here: Schema.optionalKey(Schema.Boolean),
    /** An agent's credentials, when an agent asks (`../adapters/agentIdentity.ts`). */
    from: Schema.optionalKey(AgentCredentials),
  }),
  result: AttachResult,
});

export const DetachRequestResult = Schema.Struct({
  /**
   * `headless`: the Thread was not Attached, so nothing changed. `closing`: its TUI was told to
   * close, and the Thread Detaches when it exits; a TUI still opening closes once it starts.
   * `kept`: a Hook's or an agent's Detach of a TUI that is Ben's.
   */
  outcome: Schema.Literals(["headless", "closing", "kept"]),
  thread: Schema.String,
  /** Why the TUI was kept. */
  reason: Schema.optionalKey(Schema.String),
});
export type DetachRequestResult = typeof DetachRequestResult.Type;

/** `regent detach`: close the Thread's TUI, which Detaches it as closing the TUI would. */
export const ThreadDetach = commandOperation(THREAD_DETACH, {
  payload: Schema.Struct({
    /** A Hook's Detach of a TUI Ben opened or typed in. Refused for agents. */
    force: Schema.optionalKey(Schema.Boolean),
    /** An agent's credentials, when an agent asks (`../adapters/agentIdentity.ts`). */
    from: Schema.optionalKey(AgentCredentials),
  }),
  result: DetachRequestResult,
});

/**
 * What `regent attach --here` waits for before it reports `attach.wrapper-ready`: the Attach is
 * ready for its TUI (the Headless process has exited, or a shared one serves it), or it ended
 * first, and why.
 */
export const AttachClaimable = streamOperation(ATTACH_CLAIMABLE, {
  input: Schema.Struct({ threadId: Schema.String, attachId: Schema.String }),
  event: Schema.Union([
    Schema.Struct({ state: Schema.Literal("claimable") }),
    Schema.Struct({ state: Schema.Literal("ended"), detail: Schema.String }),
  ]),
});

/**
 * The attached-run wrapper (`regent attach --here`) proves itself with the Attach id and a token
 * it made: its first report records the token's hash, and later reports must match it.
 */
const WrapperReport = { attachId: Schema.String, token: Schema.String };

/**
 * What the Daemon tells a running wrapper: `close` its TUI (`regent detach`), or that its Attach
 * is `over`, so nothing more will come.
 */
export const AttachInstructions = streamOperation(ATTACH_INSTRUCTIONS, {
  input: Schema.Struct({ threadId: Schema.String, ...WrapperReport }),
  event: Schema.Struct({ instruction: Schema.Literals(["close", "over"]) }),
});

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
 * An Attached Thread's Adapter registers here and gets its deliveries, every one: a reader that
 * falls behind gets them late, never a `dropped` marker in their place (#107).
 */
export const AdapterDeliveries = streamOperation(ADAPTER_DELIVERIES, {
  input: Schema.Struct({ from: AgentCredentials }),
  event: AdapterFrame,
});
