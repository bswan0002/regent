/**
 * The Threads module's operations that clients call (`engine/Operation.ts`), and the Thread
 * views they return. The Delegate payload is built here once (`delegatePayload`), so the CLI and
 * the agent tools cannot drift.
 */
import * as Schema from "effect/Schema";
import { AgentCredentials } from "../adapters/agentIdentity.ts";
import { ApprovalView } from "../approvals/approvals.ts";
import { RequestedBy } from "../attach/operations.ts";
import { AttentionItemView } from "../attention/attention.ts";
import { Dropped } from "../engine/boundedFeed.ts";
import { HookRunView } from "../hooks/hookHistory.ts";
import { commandOperation, queryOperation, streamOperation } from "../engine/Operation.ts";
import { AccountPause, TurnState } from "../headless/operations.ts";
import { FailureView } from "../headless/turnFailure.ts";
import { Isolation } from "../roles/Roles.ts";
import { WorkspaceState } from "../workspaces/workspaces.ts";
import { PermissionMode } from "./vocabulary.ts";

export const THREAD_CREATE = "thread.create";
export const THREAD_RENAME = "thread.rename";
export const THREAD_ARCHIVE = "thread.archive";
export const THREAD_LIST = "thread.list";
/** `regent tui`'s stream: the fleet's snapshot, then its changes (#44). */
export const FLEET = "fleet";
export const THREAD_SHOW = "thread.show";
export const THREAD_RESOLVE = "thread.resolve";
/** `regent set`: change a Thread's model or Permission mode. */
export const THREAD_SET = "thread.set";
/** `regent roles`: the Roles a Project can use, with where each field came from. */
export const ROLE_LIST = "role.list";
/**
 * `regent_delegate` and `regent delegate` (#48): create a Child from a Role and send it a
 * Request, in one command. Addressed to the Parent's Thread, or to none for the user's own Delegate.
 */
export const THREAD_DELEGATE = "thread.delegate";

/** Where a command was run, so a Thread or Project can be found from it. */
const Where = {
  /** The client's working directory. Inside a Project's directory it picks that Project. */
  cwd: Schema.optionalKey(Schema.String),
  /** A Project name. Overrides `cwd`. */
  project: Schema.optionalKey(Schema.String),
};

export const ServedRequest = Schema.Struct({
  id: Schema.String,
  /** `human`, or the requesting Thread's name (`project/name` in another Project). */
  requester: Schema.String,
  firstLine: Schema.String,
  openedAt: Schema.String,
});
export type ServedRequest = typeof ServedRequest.Type;

const threadViewFields = {
  id: Schema.String,
  name: Schema.String,
  project: Schema.String,
  harness: Schema.String,
  /** Null until the Harness reports the default it runs, when nothing named a model (#245). */
  model: Schema.NullOr(Schema.String),
  permissionMode: PermissionMode,
  cwd: Schema.String,
  /** The Role it was created from, or null for a Thread from before Roles. */
  role: Schema.NullOr(Schema.String),
  /** Its Role's Layout command, which Attach runs, or null for the Project's Layout. */
  layout: Schema.NullOr(Schema.Array(Schema.String)),
  /** Its Parent's id, or null for a Thread with no Parent. */
  parent: Schema.NullOr(Schema.String),
  /** The Thread that created it, or `human`; null for a Thread from before Delegate. */
  creator: Schema.NullOr(Schema.String),
  /** Its Workspace: its cwd, and how it was made. */
  workspace: Schema.Struct({
    path: Schema.String,
    provider: Schema.String,
    branch: Schema.NullOr(Schema.String),
    /** Where an isolated Workspace is in its life; `ready` for a shared one. */
    state: WorkspaceState,
    /** Why it failed or was kept. */
    reason: Schema.NullOr(Schema.String),
  }),
  /** Attached from the moment an Attach starts handing it over until it Detaches (#9). */
  mode: Schema.Literals(["headless", "attached"]),
  turnState: TurnState,
  /**
   * A tool call waits for the user's Approval (#12). A Parent sees its Child as blocked on it in
   * `regent_threads`, and is not Woken for it (#51).
   */
  blockedOnApproval: Schema.Boolean,
  /** Messages the Thread has not received yet, held ones included. */
  inboxCount: Schema.Number,
  /** Messages the spent Wake budget holds in the Inbox until the user speaks (ticket #7). */
  heldCount: Schema.Number,
  /** The Request it serves, from the turn that delivered it until it ends (#44). */
  servedRequest: Schema.NullOr(ServedRequest),
  /** Its open Attention items. */
  attentionCount: Schema.Number,
  /** Unsolicited Messages that may still Wake the Thread before the user next speaks to it. */
  wakeBudgetLeft: Schema.Number,
  /** The configured Wake budget. */
  wakeBudget: Schema.Number,
  createdAt: Schema.String,
  archivedAt: Schema.NullOr(Schema.String),
};

/** What `list` prints for each Thread, and the head of what `show` prints. */
export const ThreadView = Schema.Struct(threadViewFields);
export type ThreadView = typeof ThreadView.Type;

const TurnView = Schema.Struct({
  id: Schema.String,
  /** Who started it: `regent` (a delivery), `human`, or `harness` (the Harness by itself). */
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
  /** `human`, or the sending Thread as `project/name`. */
  sender: Schema.String,
  /** The sending Thread's id, or null for `human`. */
  senderThreadId: Schema.NullOr(Schema.String),
  body: Schema.String,
  deliveryMode: Schema.String,
  /** What the send reported at once (`woke`, `queued`, `held`, ...), or a later change. */
  outcome: Schema.String,
  /**
   * Where it is now: `pending`, `held`, or `delivering` (in the Inbox), `delivered`, or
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
  /** Its Inbox waits for its paused Account (#421). Absent otherwise. */
  paused: Schema.optionalKey(AccountPause),
  session: Schema.Struct({
    /** The pi session file or Claude session id, once the first Headless start learned it. */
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
  /** The Attach in progress or in place (#9), or null while Headless. */
  attach: Schema.NullOr(
    Schema.Struct({
      /** `handoff`: stopping the Headless process. `opening`: the Layout is opening the TUI. */
      status: Schema.Literals(["handoff", "opening", "running"]),
      /** The Rex block the TUI runs in, once known. */
      block: Schema.NullOr(Schema.String),
      /** Whether the TUI's Adapter is connected, so Messages reach it. */
      adapter: Schema.Boolean,
      /**
       * The TUI is a second client of the Headless process (Codex, ADR-0012), which keeps the
       * Lease and delivers Messages: it has no Adapter of its own.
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
  /** Messages that wait in the Inbox for their time (#388), soonest first. */
  delayed: Schema.Array(MessageView),
  /** Its Hooks' recent runs, newest first. */
  recentHookRuns: Schema.Array(HookRunView),
});
export type ThreadDetail = typeof ThreadDetail.Type;

/** What `thread.create` returns: the new Thread, and whether its mode was stepped down. */
export const CreateResult = Schema.Struct({
  ...threadViewFields,
  /** The Role's (or a default) mode, broader than the Creator's, that the Thread did not get. */
  steppedDownFrom: Schema.optionalKey(PermissionMode),
});
export type CreateResult = typeof CreateResult.Type;

export const ThreadCreate = commandOperation(THREAD_CREATE, {
  payload: Schema.Struct({
    ...Where,
    name: Schema.optionalKey(Schema.String),
    harness: Schema.optionalKey(Schema.String),
    model: Schema.optionalKey(Schema.String),
    permissionMode: Schema.optionalKey(PermissionMode),
    /** The Role to start from. Defaults to `general`. */
    role: Schema.optionalKey(Schema.String),
    /**
     * The agent creating the Thread, from its shell. Its settings cap the new Thread's and its
     * Role's `overridable` list limits the fields above. Absent: the user, uncapped.
     */
    from: Schema.optionalKey(AgentCredentials),
  }),
  result: CreateResult,
});

/** The Workspace a Delegate's Child works in. */
const DelegateWorkspace = Schema.Struct({
  /** For an isolated Workspace still `creating`, the planned or suggested path. */
  path: Schema.String,
  isolation: Schema.Literals(["shared", "isolated"]),
  provider: Schema.String,
  branch: Schema.NullOr(Schema.String),
  /** `creating` until the provider has made it: clients wait on `workspace.settled`. */
  state: WorkspaceState,
  /** For an isolated Workspace: what it starts from, and that uncommitted edits stay out. */
  note: Schema.optionalKey(Schema.String),
});
export type DelegateWorkspace = typeof DelegateWorkspace.Type;

/** One Child a Delegate started: the Child, its Request, and its Workspace. */
const DelegatedChild = Schema.Struct({
  thread: CreateResult,
  requestId: Schema.String,
  workspace: DelegateWorkspace,
});
export type DelegatedChild = typeof DelegatedChild.Type;

/** What a single-target `thread.delegate` returns at once (#44, story 2). */
const SingleDelegateResult = Schema.Struct({
  status: Schema.Literal("started"),
  ...DelegatedChild.fields,
  next: Schema.String,
});

/** How a Batch's endings Wake its sender: on each, or once when all have ended. */
export const WakePolicy = Schema.Literals(["each", "all"]);
export type WakePolicy = typeof WakePolicy.Type;

/** What a Delegate with several targets returns at once: its Batch, one Child per target. */
const BatchDelegateResult = Schema.Struct({
  status: Schema.Literal("started"),
  batchId: Schema.String,
  wake: WakePolicy,
  /** In target order. */
  children: Schema.Array(DelegatedChild),
  next: Schema.String,
});

export const DelegateResult = Schema.Union([SingleDelegateResult, BatchDelegateResult]);
export type DelegateResult = typeof DelegateResult.Type;
export type SingleDelegateResult = typeof SingleDelegateResult.Type;
export type BatchDelegateResult = typeof BatchDelegateResult.Type;

const DelegateOverrides = Schema.Struct({
  harness: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  permissionMode: Schema.optionalKey(PermissionMode),
  layout: Schema.optionalKey(Schema.String),
});

/** The fields a target sets for its own Child; the call's own fields are every target's defaults. */
const targetFields = {
  task: Schema.optionalKey(Schema.String),
  role: Schema.optionalKey(Schema.String),
  isolation: Schema.optionalKey(Isolation),
  /** Role fields to override: an agent only those its Role's `overridable` lists. */
  overrides: Schema.optionalKey(DelegateOverrides),
};

const DelegateTarget = Schema.Struct({
  ...targetFields,
  name: Schema.optionalKey(Schema.String),
});

export const ThreadDelegate = commandOperation(THREAD_DELEGATE, {
  payload: Schema.Struct({
    ...Where,
    ...targetFields,
    /** The Child's name, for a single target. */
    name: Schema.optionalKey(Schema.String),
    /**
     * Several targets make one Batch, one Child each. Absent: one target from the fields above,
     * as before Batches.
     */
    targets: Schema.optionalKey(Schema.Array(DelegateTarget)),
    /** The Batch's Wake policy. A single target makes no Batch, so it changes nothing there. */
    wake: Schema.optionalKey(WakePolicy),
    /**
     * The delegating agent. Absent: the user, whose Delegates are uncapped and unlimited, or a Hook,
     * limited as its named Parent and capped by its event (#187).
     */
    from: Schema.optionalKey(AgentCredentials),
  }),
  result: DelegateResult,
});

type DelegatePayload = (typeof ThreadDelegate.payload)["Encoded"];

/** A target as the CLI and the agent tools take it, before the Daemon checks its values. */
export interface DelegateTargetInput {
  readonly task?: string | undefined;
  readonly role?: string | undefined;
  readonly name?: string | undefined;
  readonly isolation?: string | undefined;
  readonly overrides?: {
    readonly [K in keyof typeof DelegateOverrides.Encoded]?: string | undefined;
  };
}

const TARGET_KEYS: ReadonlyArray<string> = ["task", "role", "name", "isolation", "overrides"];
const OVERRIDE_KEYS = ["harness", "model", "permission_mode", "layout"] as const;

/**
 * A target in the agent tool's shape (`regent_delegate`'s arguments, `regent delegate
 * --targets`), or why it is not one. Values are checked by the Daemon.
 */
const parseTarget = (
  raw: unknown,
  where: string,
  /** Refuse fields a target does not take: the call's own arguments carry others too. */
  options: { readonly strict: boolean },
): { readonly target: DelegateTargetInput } | { readonly problem: string } => {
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
  for (const key of ["task", "role", "name", "isolation"]) {
    if (fields[key] !== undefined && typeof fields[key] !== "string") {
      return { problem: `${where}.${key} must be a string.` };
    }
  }
  const text = (value: unknown) => (typeof value === "string" ? value : undefined);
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
      problem: `${where} cannot override ${unknown.join(", ")}. Overridable fields: ${OVERRIDE_KEYS.join(", ")} (if the Role allows them).`,
    };
  }
  return {
    target: {
      task: text(fields["task"]),
      role: text(fields["role"]),
      name: text(fields["name"]),
      isolation: text(fields["isolation"]),
      overrides: {
        harness: text(given["harness"]),
        model: text(given["model"]),
        permissionMode: text(given["permission_mode"]),
        layout: text(given["layout"]),
      },
    },
  };
};

/**
 * A Delegate's arguments in the agent tool's shape: the call's own fields, which are every
 * target's defaults, and its `targets` list if it has one. The CLI's `--targets` file takes the
 * same shape.
 */
export const parseDelegateArgs = (
  args: Readonly<Record<string, unknown>>,
  label: string,
):
  | {
      readonly defaults: DelegateTargetInput;
      readonly targets: ReadonlyArray<DelegateTargetInput> | undefined;
    }
  | { readonly problem: string } => {
  const own = parseTarget(args, label, { strict: false });
  if ("problem" in own) return own;
  const raw = args["targets"];
  if (raw === undefined) return { defaults: own.target, targets: undefined };
  if (!Array.isArray(raw) || raw.length === 0) {
    return { problem: `${label}'s targets must be a non-empty list.` };
  }
  const targets: Array<DelegateTargetInput> = [];
  for (const [index, entry] of raw.entries()) {
    const parsed = parseTarget(entry, `targets[${index}]`, { strict: true });
    if ("problem" in parsed) return parsed;
    targets.push(parsed.target);
  }
  return { defaults: own.target, targets };
};

/** A target's fields with undefined ones left out, as the payload carries them. */
const targetPayload = (input: DelegateTargetInput) => {
  const optional = <K extends string>(key: K, value: string | undefined) =>
    value === undefined ? {} : ({ [key]: value } as { [P in K]: string });
  const overrides = Object.fromEntries(
    Object.entries(input.overrides ?? {}).filter(([, value]) => value !== undefined),
  );
  return {
    ...optional("task", input.task),
    ...optional("role", input.role),
    ...optional("name", input.name),
    ...optional("isolation", input.isolation),
    ...(Object.keys(overrides).length === 0 ? {} : { overrides }),
  };
};

/**
 * A Delegate's payload, as the CLI and the agent tools build it. Fields left undefined are left
 * out; the Daemon checks the values, so a bad isolation or Permission mode reads as its error.
 */
export const delegatePayload = (
  input: DelegateTargetInput & {
    readonly where?: { readonly cwd?: string; readonly project?: string } | undefined;
    readonly targets?: ReadonlyArray<DelegateTargetInput> | undefined;
    readonly wake?: string | undefined;
    readonly from?: AgentCredentials | undefined;
  },
): DelegatePayload =>
  // The Daemon decodes these, so a value outside a field's literals fails as `invalid_payload`.
  ({
    ...input.where,
    ...targetPayload(input),
    ...(input.targets === undefined ? {} : { targets: input.targets.map(targetPayload) }),
    ...(input.wake === undefined ? {} : { wake: input.wake }),
    ...(input.from === undefined ? {} : { from: input.from }),
  }) as DelegatePayload;

export const ThreadRename = commandOperation(THREAD_RENAME, {
  payload: Schema.Struct({
    name: Schema.String,
    /** An agent's credentials, when an agent asks: it may rename only its descendants. */
    from: Schema.optionalKey(AgentCredentials),
  }),
  result: Schema.Struct({ ...threadViewFields, previousName: Schema.String }),
});

export const SetResult = Schema.Struct({
  thread: ThreadView,
  /** What changed, from what. */
  changed: Schema.Array(
    Schema.Struct({
      setting: Schema.Literals(["model", "permissionMode"]),
      from: Schema.NullOr(Schema.String),
      to: Schema.String,
    }),
  ),
  /** Set for a pi Thread's Permission mode, which pi records but does not enforce. */
  note: Schema.optionalKey(Schema.String),
});
export type SetResult = typeof SetResult.Type;

/** Only the user may set them, so an agent cannot widen its own mode. */
export const ThreadSet = commandOperation(THREAD_SET, {
  payload: Schema.Struct({
    model: Schema.optionalKey(Schema.String),
    permissionMode: Schema.optionalKey(PermissionMode),
  }),
  result: SetResult,
  humanOnly: true,
});

const FailedMessage = Schema.Struct({
  messageId: Schema.String,
  sender: Schema.String,
  body: Schema.String,
});

/** Work that keeps `archive --if-idle` from archiving a Thread (#174). */
const ArchiveBusy = Schema.Struct({
  id: Schema.String,
  /** `project/name`. */
  thread: Schema.String,
  kind: Schema.Literals([
    "working",
    "blocked-on-approval",
    "inbox",
    "incoming-requests",
    "outgoing-requests",
    "attached",
  ]),
  /** One sentence naming the Thread and the work. */
  reason: Schema.String,
});
export type ArchiveBusy = typeof ArchiveBusy.Type;

export const ArchiveResult = Schema.Struct({
  /**
   * `archived`; or, only with `ifIdle`, `busy` when work kept every Thread live, and
   * `already-archived` when there was nothing to do.
   */
  outcome: Schema.Literals(["archived", "busy", "already-archived"]),
  /** Every Thread archived. */
  archived: Schema.Array(ThreadView),
  /** Messages that were waiting in the Inbox and will not be delivered. */
  failedMessages: Schema.Array(FailedMessage),
  /** Why nothing was archived, for each Thread the archive would reach, Children first. */
  busy: Schema.Array(ArchiveBusy),
});
export type ArchiveResult = typeof ArchiveResult.Type;

export const ThreadArchive = commandOperation(THREAD_ARCHIVE, {
  payload: Schema.Struct({
    /** `regent archive --if-idle` (#174). */
    ifIdle: Schema.optionalKey(Schema.Boolean),
    /** An agent's credentials, when an agent asks: it may archive only its descendants. */
    from: Schema.optionalKey(AgentCredentials),
  }),
  result: ArchiveResult,
});

const ListResult = Schema.Struct({
  /** The Project listed, or null for every Project. */
  project: Schema.NullOr(Schema.String),
  threads: Schema.Array(ThreadView),
  /** Config problems that disabled a Project, as "file: key: problem". */
  problems: Schema.Array(Schema.String),
});
export type ListResult = typeof ListResult.Type;

export const ThreadList = queryOperation(THREAD_LIST, {
  input: Schema.Struct({
    ...Where,
    /** Every Project, even when `cwd` is inside one. */
    all: Schema.optionalKey(Schema.Boolean),
    /** Include archived Threads. */
    archived: Schema.optionalKey(Schema.Boolean),
  }),
  result: ListResult,
});

const RefInput = Schema.Struct({ ...Where, ref: Schema.String });

export const ThreadResolve = queryOperation(THREAD_RESOLVE, {
  input: RefInput,
  result: ThreadView,
});

const AMBIGUOUS_NAME = "names a Thread in more than one Project";

/**
 * `ThreadResolve`'s rejection of a bare name that is live in several Projects. The verbs module
 * tells this rejection from the others by its text, as the error frame has no code for it.
 */
export const ambiguousNameReason = (ref: string, qualified: ReadonlyArray<string>): string =>
  `"${ref}" ${AMBIGUOUS_NAME}: ${qualified.join(", ")}. Use project/name.`;

export const isAmbiguousNameReason = (ref: string, reason: string): boolean =>
  reason.startsWith(`"${ref}" ${AMBIGUOUS_NAME}: `);

export const ThreadShow = queryOperation(THREAD_SHOW, { input: RefInput, result: ThreadDetail });

const RoleListing = Schema.Struct({
  name: Schema.String,
  /** Whether it is the Project's `default_role` (or `general` when the Project names none). */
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
  /** The Project whose Roles these are, or null for global Roles only. */
  project: Schema.NullOr(Schema.String),
  /**
   * Set when the Project's file is invalid: the Project is disabled, so only global Roles are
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
  }),
  event: FleetEvent,
});
