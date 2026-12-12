/**
 * The Threads module's operations that clients call (`engine/Operation.ts`), and the Thread
 * views they return. The create payload is built here once (`createPayload`), so the CLI and
 * the agent tools cannot drift.
 */
import * as Schema from "effect/Schema";
import { AgentCredentials } from "../adapters/agentIdentity.ts";
import { ApprovalView } from "../approvals/approvals.ts";
import { RequestedBy } from "../attach/operations.ts";
import { AttentionItemView, AttentionKind } from "../attention/attention.ts";
import { HookEvent } from "../config/Config.ts";
import { Dropped } from "../engine/boundedFeed.ts";
import { HookRunView } from "../hooks/hookHistory.ts";
import { commandOperation, queryOperation, streamOperation } from "../engine/Operation.ts";
import { AccountPause, TurnState } from "../headless/operations.ts";
import { FailureView } from "../headless/turnFailure.ts";
import { PullRequestView } from "../pullRequests/pullRequests.ts";
import { Isolation } from "../roles/Roles.ts";
import { PendingWait } from "../waits/operations.ts";
import { WorkspaceState } from "../workspaces/workspaces.ts";
import { PermissionMode, ReplyTo } from "./vocabulary.ts";

/** `regent create` and `regent_create` (#830): the one command that creates Threads. */
export const THREAD_CREATE = "thread.create";
export const THREAD_RENAME = "thread.rename";
export const THREAD_ARCHIVE = "thread.archive";
/** `regent settle` (#511): done for now, hidden from the default views, and nothing else. */
export const THREAD_SETTLE = "thread.settle";
/** `regent unsettle` (#511). */
export const THREAD_UNSETTLE = "thread.unsettle";
/** `regent unarchive` (#566): an archived Thread is live again, on its harness session. */
export const THREAD_UNARCHIVE = "thread.unarchive";
export const THREAD_LIST = "thread.list";
/** `regent tui`'s stream: the fleet's snapshot, then its changes (#44). */
export const FLEET = "fleet";
export const THREAD_SHOW = "thread.show";
export const THREAD_RESOLVE = "thread.resolve";
/** `regent set`: change a Thread's model, effort, or permission mode. */
export const THREAD_SET = "thread.set";
/** `regent roles`: the roles a project can use, with where each field came from. */
export const ROLE_LIST = "role.list";

/** Where a command was run, so a Thread or project can be found from it. */
const Where = {
  /** The client's working directory. Inside a project's directory it picks that project. */
  cwd: Schema.optionalKey(Schema.String),
  /** A project name. Overrides `cwd`. */
  project: Schema.optionalKey(Schema.String),
};

export const ServedRequest = Schema.Struct({
  id: Schema.String,
  /** `human`, or the requesting Thread's name (`project:name` in another project). */
  requester: Schema.String,
  firstLine: Schema.String,
  /**
   * The task's start, past its first line, bounded (#853). Optional only because a busy older
   * Daemon, which a newer CLI keeps using (#210), leaves it out.
   */
  excerpt: Schema.optionalKey(Schema.String),
  /** What it asks, in one line (#854). Absent when nobody has said, or from an older Daemon. */
  summary: Schema.optionalKey(Schema.String),
  openedAt: Schema.String,
});
export type ServedRequest = typeof ServedRequest.Type;

const AttachSummary = Schema.Struct({
  /** `show`'s status, except `closing`, which `show` gives as `running` with `closingBy`. */
  status: Schema.Literals(["handoff", "opening", "running", "closing"]),
  /** The Rex block the TUI runs in, once known. */
  block: Schema.NullOr(Schema.String),
});

const threadViewFields = {
  id: Schema.String,
  name: Schema.String,
  project: Schema.String,
  harness: Schema.String,
  /** Null until the harness reports the default it runs, when nothing named a model (#245). */
  model: Schema.NullOr(Schema.String),
  /**
   * In its harness's own words (#808); null: the harness's own default. Optional only because a
   * busy older Daemon, which a newer CLI keeps using (#210), leaves it out.
   */
  effort: Schema.optionalKey(Schema.NullOr(Schema.String)),
  permissionMode: PermissionMode,
  cwd: Schema.String,
  /** The role it was created from, or null for a Thread from before roles. */
  role: Schema.NullOr(Schema.String),
  /**
   * Its role's layout: a command, or the name of a layout (#782), which attach runs; null for the
   * project's layout.
   */
  layout: Schema.NullOr(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
  /** Its parent's id, or null for a Thread with no parent. */
  parent: Schema.NullOr(Schema.String),
  /** The Thread that created it, or `human`; null for a Thread from before #48 recorded creators. */
  creator: Schema.NullOr(Schema.String),
  /** Its workspace: its cwd, and how it was made. */
  workspace: Schema.Struct({
    path: Schema.String,
    provider: Schema.String,
    branch: Schema.NullOr(Schema.String),
    /** Where an isolated workspace is in its life; `ready` for a shared one. */
    state: WorkspaceState,
    /** Why it failed or was kept. */
    reason: Schema.NullOr(Schema.String),
  }),
  /** Attached from the moment an attach starts handing it over until it detaches (#9). */
  mode: Schema.Literals(["headless", "attached"]),
  /**
   * The attach in progress or in place, or null while headless (#500). Optional only because a
   * busy older Daemon, which a newer CLI keeps using (#210), leaves it out.
   */
  attach: Schema.optionalKey(Schema.NullOr(AttachSummary)),
  turnState: TurnState,
  /**
   * A tool call waits for the user's approval (#12). A parent sees its child as blocked on it in
   * `regent_threads`, and is not woken for it (#51).
   */
  blockedOnApproval: Schema.Boolean,
  /** Messages the Thread has not received yet, held ones included. */
  inboxCount: Schema.Number,
  /** Messages the spent Wake budget holds in the inbox until the user speaks (ticket #7). */
  heldCount: Schema.Number,
  /** The Request it serves, from the turn that delivered it until it ends (#44). */
  servedRequest: Schema.NullOr(ServedRequest),
  /** Its open attention items. */
  attentionCount: Schema.Number,
  /**
   * The kinds of its open attention items, each once (#512). Optional only because a busy older
   * Daemon, which a newer CLI keeps using (#210), leaves it out.
   */
  attentionKinds: Schema.optionalKey(Schema.Array(AttentionKind)),
  /**
   * Its pending waits (#718), oldest first: commands Regent runs for it, whose end wakes it.
   * Optional only because a busy older Daemon, which a newer CLI keeps using (#210), leaves it out.
   */
  waits: Schema.optionalKey(Schema.Array(PendingWait)),
  /** Unsolicited Messages that may still wake the Thread before the user next speaks to it. */
  wakeBudgetLeft: Schema.Number,
  /** The configured Wake budget. */
  wakeBudget: Schema.Number,
  createdAt: Schema.String,
  archivedAt: Schema.NullOr(Schema.String),
  /**
   * When it was settled (#511): done for now, so the default views leave it out. Null while it is
   * in play. Optional only because an older Daemon, which a newer CLI keeps using (#210), leaves
   * it out.
   */
  settledAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /**
   * The pull requests on its isolated workspace's branch (#792), with their last-known state: only
   * on the Thread that owns the workspace, never on its shared descendants. Absent when there are
   * none, and from an older Daemon.
   */
  pullRequests: Schema.optionalKey(Schema.Array(PullRequestView)),
  /**
   * The harness it is changing to (#851), and whether its agent first writes a brief. Absent when it
   * is not changing harness, and from an older Daemon.
   */
  swap: Schema.optionalKey(
    Schema.Struct({
      harness: Schema.String,
      model: Schema.NullOr(Schema.String),
      effort: Schema.NullOr(Schema.String),
      brief: Schema.Boolean,
    }),
  ),
  /**
   * The harness it left, and goes back to if its new one cannot start (#851). Absent once the new
   * one has completed a turn.
   */
  returnsTo: Schema.optionalKey(
    Schema.Struct({ harness: Schema.String, model: Schema.NullOr(Schema.String) }),
  ),
};

/** What `list` prints for each Thread, and the head of what `show` prints. */
export const ThreadView = Schema.Struct(threadViewFields);
export type ThreadView = typeof ThreadView.Type;

const TurnView = Schema.Struct({
  id: Schema.String,
  /** Who started it: `regent` (a delivery), `human`, or `harness` (the harness by itself). */
  origin: Schema.Literals(["human", "regent", "continuation", "subagent", "harness"]),
  status: Schema.Literals(["open", "completed", "interrupted", "failed"]),
  startedAt: Schema.String,
  endedAt: Schema.NullOr(Schema.String),
  finalText: Schema.NullOr(Schema.String),
  /** Why it failed; null unless it did. */
  failure: Schema.NullOr(FailureView),
});
export type TurnView = typeof TurnView.Type;

const MessageView = Schema.Struct({
  id: Schema.String,
  /** `human`, `regent`, or the sending Thread as `project:name`. */
  sender: Schema.String,
  /** The sending Thread's id, or null for `human` and for Regent itself, as a wait's end. */
  senderThreadId: Schema.NullOr(Schema.String),
  /** The wait whose end this Message reports (#718), when Regent sent it for one. */
  waitId: Schema.optionalKey(Schema.String),
  body: Schema.String,
  deliveryMode: Schema.String,
  /** What the send reported at once (`woke`, `queued`, `held`, ...), or a later change. */
  outcome: Schema.String,
  /**
   * Where it is now: `pending`, `held`, or `delivering` (in the inbox), `delivered`, or
   * `failed`.
   */
  status: Schema.Literals(["pending", "held", "delivering", "delivered", "failed"]),
  createdAt: Schema.String,
  deliveredAt: Schema.NullOr(Schema.String),
  failure: Schema.NullOr(Schema.String),
  /** A delayed Message's time (#388), until it is released. */
  dueAt: Schema.optionalKey(Schema.String),
});
export type MessageView = typeof MessageView.Type;

export const ThreadDetail = Schema.Struct({
  ...threadViewFields,
  /** Approvals that wait for the user, oldest first. */
  approvals: Schema.Array(ApprovalView),
  /** Its inbox waits for its paused account (#421). Absent otherwise. */
  paused: Schema.optionalKey(AccountPause),
  session: Schema.Struct({
    /** The pi session file or Claude session id, once the first headless start learned it. */
    current: Schema.NullOr(Schema.String),
    superseded: Schema.Array(Schema.String),
    /**
     * The session could not be resumed but may still be live, so the Thread waits for the user to
     * message it (#14). Absent otherwise.
     */
    held: Schema.optionalKey(Schema.Literal(true)),
  }),
  lease: Schema.NullOr(
    Schema.Struct({
      holder: Schema.String,
      pid: Schema.Number,
      processStart: Schema.String,
      since: Schema.String,
    }),
  ),
  /** The attach in progress or in place (#9), or null while headless. */
  attach: Schema.NullOr(
    Schema.Struct({
      /** `handoff`: stopping the headless process. `opening`: the layout is opening the TUI. */
      status: Schema.Literals(["handoff", "opening", "running"]),
      /** The Rex block the TUI runs in, once known. */
      block: Schema.NullOr(Schema.String),
      /** Whether the TUI's adapter is connected, so Messages reach it. */
      adapter: Schema.Boolean,
      /**
       * The TUI is a second client of the headless process (Codex, ADR-0012), which keeps the
       * lease and delivers Messages: it has no adapter of its own.
       */
      shared: Schema.Boolean,
      /** Who asked for it: `human`, `agent`, or `hook:<name>`. */
      requestedBy: RequestedBy,
      /** The Rex block it was asked from, when the asker named one. */
      origin: Schema.NullOr(Schema.String),
      /** Who ran `regent detach` on it, while its TUI is being closed. */
      closingBy: Schema.optionalKey(RequestedBy),
    }),
  ),
  /** Newest first. */
  recentTurns: Schema.Array(TurnView),
  /** Newest first. */
  recentMessages: Schema.Array(MessageView),
  /**
   * The ids of every Message still `delivering`, however old, oldest first (#586):
   * `recentMessages` can leave out one that holds the Messages behind it. Absent from a daemon
   * older than #586.
   */
  deliveringIds: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Messages that wait in the inbox for their time (#388), soonest first. */
  delayed: Schema.Array(MessageView),
  /** Its hooks' recent runs, newest first. */
  recentHookRuns: Schema.Array(HookRunView),
});
export type ThreadDetail = typeof ThreadDetail.Type;

/** A Thread `thread.create` made: its view, and whether its mode was stepped down. */
export const CreatedThread = Schema.Struct({
  ...threadViewFields,
  /** The role's (or a default) mode, broader than the creator's, that the Thread did not get. */
  steppedDownFrom: Schema.optionalKey(PermissionMode),
});
export type CreatedThread = typeof CreatedThread.Type;

/** The workspace a created Thread works in. */
const ChildWorkspace = Schema.Struct({
  /** For an isolated workspace still `creating`, the planned or suggested path. */
  path: Schema.String,
  isolation: Schema.Literals(["shared", "isolated"]),
  provider: Schema.String,
  branch: Schema.NullOr(Schema.String),
  /** `creating` until the provider has made it: clients wait on `workspace.settled`. */
  state: WorkspaceState,
  /** For an isolated workspace: what it starts from, and that uncommitted edits stay out. */
  note: Schema.optionalKey(Schema.String),
});
export type ChildWorkspace = typeof ChildWorkspace.Type;

/** One Thread a create made: the Thread, its Request when it has a task, and its workspace. */
const CreatedChild = Schema.Struct({
  thread: CreatedThread,
  /** The Request its task opened; absent for a Thread created idle, with no task (#830). */
  requestId: Schema.optionalKey(Schema.String),
  workspace: ChildWorkspace,
  /** Who receives its Reply (#771): `human`, and Threads as `project:name`, possibly none. */
  replyTo: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * The creator opens its TUI next (#830): the call's `attach`, else its role's. Its Request, if
   * any, waits for that attach, so the Thread is born in its TUI.
   */
  attach: Schema.optionalKey(Schema.Literal(true)),
});
export type CreatedChild = typeof CreatedChild.Type;

/** What a single-target `thread.create` returns at once (#44, story 2). */
const SingleCreateResult = Schema.Struct({
  status: Schema.Literal("started"),
  ...CreatedChild.fields,
  next: Schema.String,
});

/** How a batch's endings wake its sender: on each, or once when all have ended. */
export const WakePolicy = Schema.Literals(["each", "all"]);
export type WakePolicy = typeof WakePolicy.Type;

/** What a create with several targets returns at once: its batch, one child per target. */
const BatchCreateResult = Schema.Struct({
  status: Schema.Literal("started"),
  batchId: Schema.String,
  wake: WakePolicy,
  /** In target order. */
  children: Schema.Array(CreatedChild),
  next: Schema.String,
});

export const CreateResult = Schema.Union([SingleCreateResult, BatchCreateResult]);
export type CreateResult = typeof CreateResult.Type;
export type SingleCreateResult = typeof SingleCreateResult.Type;
export type BatchCreateResult = typeof BatchCreateResult.Type;

const CreateOverrides = Schema.Struct({
  harness: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  effort: Schema.optionalKey(Schema.String),
  permissionMode: Schema.optionalKey(PermissionMode),
  layout: Schema.optionalKey(Schema.String),
});

/** The fields a target sets for its own child; the call's own fields are every target's defaults. */
const targetFields = {
  /** The first input, sent as a Request (#830). Absent: the Thread is created idle. */
  task: Schema.optionalKey(Schema.String),
  /** What the task beside it asks, in one line (#854). The call's is only for the call's task. */
  summary: Schema.optionalKey(Schema.String),
  role: Schema.optionalKey(Schema.String),
  isolation: Schema.optionalKey(Isolation),
  /** Role fields to override: an agent only those its role's `overridable` lists. */
  overrides: Schema.optionalKey(CreateOverrides),
  /**
   * Who receives the child's Reply (#771), possibly nobody: beats the role's `reply`, whatever its
   * `overridable` lists. Absent: the role's, else the parent, else the human.
   */
  reply: Schema.optionalKey(Schema.Array(ReplyTo)),
  /**
   * Whether the creator opens the Thread's TUI next (#830): true sets, false clears, the role's
   * `attach`. An agent may change it only where its role's `overridable` lists `attach`.
   */
  attach: Schema.optionalKey(Schema.Boolean),
};

const CreateTarget = Schema.Struct({
  ...targetFields,
  name: Schema.optionalKey(Schema.String),
  /** The child's isolated workspace branch, when not its name (#750). */
  branch: Schema.optionalKey(Schema.String),
  /**
   * This child's parent, beating the call's (#773): a Thread's id, which the client resolves from
   * the name the target gives, or null for none. Absent: the call's parent.
   */
  parent: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

/**
 * `regent create` and `regent_create` (#830): create a Thread from a role, or several as a batch,
 * and send each its task as a Request. Addressed to the parent's Thread, or to none for a Thread
 * with no parent.
 */
export const ThreadCreate = commandOperation(THREAD_CREATE, {
  payload: Schema.Struct({
    ...Where,
    ...targetFields,
    /** The Thread's name, for a single target. */
    name: Schema.optionalKey(Schema.String),
    /**
     * The isolated workspace's branch, for a single target, when it is not the Thread's name
     * (#750): one that exists is checked out, or adopted where a linked worktree has it (#756).
     */
    branch: Schema.optionalKey(Schema.String),
    /**
     * Several targets make one batch, one child each, each with a task. Absent: one target from
     * the fields above.
     */
    targets: Schema.optionalKey(Schema.Array(CreateTarget)),
    /** The batch's wake policy. A single target makes no batch, so it changes nothing there. */
    wake: Schema.optionalKey(WakePolicy),
    /**
     * The child has no parent Thread, whoever creates it (#771): the command is addressed to no
     * Thread. Without it, an agent's command is addressed to the parent, itself by default.
     */
    noParent: Schema.optionalKey(Schema.Literal(true)),
    /**
     * The call names no parent, so the agent the command is addressed to is only the default
     * (#852): a target whose role sets `parent = "none"` gets none.
     */
    parentDefaulted: Schema.optionalKey(Schema.Literal(true)),
    /**
     * The call says how each Thread's TUI opens (`--here`, `--layout`), so each must be attached
     * (#833): refused, before anything is made, for a Thread whose `attach` is false.
     */
    needsAttach: Schema.optionalKey(Schema.Literal(true)),
    /**
     * The creating agent. Absent: the user, whose creates are uncapped and unlimited, or a hook,
     * limited as its named parent and capped by its event (#187).
     */
    from: Schema.optionalKey(AgentCredentials),
  }),
  result: CreateResult,
});

type CreatePayload = (typeof ThreadCreate.payload)["Encoded"];

/** A target as the CLI and the agent tools take it, before the daemon checks its values. */
export interface CreateTargetInput {
  readonly task?: string | undefined;
  /** What the task asks, in one line (#854). */
  readonly summary?: string | undefined;
  /** Who receives the Reply (#771): any of parent, creator, and human, or none. Checked by the daemon. */
  readonly reply?: ReadonlyArray<string> | undefined;
  readonly role?: string | undefined;
  readonly name?: string | undefined;
  readonly branch?: string | undefined;
  readonly isolation?: string | undefined;
  /** Sets or clears the role's `attach` (#830). */
  readonly attach?: boolean | undefined;
  /**
   * A target's own parent (#773): a Thread as `regent_send` names one, or null for none. The
   * client resolves it to an id before the payload is built. Undefined: the call's parent.
   */
  readonly parent?: string | null | undefined;
  readonly overrides?: {
    readonly [K in keyof typeof CreateOverrides.Encoded]?: string | undefined;
  };
}

const TARGET_KEYS: ReadonlyArray<string> = [
  "task",
  "summary",
  "role",
  "name",
  "branch",
  "isolation",
  "attach",
  "overrides",
  "reply",
  "parent",
];
const OVERRIDE_KEYS = ["harness", "model", "effort", "permission_mode", "layout"] as const;

/**
 * A target in the agent tool's shape (`regent_create`'s arguments, `regent create --targets`), or
 * why it is not one. Values are checked by the daemon.
 */
const parseTarget = (
  raw: unknown,
  where: string,
  /** Refuse fields a target does not take: the call's own arguments carry others too. */
  options: { readonly strict: boolean },
): { readonly target: CreateTargetInput } | { readonly problem: string } => {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { problem: `${where} must be an object.` };
  }
  const fields = raw as Record<string, unknown>;
  if (options.strict) {
    const unknown = Object.keys(fields).filter((key) => !TARGET_KEYS.includes(key));
    if (unknown.length > 0) {
      return {
        problem: `${where} has no field ${unknown.join(", ")}. A target takes ${TARGET_KEYS.join(", ")}.`,
      };
    }
  }
  for (const key of ["task", "summary", "role", "name", "branch", "isolation"]) {
    if (fields[key] !== undefined && typeof fields[key] !== "string") {
      return { problem: `${where}.${key} must be a string.` };
    }
  }
  const attach = fields["attach"];
  if (attach !== undefined && typeof attach !== "boolean") {
    return { problem: `${where}.attach must be true or false.` };
  }
  const text = (value: unknown) => (typeof value === "string" ? value : undefined);
  const reply = fields["reply"];
  if (
    reply !== undefined &&
    (!Array.isArray(reply) || reply.some((entry) => typeof entry !== "string"))
  ) {
    return { problem: `${where}.reply must be a list of parent, creator, and human, or [].` };
  }
  // The call's own parent is the agent tool's or the CLI's to read: only a target's is read here.
  const parent = options.strict ? fields["parent"] : undefined;
  if (parent !== undefined && parent !== null && typeof parent !== "string") {
    return { problem: `${where}.parent must be a Thread, or null for none.` };
  }
  if (typeof parent === "string" && parent.trim() === "human") {
    return {
      problem: `${where}.parent names a Thread, and the human is none. To send the child's Reply to the human, give reply: ["human"]; for a child with no parent, give parent: null.`,
    };
  }
  const rawOverrides = fields["overrides"];
  if (
    rawOverrides !== undefined &&
    (rawOverrides === null || typeof rawOverrides !== "object" || Array.isArray(rawOverrides))
  ) {
    return { problem: `${where}.overrides must be an object.` };
  }
  const given = (rawOverrides ?? {}) as Record<string, unknown>;
  const unknown = Object.keys(given).filter(
    (key) => !(OVERRIDE_KEYS as ReadonlyArray<string>).includes(key),
  );
  if (unknown.length > 0) {
    return {
      problem: `${where} cannot override ${unknown.join(", ")}. Overridable fields: ${OVERRIDE_KEYS.join(", ")} (if the role allows them).`,
    };
  }
  return {
    target: {
      task: text(fields["task"]),
      summary: text(fields["summary"]),
      role: text(fields["role"]),
      name: text(fields["name"]),
      branch: text(fields["branch"]),
      isolation: text(fields["isolation"]),
      ...(typeof attach === "boolean" ? { attach } : {}),
      reply: reply as ReadonlyArray<string> | undefined,
      ...(parent === undefined || (typeof parent === "string" && parent.trim() === "")
        ? {}
        : { parent }),
      overrides: {
        harness: text(given["harness"]),
        model: text(given["model"]),
        effort: text(given["effort"]),
        permissionMode: text(given["permission_mode"]),
        layout: text(given["layout"]),
      },
    },
  };
};

/**
 * A create's arguments in the agent tool's shape: the call's own fields, which are every
 * target's defaults, and its `targets` list if it has one. The CLI's `--targets` file takes the
 * same shape.
 */
export const parseCreateArgs = (
  args: Readonly<Record<string, unknown>>,
  label: string,
):
  | {
      readonly defaults: CreateTargetInput;
      readonly targets: ReadonlyArray<CreateTargetInput> | undefined;
    }
  | { readonly problem: string } => {
  const own = parseTarget(args, label, { strict: false });
  if ("problem" in own) return own;
  const raw = args["targets"];
  if (raw === undefined) return { defaults: own.target, targets: undefined };
  if (!Array.isArray(raw) || raw.length === 0) {
    return { problem: `${label}'s targets must be a non-empty list.` };
  }
  const targets: Array<CreateTargetInput> = [];
  for (const [index, entry] of raw.entries()) {
    const parsed = parseTarget(entry, `targets[${index}]`, { strict: true });
    if ("problem" in parsed) return parsed;
    targets.push(parsed.target);
  }
  return { defaults: own.target, targets };
};

/** A target's fields with undefined ones left out, as the payload carries them. */
const targetPayload = (input: CreateTargetInput) => {
  const optional = <K extends string>(key: K, value: string | undefined) =>
    value === undefined ? {} : ({ [key]: value } as { [P in K]: string });
  const overrides = Object.fromEntries(
    Object.entries(input.overrides ?? {}).filter(([, value]) => value !== undefined),
  );
  return {
    ...optional("task", input.task),
    ...optional("summary", input.summary),
    ...optional("role", input.role),
    ...optional("name", input.name),
    ...optional("branch", input.branch),
    ...optional("isolation", input.isolation),
    ...(input.attach === undefined ? {} : { attach: input.attach }),
    ...(input.reply === undefined ? {} : { reply: input.reply }),
    ...(input.parent === undefined ? {} : { parent: input.parent }),
    ...(Object.keys(overrides).length === 0 ? {} : { overrides }),
  };
};

/**
 * A create's payload, as the CLI and the agent tools build it. Fields left undefined are left
 * out; the daemon checks the values, so a bad isolation or permission mode reads as its error.
 */
export const createPayload = (
  input: CreateTargetInput & {
    readonly where?: { readonly cwd?: string; readonly project?: string } | undefined;
    readonly targets?: ReadonlyArray<CreateTargetInput> | undefined;
    readonly wake?: string | undefined;
    readonly noParent?: boolean | undefined;
    readonly parentDefaulted?: boolean | undefined;
    readonly needsAttach?: boolean | undefined;
    readonly from?: AgentCredentials | undefined;
  },
): CreatePayload =>
  // The daemon decodes these, so a value outside a field's literals fails as `invalid_payload`.
  ({
    ...input.where,
    ...targetPayload(input),
    ...(input.targets === undefined ? {} : { targets: input.targets.map(targetPayload) }),
    ...(input.wake === undefined ? {} : { wake: input.wake }),
    ...(input.noParent === true ? { noParent: true } : {}),
    ...(input.parentDefaulted === true ? { parentDefaulted: true } : {}),
    ...(input.needsAttach === true ? { needsAttach: true } : {}),
    ...(input.from === undefined ? {} : { from: input.from }),
  }) as CreatePayload;

export const ThreadRename = commandOperation(THREAD_RENAME, {
  payload: Schema.Struct({
    name: Schema.String,
    /** An agent's credentials, when an agent asks. */
    from: Schema.optionalKey(AgentCredentials),
  }),
  result: Schema.Struct({
    ...threadViewFields,
    previousName: Schema.String,
    /**
     * What became of its isolated workspace's branch (#780): renamed with it, or kept, and why.
     * Absent when it has no branch of its own, or the name did not change.
     */
    branch: Schema.optionalKey(
      Schema.Union([
        Schema.Struct({ renamed: Schema.Literal(true), from: Schema.String, to: Schema.String }),
        Schema.Struct({
          renamed: Schema.Literal(false),
          name: Schema.String,
          reason: Schema.String,
        }),
      ]),
    ),
  }),
});

const MovedParent = Schema.NullOr(Schema.Struct({ id: Schema.String, thread: Schema.String }));
/** A Thread's old and new parent (#850), each by id and address, or null for none. */
export const ThreadMove = Schema.Struct({ from: MovedParent, to: MovedParent });
export type ThreadMove = typeof ThreadMove.Type;

export const SetResult = Schema.Struct({
  /** As it is now: a Thread that changes harness is still on its old one. */
  thread: ThreadView,
  /** What changed, from what. */
  changed: Schema.Array(
    Schema.Struct({
      setting: Schema.Literals(["model", "effort", "permissionMode"]),
      from: Schema.NullOr(Schema.String),
      /** Null: an effort cleared back to the harness's default (#808). */
      to: Schema.NullOr(Schema.String),
    }),
  ),
  /** Present when its parent changed (#850). */
  moved: Schema.optionalKey(ThreadMove),
  /** Set for a pi Thread's permission mode, which pi records but does not enforce. */
  note: Schema.optionalKey(Schema.String),
});
export type SetResult = typeof SetResult.Type;

/**
 * A Thread's harness, model, effort, permission mode, and parent (#850), set by the user or any
 * agent (ADR-0020). The harness changes (#851) only while it is idle, and the
 * result's `thread.swap` says where to while a brief is written.
 */
export const ThreadSet = commandOperation(THREAD_SET, {
  payload: Schema.Struct({
    harness: Schema.optionalKey(Schema.String),
    /** With a new harness: the outgoing agent first writes the incoming one a brief. */
    brief: Schema.optionalKey(Schema.Boolean),
    model: Schema.optionalKey(Schema.String),
    /** In the harness's own words (#808); null clears it back to the harness's default. */
    effort: Schema.optionalKey(Schema.NullOr(Schema.String)),
    permissionMode: Schema.optionalKey(PermissionMode),
    /** The new parent's Thread id, or null for none; absent leaves it (ADR-0024). */
    parent: Schema.optionalKey(Schema.NullOr(Schema.String)),
    /** An agent's credentials, when an agent asks: the change records its Thread (#765). */
    from: Schema.optionalKey(AgentCredentials),
  }),
  result: SetResult,
  hookForbidden: true,
});

const FailedMessage = Schema.Struct({
  messageId: Schema.String,
  sender: Schema.String,
  body: Schema.String,
});

/**
 * How long after a turn the human typed in an attached Thread's TUI an `archive --if-idle`
 * without `--force` leaves it live (#566): long enough to read an answer and write back.
 */
export const RECENT_HUMAN_PROMPT_MS = 30 * 60_000;

/**
 * Work that keeps `archive --if-idle` from archiving a Thread (#174), or `settle` from settling
 * one (#511), which never counts `attached`.
 */
const ArchiveBusy = Schema.Struct({
  id: Schema.String,
  /** `project:name`. */
  thread: Schema.String,
  kind: Schema.Literals([
    "working",
    "blocked-on-approval",
    "inbox",
    "incoming-requests",
    "outgoing-requests",
    "attached",
    /** `--if-idle` without `--force` (#566): the human may still be talking to it. */
    "in-use",
  ]),
  /** One sentence naming the Thread and the work. */
  reason: Schema.String,
});
export type ArchiveBusy = typeof ArchiveBusy.Type;

/** A Thread an archive is closing the TUI of (#513). */
const ArchiveDetaching = Schema.Struct({
  id: Schema.String,
  /** `project:name`. */
  thread: Schema.String,
});
export type ArchiveDetaching = typeof ArchiveDetaching.Type;

/** A finished archive's answer. */
const ArchiveDone = Schema.Struct({
  /**
   * `archived`; or, only with `ifIdle` or `retry`, `already-archived` when there was nothing to
   * do; or, only with `ifIdle`, `busy` when work kept every Thread live.
   */
  outcome: Schema.Literals(["archived", "busy", "already-archived"]),
  /** Every Thread archived. */
  archived: Schema.Array(ThreadView),
  /** Messages that were waiting in the inbox and will not be delivered. */
  failedMessages: Schema.Array(FailedMessage),
  /** Why nothing was archived, for each Thread the archive would reach, children first. */
  busy: Schema.Array(ArchiveBusy),
});
export type ArchiveDone = typeof ArchiveDone.Type;

export const ArchiveResult = Schema.Union([
  ArchiveDone,
  /**
   * Only with `detach`: nothing was archived, and the TUIs of these attached Threads are closing,
   * children first. Archive again once each has detached.
   */
  Schema.Struct({
    outcome: Schema.Literal("detaching"),
    archived: Schema.Array(ThreadView),
    failedMessages: Schema.Array(FailedMessage),
    busy: Schema.Array(ArchiveBusy),
    detaching: Schema.NonEmptyArray(ArchiveDetaching),
  }),
]);
export type ArchiveResult = typeof ArchiveResult.Type;

export const ThreadArchive = commandOperation(THREAD_ARCHIVE, {
  payload: Schema.Struct({
    /** `regent archive --if-idle` (#174). */
    ifIdle: Schema.optionalKey(Schema.Boolean),
    /**
     * `regent archive --force` (#513): a hook's or an agent's archive closes the TUIs of attached
     * Threads, even one the human opened or typed in. The human's archive closes them without it.
     * With `ifIdle`, anyone's archive needs it to close a TUI the human typed in recently (#566).
     */
    force: Schema.optionalKey(Schema.Boolean),
    /**
     * The caller waits for closing TUIs (#513): an attached Thread the speaker may close is
     * `detaching`, not refused. Without it, as an older client asks, any attached Thread refuses.
     */
    detach: Schema.optionalKey(Schema.Boolean),
    /**
     * The archive again after its TUIs closed: a Thread already archived is `already-archived`,
     * not refused, since a `post-detach` hook may have archived it meanwhile.
     */
    retry: Schema.optionalKey(Schema.Boolean),
    /** An agent's credentials, when an agent asks. */
    from: Schema.optionalKey(AgentCredentials),
  }),
  result: ArchiveResult,
});

export const SettleResult = Schema.Struct({
  /**
   * `settled`; `already-settled` when there was nothing to do; or, only with `ifIdle`, `busy` when
   * work kept it in play.
   */
  outcome: Schema.Literals(["settled", "busy", "already-settled"]),
  /** The Thread as it is now. */
  thread: ThreadView,
  /** Why it was not settled. */
  busy: Schema.Array(ArchiveBusy),
});
export type SettleResult = typeof SettleResult.Type;

/**
 * `regent settle` (#511). Refused while the Thread has work outstanding: with `ifIdle`, it changes
 * nothing and says why. Settling a settled Thread changes nothing, so a hook may run it twice.
 */
export const ThreadSettle = commandOperation(THREAD_SETTLE, {
  payload: Schema.Struct({
    ifIdle: Schema.optionalKey(Schema.Boolean),
    /** An agent's credentials, when an agent asks. */
    from: Schema.optionalKey(AgentCredentials),
  }),
  result: SettleResult,
});

export const UnsettleResult = Schema.Struct({
  /** `unsettled`, or `not-settled` when there was nothing to do. */
  outcome: Schema.Literals(["unsettled", "not-settled"]),
  thread: ThreadView,
});
export type UnsettleResult = typeof UnsettleResult.Type;

export const ThreadUnsettle = commandOperation(THREAD_UNSETTLE, {
  payload: Schema.Struct({
    /** An agent's credentials, when an agent asks. */
    from: Schema.optionalKey(AgentCredentials),
  }),
  result: UnsettleResult,
});

export const UnarchiveResult = Schema.Struct({
  /** `unarchived`, or `not-archived` when there was nothing to do. */
  outcome: Schema.Literals(["unarchived", "not-archived"]),
  /** The Thread as it is now: its workspace `creating` while a restore makes it again. */
  thread: ThreadView,
  /** Present when it came back under another parent, or none (#850). */
  moved: Schema.optionalKey(ThreadMove),
});
export type UnarchiveResult = typeof UnarchiveResult.Type;

/**
 * `regent unarchive` (#566). The Thread is live again with its name, parent, and harness session,
 * and the next Message resumes that session. An isolated workspace the archive removed is made
 * again on its branch at its old path first. Refused while its parent is archived, its name is
 * taken, or its directory is gone and regent did not make it. `parent` moves it (ADR-0024).
 */
export const ThreadUnarchive = commandOperation(THREAD_UNARCHIVE, {
  payload: Schema.Struct({
    /** The new parent's Thread id, or null for none; absent keeps the old one. */
    parent: Schema.optionalKey(Schema.NullOr(Schema.String)),
    /** An agent's credentials, when an agent asks. */
    from: Schema.optionalKey(AgentCredentials),
  }),
  result: UnarchiveResult,
});

const ListResult = Schema.Struct({
  /** The project listed, or null for every project. */
  project: Schema.NullOr(Schema.String),
  threads: Schema.Array(ThreadView),
  /** Config problems that disabled a project, as "file: key: problem". */
  problems: Schema.Array(Schema.String),
});
export type ListResult = typeof ListResult.Type;

export const ThreadList = queryOperation(THREAD_LIST, {
  input: Schema.Struct({
    ...Where,
    /** Every project, even when `cwd` is inside one. */
    all: Schema.optionalKey(Schema.Boolean),
    /** Include archived Threads. */
    archived: Schema.optionalKey(Schema.Boolean),
    /**
     * Ignored: the fleet holds settled Threads (#689). Kept so that an older client's call decodes;
     * it goes at the next protocol bump.
     */
    settled: Schema.optionalKey(Schema.Boolean),
  }),
  result: ListResult,
});

const RefInput = Schema.Struct({ ...Where, ref: Schema.String });

export const ThreadResolve = queryOperation(THREAD_RESOLVE, {
  input: RefInput,
  result: ThreadView,
});

const AMBIGUOUS_NAME = "names a Thread in more than one project";

/**
 * `ThreadResolve`'s rejection of a bare name that is live in several projects. The verbs module
 * tells this rejection from the others by its text, as the error frame has no code for it.
 */
export const ambiguousNameReason = (ref: string, qualified: ReadonlyArray<string>): string =>
  `"${ref}" ${AMBIGUOUS_NAME}: ${qualified.join(", ")}. Use project:name.`;

export const isAmbiguousNameReason = (ref: string, reason: string): boolean =>
  reason.startsWith(`"${ref}" ${AMBIGUOUS_NAME}: `);

export const ThreadShow = queryOperation(THREAD_SHOW, { input: RefInput, result: ThreadDetail });

const RoleListing = Schema.Struct({
  name: Schema.String,
  /** Whether it is the project's `default_role` (or `general` when the project names none). */
  default: Schema.Boolean,
  /** Only the fields its layers set, each with its source. */
  fields: Schema.Record(
    Schema.String,
    Schema.Struct({
      value: Schema.Unknown,
      source: Schema.Literals(["built-in", "global", "project"]),
      /** The file that set it; absent for `built-in`. */
      file: Schema.optionalKey(Schema.String),
    }),
  ),
  /** The events the role's own `[hooks]` run on; absent when it hooks none. `regent hooks` lists the commands. */
  hookEvents: Schema.optionalKey(Schema.Array(HookEvent)),
});

export const RoleListResult = Schema.Struct({
  defaultRole: Schema.String,
  roles: Schema.Array(RoleListing),
  /** Roles a bad layer disabled. */
  problems: Schema.Array(
    Schema.Struct({
      role: Schema.String,
      file: Schema.String,
      key: Schema.optionalKey(Schema.String),
      problem: Schema.String,
    }),
  ),
  /** The project whose roles these are, or null for global roles only. */
  project: Schema.NullOr(Schema.String),
  /**
   * Set when the project's file is invalid: the project is disabled, so only global roles are
   * listed, as "file: key: problem".
   */
  projectProblem: Schema.optionalKey(Schema.String),
});
export type RoleListResult = typeof RoleListResult.Type;

export const RoleList = queryOperation(ROLE_LIST, {
  input: Schema.Struct(Where),
  result: RoleListResult,
});

/**
 * One `fleet` event: the whole fleet, then what changed since the last event (Threads added or
 * changed, in fleet order, and the ids of those that left it; `attention` is the whole open
 * list, present only when it changed), or a marker that the reader fell behind, followed by a
 * fresh snapshot.
 */
const FleetEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    threads: Schema.Array(ThreadView),
    attention: Schema.Array(AttentionItemView),
  }),
  Schema.Struct({
    type: Schema.Literal("update"),
    threads: Schema.Array(ThreadView),
    removed: Schema.Array(Schema.String),
    attention: Schema.optionalKey(Schema.Array(AttentionItemView)),
  }),
  Dropped,
]);
export type FleetEvent = typeof FleetEvent.Type;

export const Fleet = streamOperation(FLEET, {
  input: Schema.Struct({
    /** Include archived Threads. */
    archived: Schema.optionalKey(Schema.Boolean),
    /**
     * Ignored: the fleet holds settled Threads (#689). Kept so that an older client's call decodes;
     * it goes at the next protocol bump.
     */
    settled: Schema.optionalKey(Schema.Boolean),
  }),
  event: FleetEvent,
});
