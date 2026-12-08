/** The attach module's operations that clients call (`engine/Operation.ts`). */
import * as Schema from "effect/Schema";
import { AdapterFrame, Pushed } from "../adapters/AdapterHub.ts";
import { AgentCredentials } from "../adapters/agentIdentity.ts";
import { HookPrincipal } from "../engine/Module.ts";
import {
  commandOperation,
  NoResult,
  queryOperation,
  streamOperation,
} from "../engine/Operation.ts";

export const THREAD_ATTACH = "thread.attach";
export const ATTACH_WRAPPER_READY = "attach.wrapper-ready";
export const ATTACH_STARTED = "attach.started";
export const ATTACH_EXITED = "attach.exited";
export const ATTACH_CLAIMABLE = "attach.claimable";
export const ATTACH_OPENED = "attach.opened";
export const THREAD_DETACH = "thread.detach";
export const ATTACH_INSTRUCTIONS = "attach.instructions";
export const ATTACH_DRY_RUN = "attach.dry-run";
export const ATTACH_LAUNCH_ENV = "attach.launch-env";
export const ATTACH_HURRY = "attach.hurry";
export const ATTACH_CANCEL = "attach.cancel";
export const ADAPTER_DELIVERIES = "adapter.deliveries";

/**
 * Who asked for an attach, or for its end: the user, an agent, a hook
 * by name, or the Daemon, which closes a TUI when a workspace that could not be made archives the
 * Thread under it (#651), and when the attach's watch sees the TUI's Rex block closed (#755).
 */
export const RequestedBy = Schema.Union([
  Schema.Literals(["human", "agent", "daemon"]),
  Schema.TemplateLiteral(["hook:", Schema.String]),
]);
export type RequestedBy = typeof RequestedBy.Type;

const attachViewFields = {
  id: Schema.String,
  requestedBy: RequestedBy,
  origin: Schema.NullOr(Schema.String),
  block: Schema.NullOr(Schema.String),
};

/** The attach a mode hook is told of: the Thread's own, or its parent's. */
export const HookAttach = Schema.Struct({
  ...attachViewFields,
  /** After a detach: who asked to close the TUI (#651), or null when it closed by itself. */
  detachedBy: Schema.optionalKey(Schema.NullOr(RequestedBy)),
});
export type HookAttach = typeof HookAttach.Type;

/** The attach an `attach.ended` event ended, for the hooks it runs (`../hooks/HooksModule.ts`). */
export const EndedAttach = Schema.Struct({
  ...attachViewFields,
  /** Its TUI ran: an attach that never got one changed no mode a hook follows. */
  ran: Schema.Boolean,
  /** Who asked to close it (#651), or null when its TUI ended by itself. */
  detachedBy: Schema.NullOr(RequestedBy),
  /** The hook that asked to close it, whose causation depth the detach carries. */
  hook: Schema.optionalKey(HookPrincipal),
});
export type EndedAttach = typeof EndedAttach.Type;
/** What a layout gets on stdin. Fields may be added; `version` changes only when one changes. */
export const LayoutRequest = Schema.Struct({
  version: Schema.Literal(1),
  thread: Schema.Struct({ id: Schema.String, name: Schema.String }),
  /** Null for a Thread outside any project (ADR-0016). */
  project: Schema.NullOr(
    Schema.Struct({ name: Schema.String, root: Schema.String, rexSession: Schema.String }),
  ),
  harness: Schema.String,
  cwd: Schema.String,
  /** The Rex block the attach was asked from, when the asker named one. */
  origin: Schema.NullOr(Schema.Struct({ block: Schema.String })),
  /** The Thread's parent, with the block its TUI runs in while it is attached. */
  parent: Schema.NullOr(
    Schema.Struct({ id: Schema.String, name: Schema.String, block: Schema.NullOr(Schema.String) }),
  ),
  requestedBy: RequestedBy,
  /** Whether the new block should take focus. */
  focus: Schema.Boolean,
  /**
   * `regent attach <id> --here`, with absolute paths to Node and regent and the daemon's state
   * and config directories. Run it as is, with no shell, in the block the layout chooses.
   */
  command: Schema.Array(Schema.String),
});
export type LayoutRequest = typeof LayoutRequest.Type;

export const AttachResult = Schema.Struct({
  /**
   * `attaching`: the TUI opens once the headless process has exited. `focused`: the Thread was
   * already attached, and its block was focused. `attached`: it was already attached, and
   * nothing was focused: its block is unknown (its TUI runs outside Rex), or focus was not asked.
   * `pending`: an earlier attach is still opening.
   */
  outcome: Schema.Literals(["attaching", "focused", "attached", "pending"]),
  thread: Schema.String,
  /** The headless turn was running, so it stops at its next tool boundary first. */
  midTurn: Schema.Boolean,
  /**
   * The Rex session the default layout opens the TUI in, or null when it opens beside the origin
   * in whichever session holds it (a Thread outside any project). A best guess: a role's or
   * project's own layout places it as it likes, and an origin Rex can't find sends it to `regent`.
   */
  rexSession: Schema.NullOr(Schema.String),
  /**
   * While `attaching`: the attach, which `attach.opened` (#534) and, with `here`,
   * `attach.claimable` wait on.
   */
  attachId: Schema.optionalKey(Schema.String),
  /** The Rex block the Thread's TUI already runs in, when it is attached and regent knows it. */
  block: Schema.optionalKey(Schema.String),
});
export type AttachResult = typeof AttachResult.Type;

/** Where an attach's TUI opens, for a sentence: "its TUI opens <where>". */
export const whereTuiOpens = (result: AttachResult) =>
  result.rexSession === null ? "beside the origin's tab" : `in Rex session ${result.rexSession}`;

/** Who asks for an attach and from where: `thread.attach` and its dry run take the same. */
const AttachAsk = {
  /** The Rex block the attach was asked from (GLOSSARY: Origin). */
  origin: Schema.optionalKey(Schema.String),
  /** Whether the layout takes focus. Defaults to true for the user's attach, false otherwise. */
  focus: Schema.optionalKey(Schema.Boolean),
  /** An agent's credentials, when an agent asks (`../adapters/agentIdentity.ts`). */
  from: Schema.optionalKey(AgentCredentials),
  /**
   * `regent attach --layout` (#782): the named layout this attach opens the TUI through, a
   * `[layouts]` entry or a built-in, over the Thread's own and its project's.
   */
  layout: Schema.optionalKey(Schema.String),
};
export type AttachAsk = Schema.Struct<typeof AttachAsk>["Type"];

export const ThreadAttach = commandOperation(THREAD_ATTACH, {
  payload: Schema.Struct({
    ...AttachAsk,
    /**
     * `regent attach --here`: the caller runs the TUI itself, so no layout opens. It claims the
     * Thread's pending attach, or starts its own.
     */
    here: Schema.optionalKey(Schema.Boolean),
  }),
  result: AttachResult,
});

export const DetachRequestResult = Schema.Struct({
  /**
   * `headless`: the Thread was not attached, so nothing changed. `closing`: its TUI was told to
   * close, and the Thread detaches when it exits; a TUI still opening closes once it starts.
   * `kept`: a hook's or an agent's detach of a TUI that is the user's.
   */
  outcome: Schema.Literals(["headless", "closing", "kept"]),
  thread: Schema.String,
  /** Why the TUI was kept. */
  reason: Schema.optionalKey(Schema.String),
});
export type DetachRequestResult = typeof DetachRequestResult.Type;

/** `regent detach`: close the Thread's TUI, which detaches it as closing the TUI would. */
export const ThreadDetach = commandOperation(THREAD_DETACH, {
  payload: Schema.Struct({
    /** A hook's detach of a TUI the user opened or typed in. Refused for agents. */
    force: Schema.optionalKey(Schema.Boolean),
    /** An agent's credentials, when an agent asks (`../adapters/agentIdentity.ts`). */
    from: Schema.optionalKey(AgentCredentials),
  }),
  result: DetachRequestResult,
});

/**
 * Which layout an attach runs: one it names, the Thread's own (set from its role), its project's,
 * or the default. A named one is `named`, with where it was named.
 */
export const ChosenLayout = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("default") }),
  Schema.Struct({
    kind: Schema.Literal("named"),
    name: Schema.String,
    /** `attach`: `--layout`. `thread`: the Thread's own layout, from its role. */
    from: Schema.Literals(["attach", "thread"]),
    /** The Thread's role, when the Thread's own layout names it. */
    role: Schema.optionalKey(Schema.NullOr(Schema.String)),
    /** Its `[layouts]` command; absent for a built-in. */
    argv: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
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
 * `regent attach --dry-run`: the layout request `thread.attach` with the same payload would send
 * now, and the layout that would get it. It reads only, so it takes no lease and records nothing.
 */
export const AttachDryRun = queryOperation(ATTACH_DRY_RUN, {
  input: Schema.Struct({ threadId: Schema.String, ...AttachAsk }),
  result: Schema.Struct({
    thread: Schema.String,
    layout: ChosenLayout,
    request: LayoutRequest,
    /**
     * Set when the Thread is already attached or being attached, so an attach now would run no
     * layout: what it would do instead, as `thread.attach`'s outcome.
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
 * What `regent attach --here` waits for before it reports `attach.wrapper-ready`: the attach is
 * ready for its TUI (the headless process has exited, or a shared one serves it), or it ended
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
 * What `regent attach` waits for (#534): the attach's layout opened its pane, or the attach failed,
 * with the `attach-failed` item's summary and hint, or it ended otherwise first, and why. An attach
 * `--here` claimed opens no layout, which counts as opened.
 */
export const AttachOpened = streamOperation(ATTACH_OPENED, {
  input: Schema.Struct({ threadId: Schema.String, attachId: Schema.String }),
  event: Schema.Union([
    Schema.Struct({ state: Schema.Literal("opened") }),
    Schema.Struct({ state: Schema.Literal("failed"), summary: Schema.String, hint: Schema.String }),
    Schema.Struct({ state: Schema.Literal("ended"), detail: Schema.String }),
  ]),
});

/**
 * Ctrl-C in a wrapper waiting for the handoff (#501): the headless turn is interrupted now instead
 * of at its next tool boundary, and the attach goes on.
 */
export const AttachHurry = commandOperation(ATTACH_HURRY, {
  payload: Schema.Struct({ attachId: Schema.String }),
  result: NoResult,
});

/**
 * The attached-run wrapper (`regent attach --here`) proves itself with the attach id and a token
 * it made: its first report records the token's hash, and later reports must match it.
 */
const WrapperReport = { attachId: Schema.String, token: Schema.String };

/**
 * What the daemon tells a running wrapper: `close` its TUI (`regent detach`), or that its attach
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
 * How a detach went, for the wrapper's last words and the tests. `shared`: the TUI left the
 * headless process it shared (Codex), which runs on.
 */
export const DetachResult = Schema.Struct({
  /** `settling`: the Thread resumes once what the TUI was handed is settled (#414). */
  outcome: Schema.Literals(["continued", "idle", "held", "shared", "settling"]),
});

/**
 * The Thread's launch environment (#497, `../headless/launchEnv.ts`), for the wrapper that took
 * the attach, which proves it with its token. A query, not part of `attach.wrapper-ready`'s
 * result, because the engine stores a command's result, and this holds the daemon's and the
 * role's environment, secrets and all.
 */
export const AttachLaunchEnv = queryOperation(ATTACH_LAUNCH_ENV, {
  input: Schema.Struct({ threadId: Schema.String, ...WrapperReport }),
  result: Schema.Struct({
    env: Schema.Record(Schema.String, Schema.String),
    /** The variables the role's `[launch] env` names, which the pane does not override. */
    roleNames: Schema.Array(Schema.String),
  }),
});

/**
 * The pane of a wrapper that has not started its TUI closed (#501): the attach is called off. A
 * headless turn not yet stopped goes on; one already stopped resumes headless.
 */
export const AttachCancel = commandOperation(ATTACH_CANCEL, {
  payload: Schema.Struct({ attachId: Schema.String }),
  result: Schema.NullOr(DetachResult),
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
 * An attached Thread's adapter registers here and gets its deliveries, every one: a reader that
 * falls behind gets them late, never a `dropped` marker in their place (#107). An adapter that
 * takes one delivery at a time says which it handed on last (`pushed`), so its reconnect settles
 * what the dropped connection lost (#650).
 */
export const AdapterDeliveries = streamOperation(ADAPTER_DELIVERIES, {
  input: Schema.Struct({
    from: AgentCredentials,
    pushed: Schema.optionalKey(Pushed),
  }),
  event: AdapterFrame,
});
