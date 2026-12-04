/** The Attach module's operations that clients call (`engine/Operation.ts`). */
import * as Schema from "effect/Schema";
import { AdapterFrame } from "../adapters/AdapterHub.ts";
import { AgentCredentials } from "../adapters/agentIdentity.ts";
import { HookPrincipal } from "../engine/Module.ts";
import { commandOperation, queryOperation, streamOperation } from "../engine/Operation.ts";

export const THREAD_ATTACH = "thread.attach";
export const ATTACH_WRAPPER_READY = "attach.wrapper-ready";
export const ATTACH_STARTED = "attach.started";
export const ATTACH_EXITED = "attach.exited";
export const ATTACH_CLAIMABLE = "attach.claimable";
export const THREAD_DETACH = "thread.detach";
export const ATTACH_INSTRUCTIONS = "attach.instructions";
export const ATTACH_DRY_RUN = "attach.dry-run";
export const ADAPTER_DELIVERIES = "adapter.deliveries";

/** Who asked for an Attach: the user, an agent Attaching its own descendant, or a Hook by name. */
export const RequestedBy = Schema.Union([
  Schema.Literals(["human", "agent"]),
  Schema.TemplateLiteral(["hook:", Schema.String]),
]);
export type RequestedBy = typeof RequestedBy.Type;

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

/** The Attach an `attach.ended` event ended, for the Hooks it runs (`../hooks/HooksModule.ts`). */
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
/** What a Layout gets on stdin. Fields may be added; `version` changes only when one changes. */
export const LayoutRequest = Schema.Struct({
  version: Schema.Literal(1),
  thread: Schema.Struct({ id: Schema.String, name: Schema.String }),
  /** Null for a Thread outside any Project (ADR-0016). */
  project: Schema.NullOr(
    Schema.Struct({ name: Schema.String, root: Schema.String, rexSession: Schema.String }),
  ),
  harness: Schema.String,
  cwd: Schema.String,
  /** The Rex block the Attach was asked from, when the asker named one. */
  origin: Schema.NullOr(Schema.Struct({ block: Schema.String })),
  /** The Thread's Parent, with the block its TUI runs in while it is Attached. */
  parent: Schema.NullOr(
    Schema.Struct({ id: Schema.String, name: Schema.String, block: Schema.NullOr(Schema.String) }),
  ),
  requestedBy: RequestedBy,
  /** Whether the new block should take focus. */
  focus: Schema.Boolean,
  /**
   * `regent attach <id> --here`, with absolute paths to Node and regent and the Daemon's state
   * and config directories. Run it as is, with no shell, in the block the Layout chooses.
   */
  command: Schema.Array(Schema.String),
});
export type LayoutRequest = typeof LayoutRequest.Type;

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
  /**
   * The Rex session the default Layout opens the TUI in, or null when it opens beside the Origin
   * in whichever session holds it (a Thread outside any Project). A best guess: a Role's or
   * Project's own Layout places it as it likes, and an Origin Rex can't find sends it to `regent`.
   */
  rexSession: Schema.NullOr(Schema.String),
  /** With `here`, while `attaching`: the Attach that `attach.claimable` waits on. */
  attachId: Schema.optionalKey(Schema.String),
  /** The Rex block the Thread's TUI already runs in, when it is Attached and regent knows it. */
  block: Schema.optionalKey(Schema.String),
});
export type AttachResult = typeof AttachResult.Type;

/** Where an Attach's TUI opens, for a sentence: "its TUI opens <where>". */
export const whereTuiOpens = (result: AttachResult) =>
  result.rexSession === null ? "beside the Origin's tab" : `in Rex session ${result.rexSession}`;

/** Who asks for an Attach and from where: `thread.attach` and its dry run take the same. */
const AttachAsk = {
  /** The Rex block the Attach was asked from (GLOSSARY: Origin). */
  origin: Schema.optionalKey(Schema.String),
  /** Whether the Layout takes focus. Defaults to true for the user's Attach, false otherwise. */
  focus: Schema.optionalKey(Schema.Boolean),
  /** An agent's credentials, when an agent asks (`../adapters/agentIdentity.ts`). */
  from: Schema.optionalKey(AgentCredentials),
};
export type AttachAsk = Schema.Struct<typeof AttachAsk>["Type"];

export const ThreadAttach = commandOperation(THREAD_ATTACH, {
  payload: Schema.Struct({
    ...AttachAsk,
    /**
     * `regent attach --here`: the caller runs the TUI itself, so no Layout opens. It claims the
     * Thread's pending Attach, or starts its own.
     */
    here: Schema.optionalKey(Schema.Boolean),
  }),
  result: AttachResult,
});

export const DetachRequestResult = Schema.Struct({
  /**
   * `headless`: the Thread was not Attached, so nothing changed. `closing`: its TUI was told to
   * close, and the Thread Detaches when it exits; a TUI still opening closes once it starts.
   * `kept`: a Hook's or an agent's Detach of a TUI that is the user's.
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
    /** A Hook's Detach of a TUI the user opened or typed in. Refused for agents. */
    force: Schema.optionalKey(Schema.Boolean),
    /** An agent's credentials, when an agent asks (`../adapters/agentIdentity.ts`). */
    from: Schema.optionalKey(AgentCredentials),
  }),
  result: DetachRequestResult,
});

/** Which Layout an Attach runs: the Thread's own (set from its Role), its Project's, or the default. */
export const ChosenLayout = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("default") }),
  Schema.Struct({
    kind: Schema.Literal("thread"),
    argv: Schema.Array(Schema.String),
    role: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("project"),
    argv: Schema.Array(Schema.String),
    file: Schema.String,
  }),
]);
export type ChosenLayout = typeof ChosenLayout.Type;

/**
 * `regent attach --dry-run`: the Layout request `thread.attach` with the same payload would send
 * now, and the Layout that would get it. It reads only, so it takes no Lease and records nothing.
 */
export const AttachDryRun = queryOperation(ATTACH_DRY_RUN, {
  input: Schema.Struct({ threadId: Schema.String, ...AttachAsk }),
  result: Schema.Struct({
    thread: Schema.String,
    layout: ChosenLayout,
    request: LayoutRequest,
    /**
     * Set when the Thread is already Attached or being Attached, so an Attach now would run no
     * Layout: what it would do instead, as `thread.attach`'s outcome.
     */
    instead: Schema.optionalKey(
      Schema.Struct({
        outcome: Schema.Literals(["focused", "attached", "pending"]),
        block: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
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
  /**
   * The PATH the Thread's Headless process gets, whose entries the pane lacks the wrapper adds
   * after the pane's (#220). Unset from a Daemon older than it, or one with no PATH.
   */
  path: Schema.optionalKey(Schema.String),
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

/**
 * How a Detach went, for the wrapper's last words and the tests. `shared`: the TUI left the
 * Headless process it shared (Codex), which runs on.
 */
export const DetachResult = Schema.Struct({
  /** `settling`: the Thread resumes once what the TUI was handed is settled (#414). */
  outcome: Schema.Literals(["continued", "idle", "held", "shared", "settling"]),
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
