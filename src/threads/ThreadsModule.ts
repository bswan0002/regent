/**
 * Projects and Thread identity (ticket #3): create, rename, and archive Threads, and read
 * them by `name`, `project:name`, or id.
 *
 * t3code has no counterpart for unique names or name resolution (prior-art comment on #1,
 * section 5), so those follow #1's "Thread record". Archive follows t3code's order
 * (`apps/server/src/orchestration-v2/Orchestrator.ts:4704-4747`, commit 73c1866): refuse an already archived Thread, cancel
 * its pending effects in the same transaction, and refuse later commands on it. The archive
 * decider refuses an attached Thread, or one being attached (#9), then runs the archive cascade
 * (`archive.ts`), which the workspaces module also runs for a Thread whose workspace could not be
 * made (#620): headless's `archiveContribution` cancels deliveries, fails the inbox, and stops the
 * process (ticket #4), so this module depends on headless openly (ticket #27); the open Requests
 * the Thread was to answer fail (#48) and the questions it asked are cancelled (#51)
 * (`requests.ts` `endRequestsOnArchive`), sparing the effects that deliver those endings; and
 * each archived Thread's own isolated workspace is cleaned up (#53, `workspaces.ts`
 * `archiveCleanup`). It cascades to the Thread's live children, depth first, in the same
 * transaction (#50), and the result lists every Thread archived, each child before its parent. t3code archives one thread per command and stops a parent's children
 * with `stopDelegatedTasks` (`ThreadManagementService.ts:1815-1910`); regent archives the subtree
 * in one transaction, so a restart never leaves a live child under an archived parent.
 *
 * `thread.create` (#48, #830) is t3code's `delegate_task` (`apps/server/src/mcp/toolkits/orchestrator/tools.ts`,
 * `OrchestratorMcpService.ts`) and `create_threads` as one engine command (ADR-0023): resolve the
 * role, check the permission cap and the child limits, create the child with parent and creator
 * set, and open its Request when it has a task, whose delivery is an effect. A child its creator
 * attaches next has its Request held until that attach, so it is born in its TUI (`attach`). An
 * isolated child's workspace is planned here (branch, base, path) and made by an effect after
 * commit, which sends the Request once it is ready (#53, `workspaces.ts`).
 * Deviation: the user's `--parent` makes the parent the requester and the user the creator, so the Reply
 * goes to the parent while the user's create stays uncapped. A hook is the creator of what it makes
 * (`hook:<name>`), capped by its principal's `cap`, and its create counts against the parent
 * it names as if that parent had created it (#187). An agent may name another Thread, in any
 * project, as the parent (#226): the child is created in the parent's project from its roles and
 * workspace provider, the parent is the requester and its limits apply, and the agent is the
 * creator, capping the mode at the narrower of its own and the role's default. t3code's nearest
 * counterpart, `t3_thread_launch` (`apps/server/src/mcp/toolkits/project/handlers.ts`), launches
 * a top-level thread with nothing coming back, inherits the caller's model, and caps modes at the
 * caller's only; regent gives the child a parent that gets its Reply, takes the parent project's
 * defaults, and lets its role's default cap too, so a caller cannot widen another project's role.
 *
 * `regent unarchive` (#566) follows t3code's `thread.unarchive` (`Orchestrator.ts:4723`,
 * `:5205-5206`, commit 73c1866); the next Message resumes the harness session. Deviations:
 * an isolated workspace whose checkouts are gone is made again on unarchive (`workspaces.ts`),
 * where t3code waits for the thread's next turn (`restoreMissingWorktree.ts`), so the unarchive
 * reports a failure; it unarchives one Thread, where t3code also restores the side chats its
 * archive took; and it refuses under an archived parent, which would leave a live child under
 * an archived one, unless `--parent` or `--no-parent` brings it back elsewhere (#850).
 *
 * Deviation from #1: a bare `name` outside any project matches a live Thread of that name in
 * any project when exactly one exists. #1 names only "`name` in the current project", which
 * leaves this case open; an exact, unique match is not a fuzzy match.
 *
 * A Thread outside every project's directories sits in the built-in `NO_PROJECT` (ADR-0016),
 * which counts as one more project for #226 and #233. A caller outside any project finds a bare
 * name there first. Deviation: every t3code thread has a project, a folder added in its UI.
 *
 * `regent set` (ticket #12) changes a Thread's model, effort (#808), and permission mode. t3code changes them on a
 * live session with the Claude query's `setModel` and `setPermissionMode`
 * (`O2/Adapters/ClaudeAdapterV2.ts:2080-2113`) and pi's `set_model`; regent's decider records
 * them and calls headless's `settingsContribution`, whose effect does the same for Claude.
 * Deviations: pi's process is restarted when idle for a new model instead of calling `set_model`,
 * which needs pi's provider and model split apart; and pi's permission mode is recorded only
 * (#1, "approvals and attention"), so changing it alone never touches the process. The user or any
 * agent may set them (ADR-0020); a hook may not. `regent set --parent` (#850, ADR-0024) moves the
 * Thread in the tree; t3code fixes a thread's `parentThreadId` when it is created.
 */
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { SqlError } from "effect/sql/SqlError";
import { type AttentionKind, listItems, resolveAttention } from "../attention/attention.ts";
import { pendingApprovals, toApprovalView } from "../approvals/approvals.ts";
import * as Config from "../config/Config.ts";
import { type HarnessRegistry, unknownHarness } from "../harness/HarnessRegistry.ts";
import {
  type Command,
  command,
  CommandRejected,
  actorOf,
  UNIDENTIFIED_AGENT,
  DaemonEngine,
  hookSenderOf,
  HookPrincipal,
  type ModuleFactory,
  projector,
  query,
  stream,
  stage,
} from "../engine/Module.ts";
import { eventDefinition, newEvent } from "../engine/Event.ts";
import type { PullRequestView } from "../pullRequests/pullRequests.ts";
import { pullRequestsByThread, pullRequestViews } from "../pullRequests/store.ts";
import { type Fleet, fleetStream } from "../fleet/fleetStream.ts";
import * as NodeSqliteClient from "../sqlite/NodeSqliteClient.ts";
import { settingsContribution } from "../headless/HeadlessModule.ts";
import * as Accounts from "../headless/accounts.ts";
import * as Decisions from "../headless/decisions.ts";
import * as HarnessSwap from "../headless/harnessSwap.ts";
import * as Inbox from "../headless/inbox.ts";
import { isQuiet } from "../headless/operations.ts";
import { HEADLESS_MODEL_REPORTED, HeadlessModelReported } from "../headless/reports.ts";
import * as ReadModel from "../headless/readModel.ts";
import { failureView } from "../headless/turnFailure.ts";
import { allHooks } from "../hooks/hookConfig.ts";
import { recentHookRuns } from "../hooks/hookHistory.ts";
import {
  GENERAL_ROLE,
  listRoles,
  defaultParentOf,
  resolveRole,
  type RoleCreator,
  type RoleOverrides,
  threadLaunchArgs,
  threadLaunchSettings,
} from "../roles/Roles.ts";
import * as Requests from "../requests/requests.ts";
import { AgentCredentials, authenticateAgent } from "../adapters/agentIdentity.ts";
import {
  branchRenameProblem,
  Checkout,
  decodeCheckouts,
  isCheckoutOf,
  linkedWorktreeAt,
  planWorkspace,
  renameBranch,
  reposWithUpstream,
} from "../workspaces/providers.ts";
import { resolveWorkspaceSettings } from "../workspaces/workspaceConfig.ts";
import {
  keptCause,
  startEffect,
  unarchiveWorkspace,
  workspaceOwner,
} from "../workspaces/workspaces.ts";
import * as WakeBudget from "../headless/wakeBudget.ts";
import type { NewEffect, NewEvent } from "../engine/Module.ts";
import { decodeLayout } from "../attach/Layout.ts";
import * as Phase from "../attach/phase.ts";
import type { RequestedBy } from "../attach/operations.ts";
import type { PendingWait } from "../waits/operations.ts";
import {
  isWaitSender,
  pendingWaits,
  waitIdOfSender,
  pendingWaitQuery,
  waitView,
  type WaitRow,
} from "../waits/waits.ts";
import { liveDescendants } from "./tree.ts";
import { archiveOrder, archiveSubtree, subtreeLocks, ThreadArchived } from "./archive.ts";
import { recordModel, ThreadModelRecorded } from "./modelRecorded.ts";
import { effortProblem } from "../harness/effort.ts";
import { isArchived, isLive, readThread, readThreads, type ThreadRow } from "./row.ts";
import {
  type ChildWorkspace,
  type CreatedChild,
  type CreatedThread,
  ambiguousNameReason,
  FLEET,
  Fleet as FleetStream,
  ROLE_LIST,
  RoleList as RoleListQuery,
  type SetResult,
  type ArchiveBusy,
  type ArchiveResult,
  type CreateResult,
  type ListResult,
  type RoleListResult,
  type MessageView,
  type ServedRequest,
  type ThreadMove,
  type ThreadPlace,
  PlaceSide,
  type UnarchiveResult,
  RECENT_HUMAN_PROMPT_MS,
  THREAD_ARCHIVE,
  THREAD_CREATE,
  THREAD_LIST,
  THREAD_RENAME,
  THREAD_RESOLVE,
  THREAD_SET,
  THREAD_SHOW,
  THREAD_SKILLS,
  THREAD_UNARCHIVE,
  ThreadArchive,
  ThreadCreate,
  type ThreadDetail,
  ThreadList,
  ThreadRename,
  ThreadResolve,
  ThreadSet,
  ThreadShow,
  ThreadSkills,
  ThreadUnarchive,
  type ThreadView,
  type WakePolicy,
} from "./operations.ts";
import { makeSkillSearch } from "./skills.ts";
import {
  ADDRESS_SYNTAX,
  branchProblem,
  didYouMean,
  inProject,
  isThreadId,
  listed,
  nameProblem,
  nameSeenFrom,
  NO_PROJECT,
  parseAddress,
  PermissionMode,
  type ReplyTo,
  qualifiedName,
  suggestionSuffix,
  threadLabel,
} from "./vocabulary.ts";

type Where = { readonly cwd?: string; readonly project?: string };

/**
 * Where a new Thread goes: a declared project, or none (ADR-0016), with no config. `directory`
 * is where a Thread without a parent starts: the project's root, or where it was made.
 */
interface Home {
  readonly name: string;
  readonly project: Config.Project | undefined;
  readonly directory: string;
}

const noProjectHome = (directory: string): Home => ({
  name: NO_PROJECT,
  project: undefined,
  directory,
});

/** How to get under `max_live_children`, in each refusal it causes. */
const MAKE_ROOM = "Archive finished children (`regent archive <name>`) to make room.";

/** Why a child outside any project shares its parent's directory (ADR-0016). */
const NO_PROVIDER = "A Thread outside any project has no workspace provider";

/** Marks of committed events a `fleet` reader may fall behind by before a re-snapshot. */
const FLEET_BUFFER = 1_000;

/** What a create with a task tells its caller to do next (#44, story 3). */
const CREATE_NEXT =
  "Its Reply will wake you. Do not poll or wait. Continue other work, and end your turn when none is left.";

/** What a create with no task tells its caller (#830). */
const IDLE_NEXT =
  "It has no task, so it is idle: it runs a turn on the first Message anyone sends it.";

/** What a create with several targets under `each` tells its caller (#144, story 53). */
const CREATE_EACH_NEXT =
  "Each of their Replies will wake you. Do not poll or wait. Continue other work, and end your turn when none is left.";

/** What a create with several targets under `all` tells its caller (#144, story 52). */
const createAllNext = (count: number) =>
  `Their Replies wake you once, when all ${count} have ended. Do not poll or wait. Continue other work, and end your turn when none is left.`;

const ELSEWHERE = "Nothing comes back to you; carry on with your own work.";

/**
 * What a create whose Replies do not come to its caller tells it (#771): where they go instead,
 * such as another parent (#226) or the human's inbox, or that they go to nobody.
 */
const elsewhereNext = (
  /** Each recipient as the caller reads it, such as `the human's inbox`; empty for none. */
  to: ReadonlyArray<string>,
  count: number,
  wake: WakePolicy,
) => {
  if (to.length === 0) {
    return count === 1
      ? `Its Reply goes to nobody: it stays on the child, where regent_request shows it once it ends. ${ELSEWHERE}`
      : `Their Replies go to nobody: each stays on its child, where regent_request shows it once it ends. ${ELSEWHERE}`;
  }
  const where = listed(to);
  // An appositive, as in "beta:lead, their parent,", closes with a comma.
  const close = where.endsWith(" parent") ? "," : "";
  return count === 1
    ? `Its Reply goes to ${where}, not to you. ${ELSEWHERE}`
    : wake === "all"
      ? `Their Replies go to ${where}${close} once all ${count} have ended, not to you. ${ELSEWHERE}`
      : `Each of their Replies goes to ${where}${close} as it comes, not to you. ${ELSEWHERE}`;
};

/**
 * The quiet notice to a parent of the children another Thread created under it (#227): who, in
 * which project, and each child's task. It arrives with the parent's next turn and needs nothing
 * from it now.
 */
const parentNotice = (input: {
  readonly creator: Pick<ThreadRow, "project" | "name">;
  readonly parent: Pick<ThreadRow, "project">;
  /**
   * Who receives the Replies (#771): whether the parent does, and the others as the parent reads
   * them, such as the creator's name in quotes or `the human`.
   */
  readonly replyTo: { readonly parent: boolean; readonly others: ReadonlyArray<string> };
  /** `size` counts the whole batch, which may hold children under other parents (#773). */
  readonly batch:
    | { readonly batchId: string; readonly wake: WakePolicy; readonly size: number }
    | undefined;
  readonly children: ReadonlyArray<{
    readonly name: string;
    /** Absent for a child created idle, with no task (#830). */
    readonly requestId: string | undefined;
    readonly task: string | undefined;
  }>;
}) => {
  const { creator, parent, batch, children, replyTo } = input;
  const creatorLabel = threadLabel(creator);
  const creatorAddress = `"${nameSeenFrom(creator, parent.project)}"`;
  const one = batch === undefined;
  const [its, Reply, comes, goes] = one
    ? ["its", "Reply", "comes", "goes"]
    : ["their", "Replies", "come", "go"];
  const when =
    batch === undefined
      ? ""
      : batch.wake === "all"
        ? `, once all ${batch.size}${batch.size === children.length ? "" : " in the batch"} have ended`
        : ", each as it comes";
  const others = listed(replyTo.others);
  const whose = replyTo.parent
    ? `so ${its} ${Reply} ${comes} to you${when}${
        replyTo.others.length === 0
          ? `, not to ${creatorAddress}. Nothing is needed from you until then.`
          : `, and to ${others}. Nothing is needed from you until then.`
      }`
    : `but ${its} ${Reply} ${replyTo.others.length === 0 ? `${goes} to nobody` : `${goes} to ${others}`}, not to you. Nothing is needed from you.`;
  const note = (text: string, follows: string) =>
    `[regent: ${creatorLabel} ${text}, ${whose} ${follows}]`;
  if (batch === undefined) {
    const [child] = children as readonly [(typeof children)[number]];
    if (child.requestId === undefined || child.task === undefined) {
      return `[regent: ${creatorLabel} created your child "${child.name}" with no task, so it is idle. You are its parent. Nothing is needed from you.]`;
    }
    return `${note(
      `created your child "${child.name}" (Request ${child.requestId}). You are its parent`,
      "Its task follows.",
    )}\n\n${child.task}`;
  }
  return [
    note(
      `created ${children.length} children under you, in batch ${batch.batchId}. You are their parent`,
      "Their tasks follow.",
    ),
    ...children.map(
      (child, index) =>
        `[${index + 1}] "${child.name}" (Request ${child.requestId}):\n${child.task}`,
    ),
  ].join("\n\n");
};

/** The CLI flag that asks for this parent. */
const parentFlag = (parent: string | null) =>
  parent === null ? "--no-parent" : `--parent ${parent}`;

/** How a refusal names a target: its place in the list, and its name if the call gave one. */
const targetLabel = (index: number, name: string | undefined) =>
  `targets[${index}]${name === undefined ? "" : ` ("${name}")`}`;

/**
 * A create's targets, each with the call's own fields as its defaults (#144). Without
 * `targets`, the call is one target, as before batches. A single
 * target may have no task, and is created idle (#830); each of a batch's has one.
 */
const createTargets = (payload: (typeof ThreadCreate.payload)["Type"]) => {
  const list = payload.targets ?? [payload.name === undefined ? {} : { name: payload.name }];
  if (list.length === 0) return { refused: "targets is empty. Give at least one target." };
  if (payload.targets !== undefined && list.length > 1 && payload.name !== undefined) {
    return { refused: "name names one child. Give each target its own name instead." };
  }
  if (payload.targets !== undefined && list.length > 1 && payload.branch !== undefined) {
    return { refused: "branch is one child's branch. Give each target its own branch instead." };
  }
  if (payload.summary !== undefined && payload.task === undefined) {
    return {
      refused:
        "summary says what the call's own task asks, and the call gives no task. Give each target with a task its own summary.",
    };
  }
  const targets = [];
  for (const [index, target] of list.entries()) {
    const given = target.task ?? payload.task;
    const task = given?.trim();
    if (task === "")
      return { refused: "The task is empty. Leave it out to create the Thread idle." };
    if (task === undefined && list.length > 1) {
      return {
        refused: `${targetLabel(index, target.name)} has no task, and the call gives none for every target. Each Thread of a batch needs a task.`,
      };
    }
    // The call's summary is of the call's task, so a target with its own task does not take it.
    const givenSummary =
      target.summary ?? (target.task === undefined ? payload.summary : undefined);
    const summary = givenSummary === undefined ? undefined : Requests.summaryLine(givenSummary);
    if (summary !== undefined && task === undefined) {
      return { refused: "A summary says what a task asks, and there is no task. Leave it out." };
    }
    if (summary === "") return { refused: "The summary is empty. Leave it out to give none." };
    targets.push({
      task,
      summary,
      name: target.name ?? (list.length === 1 ? payload.name : undefined),
      branch:
        ("branch" in target ? target.branch : undefined) ??
        (list.length === 1 ? payload.branch : undefined),
      role: target.role ?? payload.role,
      isolation: target.isolation ?? payload.isolation,
      attach: target.attach ?? payload.attach,
      overrides: { ...payload.overrides, ...target.overrides },
      reply: target.reply ?? payload.reply,
      // A target's own parent, a Thread's id or null for none (#773); undefined: the call's.
      parent: "parent" in target ? target.parent : undefined,
    });
  }
  return { list: targets };
};

export const ThreadCreated = eventDefinition("thread.created", {
  payload: Schema.Struct({
    threadId: Schema.String,
    project: Schema.String,
    name: Schema.String,
    harness: Schema.String,
    model: Schema.optionalKey(Schema.String),
    effort: Schema.optionalKey(Schema.String),
    permissionMode: PermissionMode,
    cwd: Schema.String,
    role: Schema.String,
    /** An argv, or the name of a layout (#782). */
    layout: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
    launch: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    instructions: Schema.optionalKey(Schema.String),
    creator: Schema.String,
    parent: Schema.optionalKey(Schema.String),
    workspaceProvider: Schema.optionalKey(Schema.String),
    workspaceBranch: Schema.optionalKey(Schema.String),
    /** Regent makes the branch (#780), rather than checking out one that exists. */
    workspaceBranchMade: Schema.optionalKey(Schema.Boolean),
    workspaceState: Schema.optionalKey(Schema.Literals(["creating", "ready"])),
    workspaceCheckouts: Schema.optionalKey(Schema.Array(Checkout)),
  }),
});
/** `branch`: the workspace branch's new name, when the rename renames it too (#780). */
export const ThreadRenamed = eventDefinition("thread.renamed", {
  payload: Schema.Struct({ name: Schema.String, branch: Schema.optionalKey(Schema.String) }),
});
/** `regent unarchive` (#566): the Thread is live again. */
export const ThreadUnarchived = eventDefinition("thread.unarchived", {
  payload: Schema.Struct({}),
});
/**
 * `by` is who changed them: `human`, or the changing agent's Thread id (#765, ADR-0020); absent in
 * events written before. `effort` (#808): null clears it; absent leaves it as it was, as in
 * events written before.
 */
const ThreadSettingsChanged = eventDefinition("thread.settings-changed", {
  payload: Schema.Struct({
    model: Schema.NullOr(Schema.String),
    effort: Schema.optionalKey(Schema.NullOr(Schema.String)),
    permissionMode: PermissionMode,
    by: Schema.optionalKey(Schema.String),
  }),
});
/** The Thread has another parent, or with null none (#850). `by` as `ThreadSettingsChanged`'s. */
const ThreadMoved = eventDefinition("thread.moved", {
  payload: Schema.Struct({ parent: Schema.NullOr(Schema.String), by: Schema.String }),
});
/** The Thread is now just before or after this sibling. */
const ThreadPlaced = eventDefinition("thread.placed", {
  payload: Schema.Struct({ side: PlaceSide, sibling: Schema.String, by: Schema.String }),
});
const encodeJsonEffect = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const encodeJson = (value: unknown) => encodeJsonEffect(value).pipe(Effect.orDie);

/** A created Thread's layout as `threads.layout` keeps it: a JSON argv, or a JSON string naming one. */
const layoutJson = (layout: ReadonlyArray<string> | string | undefined) =>
  layout === undefined ? null : JSON.stringify(layout);

/** The columns a Thread's view reads. A Thread planned before its insert has only these. */
type ViewedRow = Pick<
  ThreadRow,
  | "thread_id"
  | "project"
  | "name"
  | "harness"
  | "model"
  | "effort"
  | "permission_mode"
  | "cwd"
  | "role"
  | "layout"
  | "parent"
  | "creator"
  | "workspace_provider"
  | "workspace_branch"
  | "workspace_state"
  | "workspace_reason"
  | "created_at"
  | "archived_at"
  | "pending_swap"
  | "swapped_from"
> &
  Partial<Pick<ThreadRow, "position">>;

const reject = (reason: string) => Effect.fail(new CommandRejected({ reason }));

const iso = (millis: number | null) =>
  millis === null ? null : DateTime.formatIso(DateTime.makeUnsafe(millis));

interface Runtime {
  readonly mode: "headless" | "attached";
  readonly attach: NonNullable<ThreadView["attach"]> | null;
  readonly turnState: ReadModel.TurnState;
  readonly blockedOnApproval: boolean;
  readonly inboxCount: number;
  readonly heldCount: number;
  readonly servedRequest: ServedRequest | null;
  readonly attentionCount: number;
  readonly attentionKinds: ReadonlyArray<AttentionKind>;
  readonly wakeBudgetLeft: number;
  readonly waits: ReadonlyArray<PendingWait>;
  readonly pullRequests: ReadonlyArray<PullRequestView>;
  readonly pullRequestLink: string | undefined;
}

/** The attach as `regent show` prints it: its facts, and whether its adapter is there or shared. */
const attachDetail = (s: Phase.AttachSnapshot): NonNullable<ThreadDetail["attach"]> => {
  const facts = Phase.facts(s);
  return {
    status: facts.status,
    block: facts.block,
    adapter: Phase.adapterRegistered(s),
    shared: Phase.sharesHeadless(s),
    requestedBy: facts.requestedBy,
    origin: facts.origin,
    ...(facts.closingBy === null ? {} : { closingBy: facts.closingBy }),
  };
};

/** A Thread with nothing recorded yet. */
const fresh = (settings: Config.DaemonSettings): Runtime => ({
  mode: "headless",
  attach: null,
  turnState: "idle",
  blockedOnApproval: false,
  inboxCount: 0,
  heldCount: 0,
  servedRequest: null,
  attentionCount: 0,
  attentionKinds: [],
  wakeBudgetLeft: settings.wakeBudget,
  waits: [],
  pullRequests: [],
  pullRequestLink: undefined,
});

const swapView = (
  row: Pick<ThreadRow, "pending_swap" | "swapped_from">,
): Pick<ThreadView, "swap" | "returnsTo"> => {
  const pending = HarnessSwap.pendingSwap(row);
  const origin = HarnessSwap.originOf(row);
  return {
    ...(pending === undefined
      ? {}
      : {
          swap: {
            harness: pending.to.harness,
            model: pending.to.model,
            effort: pending.to.effort,
            brief: pending.brief !== undefined,
          },
        }),
    ...(origin === undefined
      ? {}
      : { returnsTo: { harness: origin.harness, model: origin.model } }),
  };
};

const toView = (
  row: ViewedRow,
  settings: Config.DaemonSettings,
  runtime: Runtime = fresh(settings),
): ThreadView => ({
  id: row.thread_id,
  name: row.name,
  project: row.project,
  harness: row.harness,
  model: row.model,
  effort: row.effort,
  permissionMode: row.permission_mode,
  cwd: row.cwd,
  role: row.role,
  layout: decodeLayout(row.layout) ?? null,
  parent: row.parent,
  creator: row.creator,
  workspace: {
    path: row.cwd,
    provider: row.workspace_provider ?? "shared",
    branch: row.workspace_branch,
    state: row.workspace_state ?? "ready",
    reason: row.workspace_reason,
  },
  mode: runtime.mode,
  attach: runtime.attach,
  turnState: runtime.turnState,
  blockedOnApproval: runtime.blockedOnApproval,
  inboxCount: runtime.inboxCount,
  heldCount: runtime.heldCount,
  servedRequest: runtime.servedRequest,
  attentionCount: runtime.attentionCount,
  attentionKinds: runtime.attentionKinds,
  waits: runtime.waits,
  wakeBudgetLeft: runtime.wakeBudgetLeft,
  wakeBudget: settings.wakeBudget,
  createdAt: DateTime.formatIso(DateTime.makeUnsafe(row.created_at)),
  ...(row.position === undefined ? {} : { position: row.position }),
  archivedAt: iso(row.archived_at),
  ...(runtime.pullRequests.length === 0 ? {} : { pullRequests: runtime.pullRequests }),
  ...(runtime.pullRequestLink === undefined ? {} : { pullRequestLink: runtime.pullRequestLink }),
  ...swapView(row),
});

const RECENT_TURNS = 5;
const RECENT_MESSAGES = 10;
const RECENT_HOOK_RUNS = 10;

/**
 * The `threads_live_name` index refused a name. SQLite names a unique index's columns, not
 * the index, and the only other unique key is the random Thread id.
 */
const isLiveNameConflict = (error: SqlError) =>
  error.reason._tag === "UniqueViolation" &&
  String(error.reason.cause).includes("threads.project, threads.name");

export interface ThreadsModuleOptions {
  readonly configDir: string;
  /** The harnesses Threads may use. This module runs no driver. */
  readonly harnesses: HarnessRegistry;
}

export const makeThreadsModule: (options: ThreadsModuleOptions) => ModuleFactory = Effect.fn(
  "ThreadsModule.makeThreadsModule",
)(function* (options) {
  const sql = yield* SqlClient.SqlClient;
  const phases = Phase.make(sql);
  const engine = yield* DaemonEngine;
  const { harnesses } = options;

  const loadConfig = Effect.sync(() => Config.load(options.configDir));

  /** The config with valid daemon settings, or a rejection naming what is wrong with `config.toml`. */
  const loadValidConfig = loadConfig.pipe(
    Effect.flatMap((config) => {
      const settings = config.settings;
      return "problem" in settings
        ? reject(`Invalid config. ${Config.formatProblem(settings)}`)
        : Effect.succeed({ config, settings });
    }),
  );

  const readModel = ReadModel.make(sql);
  const accounts = Accounts.make(sql, options.configDir, harnesses);
  const searchSkills = yield* makeSkillSearch(harnesses);
  const harnessSwap = HarnessSwap.make(
    sql,
    options.configDir,
    harnesses,
    Inbox.make(sql, options.configDir, harnesses),
  );

  /** `thread.set` with a new harness: the Thread changes to it in place (#851). */
  const moveToHarness = Effect.fn("ThreadsModule.moveToHarness")(function* (
    sent: Command & { readonly payload: typeof ThreadSet.payload.Type },
    row: ThreadRow,
    harness: string,
    caller: ThreadRow | undefined,
    settings: Config.DaemonSettings,
  ) {
    const { payload } = sent;
    const name = qualifiedName(row);
    const definition = harnesses.get(harness);
    if (definition === undefined) return yield* reject(unknownHarness(harness, harnesses.names));
    const args = threadLaunchArgs({
      ...row,
      launch_harness: row.launch_harness ?? row.harness,
      harness,
    });
    if (typeof payload.effort === "string") {
      const refusal = effortProblem(definition, payload.effort, args);
      if (refusal !== undefined) return yield* reject(refusal);
    }
    const busy = yield* harnessSwap.busy(row);
    if (busy !== undefined) {
      return yield* reject(`${name} can change harness only while it is idle, and ${busy}.`);
    }
    if (payload.brief === true) {
      if (row.session_ref === null) {
        return yield* reject(`${name} has not run yet, so it has nothing to brief. Drop --brief.`);
      }
      if ((yield* accounts.pauseView(row.thread_id)) !== undefined) {
        return yield* reject(
          `${name}'s account hit its usage limit, so it cannot write a brief now. Drop --brief to change its harness without one.`,
        );
      }
    }
    const to = {
      harness,
      model: payload.model ?? null,
      effort: payload.effort ?? null,
      permissionMode: payload.permissionMode ?? row.permission_mode,
    };
    const asked = yield* harnessSwap.ask(sent.commandId, row, {
      to,
      by: actorOf(sent, caller),
      brief: payload.brief === true,
    });
    yield* stage(asked.events);
    const changing = (yield* threadById(row.thread_id)) ?? row;
    const notes = [
      ...(threadLaunchArgs(row).length > 0 && args.length === 0
        ? [`Its role's [launch] args are for ${row.harness}, so ${harness} runs without them.`]
        : []),
      ...(definition.enforcesPermissionModes || to.permissionMode === "bypassPermissions"
        ? []
        : [
            `${harness} has no permission prompts, so it records permission mode ${to.permissionMode} but does not enforce it.`,
          ]),
    ];
    return {
      effects: asked.effects,
      result: {
        thread: yield* viewOf(changing, settings),
        changed: [],
        ...(notes.length === 0 ? {} : { note: notes.join("\n") }),
      } satisfies SetResult,
    };
  });

  /** The open Request whose Message the Thread has received or is receiving (#44, "serving"). */
  const servedRequestOf = Effect.fn("ThreadsModule.servedRequestOf")(function* (threadId: string) {
    const served = (yield* sql<
      Requests.RequestRow & { readonly project: string | null; readonly name: string | null }
    >`
      SELECT r.*, t.project, t.name FROM requests r
      JOIN messages m ON m.request_id = r.request_id AND m.request_part = 'request'
      LEFT JOIN threads t ON t.thread_id = r.requester
      WHERE r.responder = ${threadId} AND r.state = 'open'
        AND m.status IN ('delivered', 'delivering')
      ORDER BY r.rowid LIMIT 1
    `)[0];
    if (served === undefined) return null;
    return servedView(served, yield* threadById(threadId));
  });

  const servedView = (
    served: Requests.RequestRow & { readonly project: string | null; readonly name: string | null },
    responder: ThreadRow | undefined,
  ) => {
    // The left join's project and name are null together, for a requester that is no Thread.
    const requesterThread =
      served.name === null ? undefined : { project: served.project!, name: served.name };
    const requester =
      requesterThread === undefined
        ? served.requester
        : responder === undefined
          ? qualifiedName(requesterThread)
          : nameSeenFrom(requesterThread, responder.project);
    return {
      id: served.request_id,
      requester,
      firstLine: Requests.firstLine(served.task),
      excerpt: Requests.excerpt(served.task),
      ...(served.summary === null ? {} : { summary: served.summary }),
      openedAt: iso(served.created_at)!,
    } satisfies ServedRequest;
  };

  const runtimeOf = Effect.fn("ThreadsModule.runtimeOf")(function* (
    threadId: string,
    settings: Config.DaemonSettings,
  ) {
    const inbox = yield* readModel.inbox(threadId);
    const attached = yield* phases.snapshot(threadId);
    const attention = yield* sql<{ readonly kind: AttentionKind; readonly count: number }>`
      SELECT kind, count(*) AS count FROM attention_items
      WHERE thread_id = ${threadId} AND resolved_at IS NULL
      GROUP BY kind ORDER BY kind
    `;
    return {
      mode: attached === undefined ? ("headless" as const) : ("attached" as const),
      attach:
        attached === undefined
          ? null
          : {
              status: Phase.shownStatus(attached),
              block: Phase.facts(attached).block,
            },
      turnState: yield* readModel.turnState(threadId),
      blockedOnApproval: (yield* pendingApprovals(sql, threadId)).length > 0,
      inboxCount: inbox.length,
      heldCount: inbox.filter((message) => message.status === "held").length,
      servedRequest: yield* servedRequestOf(threadId),
      attentionCount: attention.reduce((sum, row) => sum + row.count, 0),
      attentionKinds: attention.map((row) => row.kind),
      wakeBudgetLeft: yield* WakeBudget.left(sql, threadId, settings.wakeBudget),
      waits: yield* pendingWaits(sql, threadId),
      ...(yield* pullRequestViews(sql, threadId).pipe(
        Effect.map(({ pullRequests, link }) => ({ pullRequests, pullRequestLink: link })),
      )),
    } satisfies Runtime;
  });

  const viewOf = (row: ThreadRow, settings: Config.DaemonSettings) =>
    runtimeOf(row.thread_id, settings).pipe(
      Effect.map((runtime) => toView(row, settings, runtime)),
    );

  const detailOf = Effect.fn("ThreadsModule.detailOf")(function* (
    row: ThreadRow,
    settings: Config.DaemonSettings,
  ) {
    const lease = yield* readModel.lease(row.thread_id);
    const snapshot = yield* phases.snapshot(row.thread_id);
    const superseded = yield* sql<{ readonly session_ref: string }>`
          SELECT session_ref FROM superseded_sessions WHERE thread_id = ${row.thread_id} ORDER BY rowid
        `;
    const turns = yield* readModel.recentTurns(row.thread_id, RECENT_TURNS);
    const messages = yield* readModel.recentMessages(row.thread_id, RECENT_MESSAGES);
    const inbox = yield* readModel.inbox(row.thread_id);
    const delayed = inbox
      .filter((message) => message.not_before !== null)
      .sort((a, b) => a.not_before! - b.not_before!);
    const hookRuns = yield* recentHookRuns(sql, row.thread_id, RECENT_HOOK_RUNS);
    // Stored by id, shown by name (#1, story 21).
    const senderIds = [
      ...new Set([...messages, ...delayed].map((message) => message.sender)),
    ].filter((sender) => sender !== "human" && !isWaitSender(sender));
    const senders = new Map(
      (yield* readThreads(sql, senderIds)).map(
        (sender) => [sender.thread_id, qualifiedName(sender)] as const,
      ),
    );
    const paused = isLive(row) ? yield* accounts.pauseView(row.thread_id) : undefined;
    const messageView = (message: ReadModel.MessageRow): MessageView => ({
      id: message.message_id,
      // A wait's end comes from Regent, about the wait, not from a Thread (#718).
      ...(isWaitSender(message.sender)
        ? { sender: "regent", senderThreadId: null, waitId: waitIdOfSender(message.sender) }
        : {
            sender: senders.get(message.sender) ?? message.sender,
            senderThreadId:
              message.sender === "human" || message.sender === UNIDENTIFIED_AGENT
                ? null
                : message.sender,
          }),
      body: message.body,
      deliveryMode: message.requested_mode,
      outcome: message.outcome,
      status: message.status,
      createdAt: iso(message.created_at)!,
      deliveredAt: iso(message.delivered_at),
      failure: message.failure,
      ...(message.not_before === null ? {} : { dueAt: iso(message.not_before)! }),
    });
    return {
      ...(yield* viewOf(row, settings)),
      approvals: (yield* pendingApprovals(sql, row.thread_id)).map(toApprovalView),
      ...(paused === undefined ? {} : { paused }),
      session: {
        current: row.session_ref,
        superseded: superseded.map((session) => session.session_ref),
        ...(row.session_held == null ? {} : { held: true as const }),
      },
      lease:
        lease === undefined
          ? null
          : {
              holder: lease.holder_kind,
              pid: lease.pid,
              processStart: lease.process_start,
              since: iso(lease.acquired_at)!,
            },
      attach: snapshot === undefined ? null : attachDetail(snapshot),
      recentTurns: turns.map((turn) => ({
        id: turn.turn_id,
        origin: turn.origin,
        status: turn.status,
        startedAt: iso(turn.started_at)!,
        endedAt: iso(turn.ended_at),
        finalText: turn.final_text,
        failure:
          turn.failure_class === null
            ? null
            : failureView({
                class: turn.failure_class,
                resetsAt: turn.failure_resets_at,
                label: turn.failure_label,
              }),
      })),
      recentMessages: messages.map(messageView),
      deliveringIds: inbox
        .filter((message) => message.status === "delivering")
        .map((message) => message.message_id),
      delayed: delayed.map(messageView),
      recentHookRuns: hookRuns,
    } satisfies ThreadDetail;
  });

  /**
   * The fleet: Threads in project order, then by position, and every open attention item. `regent
   * list`, `regent_threads`, and the `fleet` stream all read it, so they never disagree (#44).
   * Archived Threads are left out unless asked for, except one with an open attention item, such
   * as a kept workspace (#53): what waits on the user stays in sight.
   */
  const fleetOf = Effect.fn("ThreadsModule.fleetOf")(function* (
    settings: Config.DaemonSettings,
    filter: {
      readonly project?: string | undefined;
      readonly archived: boolean;
    },
  ) {
    // Batch every dependency, including the other side of Requests and tree moves.
    // No per-Thread SQL round trips or assumptions about which Thread an event names.
    const rows = yield* sql<
      ThreadRow & {
        readonly turn_state: ReadModel.TurnState;
        readonly inbox_count: number;
        readonly held_count: number;
        readonly spent: number;
      }
    >`
      SELECT t.*,
        CASE
          WHEN EXISTS (SELECT 1 FROM approvals WHERE thread_id=t.thread_id AND status='pending')
            THEN 'blocked-on-approval'
          WHEN EXISTS (SELECT 1 FROM turns WHERE thread_id=t.thread_id AND status='open')
            OR EXISTS (SELECT 1 FROM deliveries WHERE thread_id=t.thread_id AND status IN ('scheduled','sent'))
            THEN 'working'
          WHEN (SELECT status FROM turns WHERE thread_id=t.thread_id ORDER BY started_at DESC, rowid DESC LIMIT 1)='interrupted'
            THEN 'cut-off'
          WHEN t.thread_id IN (SELECT j.value FROM requests r, json_each(r.recipients) j WHERE r.state='open')
            OR EXISTS (${pendingWaitQuery(sql, sql.literal("t.thread_id"))})
            THEN 'waiting'
          ELSE 'idle'
        END AS turn_state,
        (SELECT count(*) FROM messages WHERE thread_id=t.thread_id AND status IN ('pending','held','delivering')) AS inbox_count,
        (SELECT count(*) FROM messages WHERE thread_id=t.thread_id AND status='held') AS held_count,
        COALESCE((SELECT spent FROM wake_budgets WHERE thread_id=t.thread_id),0) AS spent
      FROM threads t
      WHERE (${filter.project ?? null} IS NULL OR project = ${filter.project ?? null})
        AND (${filter.archived ? 1 : 0} = 1 OR archived_at IS NULL OR EXISTS (
          SELECT 1 FROM attention_items a
          WHERE a.thread_id = t.thread_id AND a.resolved_at IS NULL
        ))
      ORDER BY project, position
    `;
    const attention = yield* listItems(sql);
    const items = Map.groupBy(attention, (item) => item.threadId);
    const attaches = new Map((yield* phases.snapshots).map((s) => [Phase.facts(s).threadId, s]));
    const waits = Map.groupBy(
      yield* sql<WaitRow>`
      SELECT * FROM waits WHERE ended_at IS NULL ORDER BY started_at, rowid
    `,
      (wait) => wait.thread_id,
    );
    const served = Map.groupBy(
      yield* sql<
        Requests.RequestRow & {
          readonly project: string | null;
          readonly name: string | null;
        }
      >`
      SELECT r.*, t.project, t.name FROM requests r
      JOIN messages m ON m.request_id = r.request_id AND m.request_part = 'request'
      LEFT JOIN threads t ON t.thread_id = r.requester
      WHERE r.state = 'open' AND m.status IN ('delivered', 'delivering')
      ORDER BY r.rowid
    `,
      (request) => request.responder,
    );
    const pulls = yield* pullRequestsByThread(
      sql,
      rows.map((r) => r.thread_id),
    );
    const threads = rows.map((row) => {
      const id = row.thread_id;
      const attached = attaches.get(id);
      const open = items.get(id) ?? [];
      const request = served.get(id)?.[0];
      const { pullRequests, link } = pulls(id);
      return toView(row, settings, {
        mode: attached ? "attached" : "headless",
        attach: attached
          ? { status: Phase.shownStatus(attached), block: Phase.facts(attached).block }
          : null,
        turnState: row.turn_state,
        blockedOnApproval: row.turn_state === "blocked-on-approval",
        inboxCount: row.inbox_count,
        heldCount: row.held_count,
        servedRequest: request ? servedView(request, row) : null,
        attentionCount: open.length,
        attentionKinds: [...new Set(open.map((item) => item.kind))].sort(),
        wakeBudgetLeft: Math.max(0, settings.wakeBudget - row.spent),
        waits: (waits.get(id) ?? []).map(waitView),
        pullRequests,
        pullRequestLink: link,
      });
    });
    return { threads, attention } satisfies Fleet<ThreadView>;
  });

  // The sequence and every row come from one read transaction. Slow subscribers can
  // skip ahead, but never overwrite a new snapshot with an older notification.
  const settingsNow = Config.settingsReader(options.configDir);
  const gate = yield* Semaphore.make(1);
  const snapshots = new Map<
    boolean,
    { sequence: number; budget: number; fleet: Fleet<ThreadView> }
  >();
  const sharedFleet = Effect.fn("ThreadsModule.sharedFleet")(function* (
    settings: Config.DaemonSettings,
    archived: boolean,
  ) {
    const [{ sequence } = { sequence: 0 }] = yield* sql<{ sequence: number }>`
      SELECT COALESCE(MAX(sequence), 0) AS sequence FROM events
    `;
    const previous = snapshots.get(archived);
    if (previous?.sequence === sequence && previous.budget === settings.wakeBudget)
      return previous.fleet;
    const fleet = yield* fleetOf(settings, { archived });
    snapshots.set(archived, { sequence, budget: settings.wakeBudget, fleet });
    return fleet;
  });

  const threadById = (threadId: string) => readThread(sql, threadId);

  const liveThreads = sql<ThreadRow>`SELECT * FROM threads WHERE archived_at IS NULL`;

  const liveInProject = (project: string) =>
    sql<ThreadRow>`SELECT * FROM threads WHERE archived_at IS NULL AND project = ${project}`;

  const knownProjects = (config: Config.LoadedConfig) =>
    sql<Pick<ThreadRow, "project">>`
      SELECT DISTINCT project FROM threads WHERE project != ${NO_PROJECT}
    `.pipe(
      Effect.map((rows) => [
        ...new Set([
          ...config.projects.map((project) => project.name),
          ...config.projectProblems.map((problem) => problem.project),
          ...rows.map((row) => row.project),
        ]),
      ]),
    );

  const unknownProject = (config: Config.LoadedConfig, name: string) =>
    knownProjects(config).pipe(
      Effect.flatMap((known) =>
        reject(
          `No project named "${name}". Declare it in ${options.configDir}/projects/${name}.toml.${suggestionSuffix(didYouMean(name, known))}`,
        ),
      ),
    );

  /**
   * The project a command applies to: `--project`, else the one whose directory holds the
   * client's cwd. A name with only Threads and no config is still a scope for reads.
   */
  const currentProjectName = Effect.fn("ThreadsModule.currentProjectName")(function* (
    config: Config.LoadedConfig,
    where: Where,
  ) {
    if (where.project !== undefined) {
      if (where.project === NO_PROJECT) return NO_PROJECT;
      const known = yield* knownProjects(config);
      if (!known.includes(where.project)) return yield* unknownProject(config, where.project);
      return where.project;
    }
    if (where.cwd === undefined) return undefined;
    return Config.projectNameAt(config, where.cwd);
  });

  /**
   * Where a new Thread goes: `--project`, else the project whose directory holds the cwd, which
   * must be declared and valid. Outside every project's directories, none (ADR-0016), which
   * `--project ~` cannot choose.
   */
  const homeForNewThread = Effect.fn("ThreadsModule.homeForNewThread")(function* (
    config: Config.LoadedConfig,
    where: Where,
  ) {
    if (where.project === NO_PROJECT) {
      return yield* reject(
        "A Thread outside any project is made by running Regent outside every project's directories, so --project ~ cannot choose it.",
      );
    }
    const name =
      where.project ??
      (where.cwd === undefined ? undefined : Config.projectNameAt(config, where.cwd));
    if (name !== undefined) {
      const found = config.projects.find((project) => project.name === name);
      if (found !== undefined) {
        return { name, project: found, directory: found.root } satisfies Home;
      }
      const problem = config.projectProblems.find((disabled) => disabled.project === name);
      if (problem !== undefined) {
        return yield* reject(
          `Project "${name}" is disabled by an invalid config file. ${Config.formatProblem(problem)}`,
        );
      }
      return yield* unknownProject(config, name);
    }
    if (where.cwd === undefined) return yield* reject("Name a project with --project.");
    const directory = Config.realDirectory(where.cwd);
    if (directory === undefined) {
      return yield* reject(
        `${where.cwd} is not an existing directory, so no Thread can run there.`,
      );
    }
    return noProjectHome(directory);
  });

  /** A Thread's Home: its project's, or, outside any project, its own directory. */
  const homeOfThread = (config: Config.LoadedConfig, parent: Pick<ThreadRow, "project" | "cwd">) =>
    parent.project === NO_PROJECT
      ? Effect.succeed(noProjectHome(parent.cwd))
      : homeForNewThread(config, { project: parent.project });

  /**
   * Resolves `ref` as an exact id, then `project:name`, then `name` in the current project
   * (#1, "Thread record"; #750). Names match live Threads only; ids match archived ones too.
   * A miss fails with near names for the message; it never resolves to one. `:name` names a
   * Thread outside any project, and a caller outside any project finds a bare name there first
   * (ADR-0016). The old `~/name` form is refused, and a missed bare name `project/name` whose
   * first part is a project names the new form.
   */
  const resolve = Effect.fn("ThreadsModule.resolve")(function* (
    config: Config.LoadedConfig,
    input: Where & { readonly ref: string },
  ) {
    const { ref } = input;
    if (isThreadId(ref)) {
      const row = yield* threadById(ref.toLowerCase());
      if (row === undefined) return yield* reject(`No Thread has id ${ref}.`);
      return row;
    }
    const address = parseAddress(ref);
    if ("problem" in address) return yield* reject(address.problem);
    if (address.project !== undefined) {
      const { project, name } = address;
      if (project !== NO_PROJECT) {
        const known = yield* knownProjects(config);
        if (!known.includes(project)) return yield* unknownProject(config, project);
      }
      const rows = yield* liveInProject(project);
      const row = rows.find((candidate) => candidate.name === name);
      if (row !== undefined) return row;
      return yield* reject(
        `No live Thread named "${name}" ${inProject(project)}.${suggestionSuffix(
          didYouMean(ref, rows.map(qualifiedName)),
        )}`,
      );
    }
    // `project/name` was the address form before #750: name the new one when it misses.
    const oldForm = Effect.gen(function* () {
      const slash = ref.indexOf("/");
      if (slash === -1) return "";
      const project = ref.slice(0, slash);
      const known = yield* knownProjects(config);
      return known.includes(project)
        ? ` If you meant Thread "${ref.slice(slash + 1)}" in project "${project}", address it as ${project}:${ref.slice(slash + 1)}. ${ADDRESS_SYNTAX}`
        : "";
    });
    const current = yield* currentProjectName(config, input);
    if (current !== undefined && current !== NO_PROJECT) {
      const rows = yield* liveInProject(current);
      const row = rows.find((candidate) => candidate.name === ref);
      if (row !== undefined) return row;
      return yield* reject(
        `No live Thread named "${ref}" in project "${current}".${suggestionSuffix(
          didYouMean(
            ref,
            rows.map((candidate) => candidate.name),
          ),
        )}${yield* oldForm}`,
      );
    }
    const rows = yield* liveThreads;
    const outside = rows.find(
      (candidate) => candidate.project === NO_PROJECT && candidate.name === ref,
    );
    if (outside !== undefined) return outside;
    const matches = rows.filter((candidate) => candidate.name === ref);
    if (matches.length === 1) return matches[0]!;
    if (matches.length > 1) {
      return yield* reject(ambiguousNameReason(ref, matches.map(qualifiedName)));
    }
    return yield* reject(
      `No live Thread named "${ref}" anywhere.${suggestionSuffix(
        didYouMean(
          ref,
          rows.flatMap((candidate) => [candidate.name, qualifiedName(candidate)]),
        ),
      )}${yield* oldForm}`,
    );
  });

  const nameTaken = (project: string, name: string) =>
    reject(
      `${project === NO_PROJECT ? `A live Thread outside any project is already named "${name}"` : `Project "${project}" already has a live Thread named "${name}"`}. Pick another name, or rename or archive that Thread first.`,
    );

  /** The Thread the credentials prove, with its record: the creator of what it creates. */
  const callerOf = Effect.fn("ThreadsModule.callerOf")(function* (from: AgentCredentials) {
    const agent = yield* authenticateAgent(sql, from);
    return (yield* threadById(agent.thread_id))!;
  });

  /** The Thread's ancestors, nearest first. */
  const ancestorsOf = Effect.fn("ThreadsModule.ancestorsOf")(function* (threadId: string) {
    const rows = yield* sql<Pick<ThreadRow, "thread_id">>`
      WITH RECURSIVE up(thread_id, parent, depth) AS (
        SELECT thread_id, parent, 0 FROM threads WHERE thread_id = ${threadId}
        UNION ALL
        SELECT t.thread_id, t.parent, up.depth + 1 FROM threads t JOIN up ON t.thread_id = up.parent
        WHERE up.depth < 64
      )
      SELECT thread_id FROM up WHERE depth > 0 ORDER BY depth
    `;
    return rows.map((row) => row.thread_id);
  });

  /** The live Thread a create or a move names as the parent. */
  const parentRow = Effect.fn("ThreadsModule.parentRow")(function* (id: string) {
    const row = yield* threadById(id);
    if (row === undefined) {
      return yield* reject(`No Thread has id ${id}, so it cannot be a parent.`);
    }
    if (isArchived(row)) {
      return yield* reject(`${qualifiedName(row)} is archived, so it cannot be a parent.`);
    }
    return row;
  });

  /**
   * The names of the Threads that count against `threadId`'s `max_live_children`, one that has
   * replied too. A child with no parent counts against the agent that created it (#771). `except` is a Thread about to move, which its move counts itself.
   */
  const countedChildren = (threadId: string, except = "") =>
    sql<Pick<ThreadRow, "name">>`
      SELECT name FROM threads
      WHERE (parent = ${threadId} OR (parent IS NULL AND creator = ${threadId}))
        AND archived_at IS NULL AND thread_id <> ${except}
    `.pipe(Effect.map((rows) => rows.map((row) => row.name)));

  /**
   * A Thread's new parent (#850, ADR-0024); undefined when it is there already. `row` is the
   * Thread as the command leaves it otherwise. The command holds both parents' `parentLocks`.
   */
  const planMove = Effect.fn("ThreadsModule.planMove")(function* (input: {
    readonly sent: Pick<Command, "commandId" | "hook" | "unidentifiedAgent">;
    readonly caller: ThreadRow | undefined;
    readonly row: ThreadRow;
    readonly to: string | null;
    readonly config: Config.LoadedConfig;
    readonly settings: Config.DaemonSettings;
  }) {
    const { sent, caller, row, to } = input;
    if (to === row.parent) return undefined;
    const named = qualifiedName(row);
    const from = row.parent === null ? undefined : yield* threadById(row.parent);
    const parent = to === null ? undefined : yield* parentRow(to);
    if (parent !== undefined) {
      const into = qualifiedName(parent);
      if (parent.thread_id === row.thread_id) {
        return yield* reject(`${named} cannot be its own parent.`);
      }
      const below = yield* liveDescendants(sql, row.thread_id);
      if (below.some((thread) => thread.thread_id === parent.thread_id)) {
        return yield* reject(`${into} is below ${named}, so it cannot be its parent.`);
      }
      if (parent.project !== row.project) {
        return yield* reject(
          `${into} is ${inProject(parent.project)}, and ${named} is ${inProject(row.project)}. A child belongs to its parent's project, and a move keeps the Thread's own.`,
        );
      }
      // The user is unlimited, as in a create.
      if (caller !== undefined || sent.hook !== undefined) {
        const home = yield* homeOfThread(input.config, parent);
        const limits = { ...input.settings.limits, ...home.project?.limits };
        // Each descendant comes before its parent, so the reverse meets every parent first.
        const levels = new Map([[row.thread_id, 0]]);
        for (const thread of below.toReversed()) {
          levels.set(thread.thread_id, levels.get(thread.parent!)! + 1);
        }
        const depth =
          (yield* ancestorsOf(parent.thread_id)).length + 1 + Math.max(...levels.values());
        if (depth > limits.maxChildDepth) {
          return yield* reject(
            `max_child_depth (${limits.maxChildDepth}) refuses this move: ${below.length === 0 ? named : `the deepest Thread below ${named}`} would sit ${depth} levels below a Thread with no parent. Name a parent higher up, or none.`,
          );
        }
        const live = yield* countedChildren(parent.thread_id, row.thread_id);
        if (live.length + 1 > limits.maxLiveChildren) {
          return yield* reject(
            `max_live_children (${limits.maxLiveChildren}) refuses this move: ${into} already has ${live.length} live ${live.length === 1 ? "child" : "children"} (${live.join(", ")}). ${MAKE_ROOM}`,
          );
        }
      }
    }
    const who =
      caller !== undefined
        ? threadLabel(caller)
        : sent.hook !== undefined
          ? `Hook "${sent.hook.name}"`
          : sent.unidentifiedAgent === true
            ? "An agent"
            : "The human";
    const notice = (to: ThreadRow, text: string): ReadonlyArray<NewEvent> =>
      !isLive(to) || to.thread_id === caller?.thread_id
        ? []
        : [
            {
              threadId: to.thread_id,
              ...Inbox.quiet({
                messageId: `notice:${sent.commandId}:${to.thread_id}`,
                sender: Decisions.REGENT_SENDER,
                senderName: Decisions.REGENT_SENDER,
                body: `[regent: ${who} ${text} Open Requests keep their recipients. Nothing is needed from you.]`,
              }),
            },
          ];
    const seen = (thread: ThreadRow) => `"${nameSeenFrom(thread, row.project)}"`;
    const asMoved = (thread: ThreadRow | undefined) =>
      thread === undefined ? null : { id: thread.thread_id, thread: qualifiedName(thread) };
    return {
      events: [
        newEvent(ThreadMoved, { parent: to, by: actorOf(sent, caller) }),
        ...(from === undefined
          ? []
          : notice(
              from,
              `moved your child ${seen(row)} ${parent === undefined ? "out from under you" : `under ${seen(parent)}`}, so you are no longer its parent.`,
            )),
        ...(parent === undefined
          ? []
          : notice(
              parent,
              `moved ${seen(row)} under you${from === undefined ? "" : ` from ${seen(from)}`}, so you are its parent now.`,
            )),
      ],
      moved: { from: asMoved(from), to: asMoved(parent) } satisfies ThreadMove,
    };
  });

  /** The children of a parent, or a project's Threads with none, archived ones too, in order. */
  const siblingsIn = (project: string, parent: string | null) =>
    sql<Pick<ThreadRow, "thread_id" | "position">>`
      SELECT thread_id, position FROM threads
      WHERE project = ${project} AND parent IS ${parent} ORDER BY position
    `;

  /** A Thread's new place among `parent`'s children; undefined when it is there already. */
  const planPlace = Effect.fn("ThreadsModule.planPlace")(function* (input: {
    readonly sent: Pick<Command, "commandId" | "hook" | "unidentifiedAgent">;
    readonly caller: ThreadRow | undefined;
    readonly row: ThreadRow;
    readonly parent: string | null;
    readonly place: ThreadPlace;
  }) {
    const { row, parent, place } = input;
    const named = qualifiedName(row);
    const sibling = yield* threadById(place.sibling);
    if (sibling === undefined) return yield* reject(`No Thread has id ${place.sibling}.`);
    const beside = qualifiedName(sibling);
    if (sibling.thread_id === row.thread_id) {
      return yield* reject(`${named} cannot be placed ${place.side} itself.`);
    }
    if (isArchived(sibling)) {
      return yield* reject(`${beside} is archived, so ${named} cannot be placed ${place.side} it.`);
    }
    if (sibling.project !== row.project || sibling.parent !== parent) {
      const above = parent === null ? undefined : yield* threadById(parent);
      return yield* reject(
        `${beside} is not ${above === undefined ? `a Thread with no parent ${inProject(row.project)}` : `a child of ${qualifiedName(above)}`}, so ${named} cannot be placed ${place.side} it there.`,
      );
    }
    if (row.parent === parent) {
      const order = (yield* siblingsIn(row.project, parent)).map((each) => each.thread_id);
      const gap = order.indexOf(row.thread_id) - order.indexOf(sibling.thread_id);
      if (gap === (place.side === "before" ? -1 : 1)) return undefined;
    }
    return {
      events: [newEvent(ThreadPlaced, { ...place, by: actorOf(input.sent, input.caller) })],
      placed: { side: place.side, id: sibling.thread_id, thread: beside },
    };
  });

  /** The parents a `set` or `unarchive` reads or sends a notice: the old one and the named one. */
  const parentLocks = Effect.fn("ThreadsModule.parentLocks")(function* (
    threadId: string | undefined,
    to: string | null | undefined,
  ) {
    const row = threadId === undefined ? undefined : yield* threadById(threadId);
    return [row?.parent, to].filter((id) => typeof id === "string");
  });

  /**
   * A new Thread from a role, as `thread.create` makes it: resolve the
   * role for its creator (the caller, or the user), name it, and place it. A child shares its parent's
   * workspace.
   */
  const planThread = Effect.fn("ThreadsModule.planThread")(function* (input: {
    readonly settings: Config.DaemonSettings;
    readonly home: Home;
    readonly now: number;
    readonly roleName: string;
    /** What a default name starts with; the harness's name when undefined. */
    readonly nameStem: string | undefined;
    readonly name: string | undefined;
    /** The agent creating it; undefined for the user or a hook. */
    readonly caller: ThreadRow | undefined;
    /** The hook creating it (#187): its creator, and its cap unless the user caused its event. */
    readonly hook: HookPrincipal | undefined;
    /** Sent from an agent's shell that cannot show its Thread (#773): its creator is recorded so. */
    readonly unidentifiedAgent: true | undefined;
    readonly overrides: RoleOverrides;
    readonly parent: ThreadRow | undefined;
    /** Names this command gives other new Threads, which a default name must skip. */
    readonly reserved?: ReadonlySet<string>;
  }) {
    const { home, caller, parent, hook } = input;
    // Under another parent (#226) or in another project (#233), no project counting as one more
    // (ADR-0016), the defaults are the project's, as for the user. No agent is capped (ADR-0020).
    const elsewhere =
      caller !== undefined &&
      ((parent !== undefined && parent.thread_id !== caller.thread_id) ||
        caller.project !== home.name);
    const creator: RoleCreator =
      caller !== undefined
        ? elsewhere
          ? "human"
          : {
              harness: caller.harness,
              model: caller.model,
              effort: caller.effort,
              permissionMode: caller.permission_mode,
            }
        : hook?.cap !== undefined
          ? { hook: hook.name, permissionMode: hook.cap }
          : "human";
    const resolved = resolveRole({
      configDir: options.configDir,
      project: home.project,
      harnesses,
      name: input.roleName,
      creator,
      overrides: input.overrides,
    });
    if ("refused" in resolved) return yield* reject(resolved.refused);
    const { role } = resolved;
    const { harness, model, effort, permissionMode } = role;
    const live = yield* liveInProject(home.name);
    const taken = new Set(live.map((row) => row.name));
    let name = input.name;
    const reserved = input.reserved ?? new Set<string>();
    let generated: { readonly stem: string; readonly counter: number } | undefined;
    if (name === undefined) {
      // The role's name plus the lowest free counter (#44, story 88). With no role named,
      // the harness's, as before roles.
      const stem = input.nameStem ?? harness;
      let counter = 1;
      while (taken.has(`${stem}-${counter}`) || reserved.has(`${stem}-${counter}`)) counter++;
      name = `${stem}-${counter}`;
      generated = { stem, counter };
    } else {
      const problem = nameProblem(name);
      if (problem !== undefined) return yield* reject(problem);
      if (taken.has(name)) return yield* nameTaken(home.name, name);
    }
    const created = {
      threadId: SecureRandom.uuidV4Unsafe(),
      project: home.name,
      name,
      harness,
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { effort }),
      permissionMode,
      // A child works in its parent's workspace (a shared workspace, #44, story 108).
      cwd: parent?.cwd ?? home.directory,
      role: role.name,
      ...(role.layout === undefined ? {} : { layout: role.layout }),
      ...(Object.keys(role.launch).length === 0 ? {} : { launch: role.launch }),
      ...(role.instructions === undefined ? {} : { instructions: role.instructions }),
      creator: actorOf(
        {
          ...(hook === undefined ? {} : { hook }),
          ...(input.unidentifiedAgent === true ? { unidentifiedAgent: true } : {}),
        },
        caller,
      ),
      ...(parent === undefined ? {} : { parent: parent.thread_id }),
      workspaceProvider: "shared",
      // A shared child's own children start from its parent's checkouts.
      ...(parent?.workspace_checkouts == null
        ? {}
        : { workspaceCheckouts: decodeCheckouts(parent.workspace_checkouts) }),
    };
    const row: ViewedRow = {
      thread_id: created.threadId,
      project: created.project,
      name: created.name,
      harness: created.harness,
      model: created.model ?? null,
      effort: created.effort ?? null,
      permission_mode: created.permissionMode,
      cwd: created.cwd,
      role: created.role,
      layout: layoutJson(created.layout),
      parent: parent?.thread_id ?? null,
      creator: created.creator,
      workspace_provider: "shared",
      workspace_branch: null,
      workspace_state: null,
      workspace_reason: null,
      created_at: input.now,
      archived_at: null,
      pending_swap: null,
      swapped_from: null,
    };
    return {
      created,
      generated,
      /** Names another Thread here has, or this command gives another new Thread. */
      nameTaken: (candidate: string) => taken.has(candidate) || reserved.has(candidate),
      isolation: role.isolation,
      reply: role.reply,
      attach: role.attach,
      result: {
        ...toView(row, input.settings),
        ...(role.steppedDownFrom === undefined ? {} : { steppedDownFrom: role.steppedDownFrom }),
      } satisfies CreatedThread,
    };
  });

  /**
   * What keeps `archive --if-idle` from archiving these Threads (#174). Attachment counts only
   * when the archive may not close the TUI (#513). An attached Thread the human typed in since `humanTypedSince` counts
   * too (#566), whoever asks: an agent run with the human's environment reads as the human.
   */
  const busyWork = Effect.fn("ThreadsModule.busyWork")(function* (
    threads: ReadonlyArray<Pick<ThreadRow, "thread_id" | "project" | "name">>,
    attachedIsBusy: boolean,
    humanTypedSince?: number,
  ) {
    const busy: Array<ArchiveBusy> = [];
    const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
    for (const thread of threads) {
      const id = thread.thread_id;
      const name = qualifiedName(thread);
      const add = (kind: ArchiveBusy["kind"], what: string) =>
        busy.push({ id, thread: name, kind, reason: `${name} ${what}.` });
      const turnState = yield* readModel.turnState(id);
      if (turnState === "working") add("working", "is mid-turn");
      if (turnState === "blocked-on-approval") add("blocked-on-approval", "waits for an approval");
      // A Message being delivered is the running turn's, and a quiet one never needs a turn.
      const waiting = (yield* readModel.inbox(id)).filter(
        (m) => m.status !== "delivering" && !isQuiet(m),
      );
      if (waiting.length > 0) add("inbox", `has ${count(waiting.length, "undelivered Message")}`);
      const incoming = (yield* Requests.openIncoming(sql, id)).length;
      if (incoming > 0)
        add("incoming-requests", `has ${count(incoming, "open Request")} to answer`);
      const outgoing = (yield* Requests.openOutgoing(sql, id)).length;
      if (outgoing > 0)
        add("outgoing-requests", `waits on ${count(outgoing, "open Request")} it sent`);
      const snapshot = yield* phases.snapshot(id);
      const attached = snapshot === undefined ? undefined : Phase.facts(snapshot);
      if (attached !== undefined && attachedIsBusy) add("attached", "is attached");
      else if (attached !== undefined && humanTypedSince !== undefined) {
        // A turn the human started in this TUI, and that was running since `humanTypedSince`.
        const typed = yield* sql`
          SELECT 1 FROM turns
          WHERE thread_id = ${id} AND origin = 'human' AND started_at >= ${attached.createdAt}
            AND COALESCE(ended_at, started_at) >= ${humanTypedSince}
          LIMIT 1
        `;
        if (typed.length > 0) {
          add(
            "in-use",
            `is attached, and a turn the human typed in its TUI ran in the last ${RECENT_HUMAN_PROMPT_MS / 60_000} minutes`,
          );
        }
      }
    }
    return busy;
  });

  /**
   * What `regent rename` does with an isolated Thread's branch (#780): renames it with the Thread
   * when the branch is its name, Regent made it, and no repo has it tracking an upstream; else
   * keeps it, and says why. Refused when the new name is taken as a branch. Undefined when the
   * Thread has no branch of its own.
   */
  const branchRename = Effect.fn("ThreadsModule.branchRename")(function* (
    row: ThreadRow,
    to: string,
  ) {
    const from = row.workspace_branch;
    if (from === null || row.workspace_provider === null || row.workspace_provider === "shared") {
      return undefined;
    }
    const kept = (reason: string) => ({ renamed: false as const, name: from, reason });
    if (from !== row.name) {
      return kept(`It keeps branch ${from}, which is not its name.`);
    }
    if (row.workspace_branch_made !== 1) {
      return kept(`It keeps branch ${from}, which Regent checked out rather than made.`);
    }
    if (row.workspace_state === "creating") {
      return yield* reject(
        `${qualifiedName(row)}'s workspace is being made on branch ${from}. Rename it once that ends.`,
      );
    }
    const checkouts =
      row.workspace_checkouts === null ? [] : decodeCheckouts(row.workspace_checkouts);
    const repos = checkouts.map((checkout) => checkout.repo);
    const tracking = reposWithUpstream(repos, from);
    if (tracking.length > 0) {
      return kept(
        `It keeps branch ${from}, which tracks an upstream in ${tracking.join(", ")}: rename that branch yourself.`,
      );
    }
    const problem = branchRenameProblem(repos, from, to);
    if (problem !== undefined) {
      return yield* reject(
        `${problem} ${qualifiedName(row)}'s branch takes its name, so pick another name.`,
      );
    }
    const claimed = yield* sql<Pick<ThreadRow, "name" | "project">>`
      SELECT name, project FROM threads
      WHERE workspace_branch = ${to} AND project = ${row.project} AND thread_id <> ${row.thread_id}
        AND (archived_at IS NULL OR workspace_state IN ('creating', 'ready', 'removing', 'kept'))
    `;
    if (claimed[0] !== undefined) {
      return yield* reject(
        `Branch ${to} is ${qualifiedName(claimed[0])}'s workspace branch. ${qualifiedName(row)}'s branch takes its name, so pick another name.`,
      );
    }
    return { renamed: true as const, from, to, repos };
  });

  type Planned = Effect.Success<ReturnType<typeof planThread>>;

  /** A child whose role asked for an isolated workspace, left in the shared one, and why. */
  const stillShared = (planned: Planned, note: string) => ({
    created: planned.created,
    result: planned.result,
    effect: undefined,
    workspace: {
      path: planned.created.cwd,
      isolation: "shared",
      provider: "shared",
      branch: null,
      state: "ready",
      note,
    } satisfies ChildWorkspace,
  });

  /**
   * Why a Thread cannot get the branch it asked for (#750): a name git refuses, or a Thread that
   * shares a directory, which has no workspace branch of its own. Undefined when it can.
   */
  const branchRefusal = (
    branch: string | undefined,
    planned: Planned,
    project: Config.Project | undefined,
  ): string | undefined => {
    if (branch === undefined) return undefined;
    const problem = branchProblem(branch);
    if (problem !== undefined) return problem;
    if (project === undefined) {
      return `${NO_PROVIDER}, so it has no branch of its own. Leave branch out.`;
    }
    if (planned.isolation !== "isolated") {
      return `A Thread with shared isolation works on its parent's branch, so branch ${branch} is for an isolated one. Ask for isolation isolated, or leave branch out.`;
    }
    return undefined;
  };

  /**
   * An isolated workspace for a planned child (#44, "workspace providers"): the project's
   * provider, a free branch, and each repo's start commit, read now; the workspace itself is made
   * by an effect (`workspaces.ts`). A `shared` provider leaves the child in the shared workspace.
   */
  const planIsolated = Effect.fn("ThreadsModule.planIsolated")(function* (input: {
    readonly project: Config.Project;
    readonly caller: ThreadRow | undefined;
    readonly planned: Planned;
    /** Branches this command plans for other new Threads. */
    readonly claimedBranches?: ReadonlyArray<string>;
    /** The branch asked for, when not the Thread's name (#750). */
    readonly branch?: string | undefined;
  }) {
    const { project, caller, planned } = input;
    const resolved = resolveWorkspaceSettings(project);
    if ("problem" in resolved) {
      return yield* reject(
        `Cannot create an isolated workspace. Invalid config. ${resolved.problem}`,
      );
    }
    const settings = resolved.settings;
    if (settings.provider === "shared") {
      if (input.branch !== undefined) {
        return yield* reject(
          `Project ${project.name} uses workspace_provider = "shared", so a Thread works on the project's own branch, and branch ${input.branch} cannot be checked out for it.`,
        );
      }
      return stillShared(
        planned,
        `Project ${project.name} uses workspace_provider = "shared", so the child shares this workspace.`,
      );
    }
    // The creator's checkout of each repo: its HEAD is the base. The user's is the project's own.
    const creatorCheckouts =
      caller?.workspace_checkouts == null ? [] : decodeCheckouts(caller.workspace_checkouts);
    const claimed = yield* sql<{
      readonly workspace_branch: NonNullable<ThreadRow["workspace_branch"]>;
    }>`
      SELECT workspace_branch FROM threads
      WHERE workspace_branch IS NOT NULL
        AND (archived_at IS NULL OR workspace_state IN ('creating', 'ready', 'removing', 'kept'))
    `;
    const { generated } = planned;
    const outcome = planWorkspace({
      project,
      settings,
      thread: planned.created.name,
      // A generated name moves to the next free counter, so `worker-1` becomes `worker-2`.
      ...(generated === undefined
        ? {}
        : { nameAt: (attempt: number) => `${generated.stem}-${generated.counter + attempt - 1}` }),
      takenNames: planned.nameTaken,
      branch: input.branch,
      creatorCheckouts: project.repos.map(
        (repo) => creatorCheckouts.find((checkout) => checkout.repo === repo)?.path ?? repo,
      ),
      claimedBranches: [
        ...claimed.map((row) => row.workspace_branch),
        ...(input.claimedBranches ?? []),
      ],
    });
    if ("problem" in outcome) {
      return yield* reject(`Cannot create an isolated workspace. ${outcome.problem}`);
    }
    const { plan } = outcome;
    // A branch taken already suffixes the Thread's name as well (#780): the two stay equal.
    const name = plan.thread;
    const created = {
      ...planned.created,
      name,
      cwd: plan.suggestedPath,
      workspaceProvider: plan.provider,
      workspaceBranch: plan.branch,
      ...(plan.branchExists === true ? {} : { workspaceBranchMade: true }),
      workspaceState: "creating" as const,
    };
    const from =
      settings.base === undefined
        ? `${caller === undefined ? "the project's" : "your workspace's"} HEAD commit (${plan.bases.map((sha) => sha.slice(0, 12)).join(", ")})`
        : `${settings.base} (${plan.bases.map((sha) => sha.slice(0, 12)).join(", ")})`;
    const note =
      plan.adopted === true
        ? `It works in the existing worktree at ${plan.suggestedPath}, on branch ${plan.branch}.`
        : plan.branchExists === true
          ? `It checks out the existing branch ${plan.branch}.`
          : `Its branch ${plan.branch} starts from ${from}. Uncommitted edits stay out of it.${
              name === planned.created.name
                ? ""
                : ` Branch ${planned.created.name} was taken, so the Thread is named ${name}, as its branch is.`
            }`;
    return {
      created,
      result: {
        ...planned.result,
        name,
        cwd: plan.suggestedPath,
        workspace: {
          path: plan.suggestedPath,
          provider: plan.provider,
          branch: plan.branch,
          state: "creating",
          reason: null,
        },
      } satisfies CreatedThread,
      effect: startEffect(planned.created.threadId, plan),
      workspace: {
        path: plan.suggestedPath,
        isolation: "isolated",
        provider: plan.provider,
        branch: plan.branch,
        state: "creating",
        note,
      } satisfies ChildWorkspace,
    };
  });

  return {
    name: "threads",
    commands: {
      [THREAD_CREATE]: command(
        ThreadCreate,
        ({ threadId, payload, hook, unidentifiedAgent }, { now }) =>
          Effect.gen(function* () {
            const { config, settings } = yield* loadValidConfig;
            // A create runs under its parent's lock: an agent's own, or the Thread it names
            // (#226); the user's or a hook's with no parent, daemon-wide. A target's own parent
            // is locked too (#773).
            const caller = payload.from === undefined ? undefined : yield* callerOf(payload.from);
            // A child with no parent, whoever asks (#771): its command is addressed to no Thread.
            const noParent = payload.noParent === true;
            if (noParent && threadId !== undefined) {
              return yield* reject("A create with no parent is addressed to no Thread.");
            }
            if (caller !== undefined && threadId === undefined && !noParent) {
              return yield* reject("An agent's create is addressed to its parent's Thread.");
            }
            // Looked up only when a target takes it (#777), so a missing one blocks nothing.
            let callParentRow: ThreadRow | undefined;
            const callParent = Effect.fn("ThreadsModule.callParent")(function* () {
              if (threadId === undefined) return undefined;
              callParentRow ??= yield* parentRow(threadId);
              return callParentRow;
            });
            const targets = createTargets(payload);
            if ("refused" in targets) return yield* reject(targets.refused);
            // A list of one is a single-target create (#144, story 7): no batch.
            const batched = targets.list.length > 1;
            // Several targets wake their sender once, when all have ended, unless it asks for each.
            const wake = payload.wake ?? "all";
            /**
             * Where a Thread with no parent sits: an agent's in its creator's project (#771), or
             * beside its creator outside any, unless the call names another.
             */
            const homeWithoutParent = () =>
              caller !== undefined && payload.project === undefined
                ? homeOfThread(config, caller)
                : homeForNewThread(config, payload);
            /**
             * Where a child with this parent sits (#773): each target's parent, the call's by
             * default, places it, limits it, and is its requester.
             */
            const placementOf = Effect.fn("ThreadsModule.placementOf")(function* (
              parent: ThreadRow | undefined,
            ) {
              // An agent naming another Thread as parent (#226). The parent is the child's
              // requester and its limits apply; the caller is only the creator, whose defaults the
              // child does not take, and the parent gets a quiet notice of who created it (#227).
              const underParent =
                caller !== undefined &&
                parent !== undefined &&
                parent.thread_id !== caller.thread_id
                  ? parent
                  : undefined;
              // A child belongs to its parent's project (#44, story 16), whichever project its
              // caller is in (#226), or to none, beside its parent (ADR-0016). With no parent, an
              // agent's child still belongs to its creator's project (#771), unless the call names one.
              // An agent's create parents the Thread by default (#830), which puts it in the
              // agent's project: a project named for it must be that one, or the call must say
              // where the child sits.
              if (
                caller !== undefined &&
                parent?.thread_id === caller.thread_id &&
                payload.project !== undefined &&
                payload.project !== parent.project
              ) {
                return yield* reject(
                  `A child is created in its parent's project, and its parent, you, is ${parent.project === NO_PROJECT ? "outside any project" : `in project ${parent.project}`}. To create a Thread in ${payload.project === NO_PROJECT ? "no project" : `project ${payload.project}`}, give it no parent (--no-parent, or parent null), or a parent there.`,
                );
              }
              const home =
                parent !== undefined
                  ? yield* homeOfThread(config, parent)
                  : yield* homeWithoutParent();
              // An agent's create counts against its parent: itself, or the Thread it names
              // (#226), or with no parent against the agent itself (#771). A hook's counts against
              // the parent it names, as if that parent had created it (#187). The user's, and a
              // hook's with no parent, are unlimited.
              const limited =
                caller === undefined
                  ? hook === undefined
                    ? undefined
                    : parent
                  : (parent ?? caller);
              // The limits are those of the Thread counted against, in its own project: an agent's
              // child with no parent is checked against the agent's, whatever project it is
              // created in (#773).
              const limitsHome =
                limited === undefined || limited === parent
                  ? home
                  : yield* homeOfThread(config, limited);
              const limits = { ...settings.limits, ...limitsHome.project?.limits };
              const namedParent =
                limited === undefined || limited.thread_id === caller?.thread_id
                  ? undefined
                  : qualifiedName(limited);
              if (limited !== undefined) {
                const depth = (yield* ancestorsOf(limited.thread_id)).length + 1;
                if (depth > limits.maxChildDepth) {
                  return yield* reject(
                    `max_child_depth (${limits.maxChildDepth}) refuses this create: the child would sit ${depth} levels below a Thread with no parent. ${namedParent === undefined ? "Do the work yourself, or ask the human." : caller === undefined ? "Name a parent higher up, or none." : "Name a parent higher up, or leave parent out."}`,
                  );
                }
              }
              return { parent, underParent, home, limited, limits, namedParent };
            });
            type Placement = Effect.Success<ReturnType<typeof placementOf>>;
            const placements = new Map<string, Placement>();
            const placed = Effect.fn("ThreadsModule.placed")(function* (
              parent: ThreadRow | undefined,
            ) {
              const key = parent?.thread_id ?? "";
              const known = placements.get(key);
              if (known !== undefined) return known;
              const placement = yield* placementOf(parent);
              placements.set(key, placement);
              return placement;
            });
            // A target whose role sets no parent has none, unless it or the call names one (#852).
            // The role is read where the Thread would be created without a parent.
            const roleHome =
              caller !== undefined &&
              payload.parentDefaulted === true &&
              targets.list.some((target) => target.parent === undefined)
                ? // Its own project named is its home, even `~`, which only its children may name.
                  payload.project === caller.project
                  ? yield* homeOfThread(config, caller)
                  : yield* homeWithoutParent()
                : undefined;
            /** Each target's own parent: an id, null for none, or undefined for the call's. */
            const targetParents = targets.list.map((target) =>
              target.parent === undefined &&
              roleHome !== undefined &&
              defaultParentOf(
                { configDir: options.configDir, project: roleHome.project, harnesses },
                target.role,
              ) === "none"
                ? null
                : target.parent,
            );
            const usesCallParent = targetParents.includes(undefined);
            // The call's own placement is checked first, when any target takes it.
            if (usesCallParent) yield* placed(yield* callParent());
            /** A batch's refusal names the target it is about. */
            const relabel = (index: number, name: string | undefined) => (error: CommandRejected) =>
              reject(`${targetLabel(index, name)}: ${error.reason}`);
            // Every target is checked before anything is created: one refusal refuses the call.
            // Each is placed first, so its name is reserved in its own project (#777).
            const targetPlacements: Array<Placement> = [];
            for (const [index, target] of targets.list.entries()) {
              targetPlacements.push(
                yield* Effect.gen(function* () {
                  const parent = targetParents[index];
                  if (parent === undefined) return yield* placed(yield* callParent());
                  return yield* placed(parent === null ? undefined : yield* parentRow(parent));
                }).pipe(
                  batched
                    ? Effect.catchTags({ CommandRejected: relabel(index, target.name) })
                    : (effect) => effect,
                ),
              );
            }
            // Names and branches are unique per project: two targets may share one only in
            // different projects.
            const claimsIn = new Map<
              string,
              {
                readonly names: Set<string>;
                readonly firstNamed: Map<string, number>;
                readonly branches: Array<string>;
              }
            >();
            const claimsFor = (project: string) => {
              let claims = claimsIn.get(project);
              if (claims === undefined) {
                claims = { names: new Set(), firstNamed: new Map(), branches: [] };
                claimsIn.set(project, claims);
              }
              return claims;
            };
            for (const [index, target] of targets.list.entries()) {
              if (target.name === undefined) continue;
              const { names, firstNamed } = claimsFor(targetPlacements[index]!.home.name);
              const first = firstNamed.get(target.name);
              if (first !== undefined) {
                return yield* reject(
                  `${targetLabel(first, target.name)} and ${targetLabel(index, target.name)} share a name. Give each child its own.`,
                );
              }
              firstNamed.set(target.name, index);
              names.add(target.name);
            }
            const plans: Array<{
              readonly task: string | undefined;
              readonly summary: string | undefined;
              readonly reply: ReadonlyArray<ReplyTo> | undefined;
              readonly placement: Placement;
              readonly planned: Planned;
              readonly isolated: Effect.Success<ReturnType<typeof planIsolated>> | undefined;
            }> = [];
            for (const [index, target] of targets.list.entries()) {
              const placement = targetPlacements[index]!;
              const { names: reserved, branches: claimedBranches } = claimsFor(placement.home.name);
              const plan = Effect.gen(function* () {
                const { parent, home, underParent } = placement;
                const roleName = target.role ?? home.project?.defaultRole ?? GENERAL_ROLE;
                const planned = yield* planThread({
                  settings,
                  home,
                  now,
                  roleName,
                  nameStem: roleName,
                  name: target.name,
                  caller,
                  hook,
                  unidentifiedAgent,
                  overrides: {
                    ...target.overrides,
                    isolation: target.isolation,
                    attach: target.attach,
                  },
                  parent,
                  reserved,
                });
                const harness = harnesses.get(planned.created.harness);
                if (harness === undefined) {
                  return yield* reject(`No harness named ${planned.created.harness}.`);
                }
                // A target whose own attach is false asked to stay headless (#833).
                if (payload.needsAttach === true && !planned.attach && target.attach !== false) {
                  return yield* reject(
                    `Role ${roleName} does not set attach = true, so the Thread has no TUI to open here or through a layout. Give attach too.`,
                  );
                }
                // Checked before anything is created, as the attach after it would refuse (#830).
                if (planned.attach && harness.attach === undefined) {
                  return yield* reject(
                    `Regent cannot attach ${planned.created.harness} Threads yet. Leave attach out, or give attach false.`,
                  );
                }
                // Its task waits for the attach, so the Thread is born in its TUI: a TUI that cannot
                // make the session would wait for a headless start that never comes (#363).
                if (
                  planned.attach &&
                  harness.attach?.style === "handoff" &&
                  harness.attach.newSessionRef === undefined
                ) {
                  return yield* reject(
                    `A ${planned.created.harness} TUI cannot start a session, so the Thread cannot be attached as it is created. Create it headless with its task, then run regent attach once its first turn has started.`,
                  );
                }
                if (home.project === undefined && target.isolation === "isolated") {
                  return yield* reject(
                    `${NO_PROVIDER}, so the Thread can only run in the directory it is created in. Leave isolation out, or ask for shared.`,
                  );
                }
                const refusal = branchRefusal(target.branch, planned, home.project);
                if (refusal !== undefined) return yield* reject(refusal);
                const isolated =
                  planned.isolation !== "isolated"
                    ? undefined
                    : home.project === undefined
                      ? stillShared(
                          planned,
                          `${NO_PROVIDER}, so the Thread runs in this directory.`,
                        )
                      : yield* planIsolated({
                          project: home.project,
                          // Under another parent, as under the user's --parent: from the project's HEAD.
                          caller: underParent === undefined ? caller : undefined,
                          planned,
                          claimedBranches,
                          branch: target.branch,
                        });
                // A shared Thread made from the user's shell, or a hook's, with no parent runs in
                // the project's root, not in the worktree the cwd maps to it from (#756): say so,
                // rather than run it there unasked.
                const worktree =
                  caller !== undefined ||
                  parent !== undefined ||
                  isolated?.workspace.isolation === "isolated" ||
                  home.project === undefined ||
                  payload.project !== undefined ||
                  payload.cwd === undefined
                    ? undefined
                    : linkedWorktreeAt(home.project.repos, payload.cwd);
                if (worktree !== undefined && home.project !== undefined) {
                  // Offer the isolated --branch route only where planIsolated would accept it (#758).
                  const resolved = resolveWorkspaceSettings(home.project);
                  const worktreeAdvice =
                    "problem" in resolved
                      ? `To run in this worktree, fix the project's workspace config first: ${resolved.problem}`
                      : resolved.settings.provider === "shared"
                        ? `Project ${home.name} uses workspace_provider = "shared", so no Thread can run in this worktree.`
                        : `To run in this worktree, ${worktree.branch === undefined ? "check a branch out in it, then " : ""}give --isolation isolated --branch ${worktree.branch ?? "<its branch>"}.`;
                  return yield* reject(
                    `${worktree.path} is a worktree of project ${home.name}, and a shared Thread would run in the project's root, ${home.directory}, not there. ${worktreeAdvice} To run in the root, run regent create from there, or give --project ${home.name}.`,
                  );
                }
                return {
                  task: target.task,
                  summary: target.summary,
                  reply: target.reply,
                  placement,
                  planned,
                  isolated,
                };
              });
              const targetPlan = batched
                ? yield* plan.pipe(
                    Effect.catchTags({ CommandRejected: relabel(index, target.name) }),
                  )
                : yield* plan;
              reserved.add((targetPlan.isolated?.created ?? targetPlan.planned.created).name);
              const branch = targetPlan.isolated?.workspace.branch;
              if (branch !== undefined && branch !== null) claimedBranches.push(branch);
              plans.push(targetPlan);
            }
            // Each Thread counted against is checked for every child this call adds to it.
            for (const placement of placements.values()) {
              const { limited, limits, namedParent } = placement;
              if (limited === undefined) continue;
              const adding = plans.filter(
                (plan) => plan.placement.limited?.thread_id === limited.thread_id,
              ).length;
              if (adding === 0) continue;
              const live = yield* countedChildren(limited.thread_id);
              if (live.length + adding > limits.maxLiveChildren) {
                const asked = batched
                  ? `, and ${adding === plans.length ? "its" : `${adding} of its`} ${plans.length} targets would make ${live.length + adding}`
                  : "";
                return yield* reject(
                  `max_live_children (${limits.maxLiveChildren}) refuses this create: ${namedParent === undefined ? "you already have" : `${namedParent} already has`} ${live.length} live children${live.length === 0 ? "" : ` (${live.join(", ")})`}${asked}. ${MAKE_ROOM}`,
                );
              }
            }
            // The requester is who the child answers to: its parent, else the agent that created
            // it, else the user. Who receives each Reply is its own: the create's `reply`, else
            // the role's, else the parent, which is the user without one (#771).
            const requesterOf = (parent: ThreadRow | undefined) =>
              parent?.thread_id ?? caller?.thread_id ?? "human";
            const recipientsFor = (
              reply: ReadonlyArray<ReplyTo> | undefined,
              parent: ThreadRow | undefined,
            ) => [
              ...new Set(
                (reply ?? ["parent"]).map((to) =>
                  to === "parent"
                    ? (parent?.thread_id ?? "human")
                    : to === "creator"
                      ? (caller?.thread_id ?? "human")
                      : "human",
                ),
              ),
            ];
            // The Threads a Reply may go to: the children's parents and the caller.
            const parties = new Map<string, ThreadRow>();
            for (const plan of plans) {
              const { parent } = plan.placement;
              if (parent !== undefined) parties.set(parent.thread_id, parent);
            }
            if (caller !== undefined) parties.set(caller.thread_id, caller);
            /** A recipient's id as the caller reads it. */
            const recipientName = (id: string) => {
              const party = parties.get(id);
              return party === undefined ? id : qualifiedName(party);
            };
            const batchId = batched ? `batch-${SecureRandom.uuidV4Unsafe()}` : undefined;
            const events: Array<NewEvent> =
              batchId === undefined
                ? []
                : Requests.openBatch({
                    batchId,
                    // A call parent no target takes cannot cancel the batch (#777).
                    requester: requesterOf(usesCallParent ? yield* callParent() : undefined),
                    wake,
                  }).events;
            const effects: Array<NewEffect> = [];
            const recipientSets = plans.map(({ reply, planned, placement }) =>
              recipientsFor(reply ?? planned.reply, placement.parent),
            );
            const children = plans.map(({ task, summary, planned, isolated, placement }, index) => {
              const created = isolated?.created ?? planned.created;
              events.push(newEvent(ThreadCreated, created));
              effects.push(...(isolated?.effect === undefined ? [] : [isolated.effect]));
              const requestId =
                task === undefined ? undefined : `request-${SecureRandom.uuidV4Unsafe()}`;
              if (task !== undefined && requestId !== undefined) {
                const opened = Requests.openRequest(
                  {
                    requestId,
                    kind: "create",
                    requester: requesterOf(placement.parent),
                    responder: created.threadId,
                    recipients: recipientSets[index]!,
                    task,
                    ...(summary === undefined ? {} : { summary }),
                    ...(batchId === undefined ? {} : { batchId }),
                    // One its creator attaches next gets its Request once that attach begins, even
                    // when its workspace is ready first, so it is born in its TUI (#830, #833).
                    ...(planned.attach ? { awaitsAttach: true as const } : {}),
                  },
                  // An isolated child gets its Request once its workspace is ready.
                  { deferSend: isolated?.effect !== undefined },
                );
                events.push(...opened.events);
                effects.push(...opened.effects);
              }
              return {
                thread: isolated?.result ?? planned.result,
                ...(requestId === undefined
                  ? {}
                  : { requestId, replyTo: recipientSets[index]!.map(recipientName) }),
                ...(planned.attach ? { attach: true as const } : {}),
                workspace:
                  isolated?.workspace ??
                  ({
                    path: created.cwd,
                    isolation: "shared",
                    provider: "shared",
                    branch: null,
                    state: "ready",
                  } satisfies ChildWorkspace),
              } satisfies CreatedChild;
            });
            const tasked = plans.some((plan) => plan.task !== undefined);
            // Every recipient of any child's Reply, in order.
            const allRecipients = [
              ...new Set(
                recipientSets.filter((_, index) => plans[index]!.task !== undefined).flat(),
              ),
            ];
            // Each parent learns of its new children with its next turn, without a wake (#227).
            const underParents = [
              ...new Map(
                plans.flatMap(({ placement: { underParent } }) =>
                  underParent === undefined ? [] : [[underParent.thread_id, underParent] as const],
                ),
              ).values(),
            ];
            // An underParent is only another Thread than an agent caller.
            for (const underParent of underParents) {
              if (caller === undefined) break;
              const mine = plans.flatMap((plan, index) =>
                plan.placement.underParent?.thread_id === underParent.thread_id ? [index] : [],
              );
              const theirs = [
                ...new Set(
                  mine.flatMap((index) =>
                    plans[index]!.task === undefined ? [] : recipientSets[index]!,
                  ),
                ),
              ];
              events.push({
                // Addressed to its parent, which the create locks (#773).
                threadId: underParent.thread_id,
                ...Inbox.quiet({
                  messageId: `notice:${batchId ?? children[0]!.requestId ?? children[0]!.thread.id}${underParents.length > 1 ? `:${underParent.thread_id}` : ""}`,
                  sender: caller.thread_id,
                  senderName: qualifiedName(caller),
                  body: parentNotice({
                    creator: caller,
                    parent: underParent,
                    replyTo: {
                      parent: theirs.includes(underParent.thread_id),
                      others: theirs
                        .filter((id) => id !== underParent.thread_id)
                        .map((id) =>
                          id === "human"
                            ? "the human"
                            : `"${nameSeenFrom(caller, underParent.project)}"`,
                        ),
                    },
                    batch:
                      batchId === undefined ? undefined : { batchId, wake, size: children.length },
                    children: mine.map((index) => ({
                      name: children[index]!.thread.name,
                      requestId: children[index]!.requestId,
                      task: plans[index]!.task,
                    })),
                  }),
                }),
              });
            }
            // An agent none of whose children reply to it hears where their Replies go (#771).
            const parents = new Set(plans.map((plan) => plan.placement.parent?.thread_id));
            const sharedParent = parents.size === 1 ? plans[0]!.placement.parent : undefined;
            const elsewhere =
              caller === undefined || !tasked || allRecipients.includes(caller.thread_id)
                ? undefined
                : elsewhereNext(
                    allRecipients.map((id) =>
                      id === "human"
                        ? "the human's inbox"
                        : id === sharedParent?.thread_id
                          ? `${qualifiedName(sharedParent)}, ${children.length === 1 ? "its" : "their"} parent`
                          : recipientName(id),
                    ),
                    children.length,
                    wake,
                  );
            yield* stage(events);
            return {
              effects,
              result:
                batchId === undefined
                  ? ({
                      status: "started",
                      ...children[0]!,
                      next: !tasked ? IDLE_NEXT : (elsewhere ?? CREATE_NEXT),
                    } satisfies CreateResult)
                  : ({
                      status: "started",
                      batchId,
                      wake,
                      children,
                      next:
                        elsewhere ??
                        (wake === "all" ? createAllNext(children.length) : CREATE_EACH_NEXT),
                    } satisfies CreateResult),
            };
          }),
        {
          // A target's own parent is locked with the call's (#773).
          lockThreads: ({ payload }) =>
            Effect.succeed([
              ...new Set(
                (payload.targets ?? []).flatMap((target) =>
                  typeof target.parent === "string" ? [target.parent] : [],
                ),
              ),
            ]),
        },
      ),
      [THREAD_RENAME]: command(ThreadRename, ({ threadId, payload }) =>
        Effect.gen(function* () {
          const { settings } = yield* loadValidConfig;
          if (threadId === undefined) return yield* reject("Rename needs a Thread.");
          const row = yield* threadById(threadId);
          if (row === undefined) return yield* reject(`No Thread has id ${threadId}.`);
          // Anyone may rename any Thread (ADR-0020); an agent's credentials are still checked.
          if (payload.from !== undefined) yield* callerOf(payload.from);
          if (isArchived(row)) {
            return yield* reject(
              `Thread ${qualifiedName(row)} (${row.thread_id}) is archived and cannot be renamed.`,
            );
          }
          const problem = nameProblem(payload.name);
          if (problem !== undefined) return yield* reject(problem);
          const live = yield* liveInProject(row.project);
          if (
            live.some((other) => other.name === payload.name && other.thread_id !== row.thread_id)
          ) {
            return yield* nameTaken(row.project, payload.name);
          }
          const branch =
            payload.name === row.name ? undefined : yield* branchRename(row, payload.name);
          const renamed = branch?.renamed === true ? branch.to : undefined;
          const view = yield* viewOf(
            {
              ...row,
              name: payload.name,
              ...(renamed === undefined ? {} : { workspace_branch: renamed }),
            },
            settings,
          );
          // Last, so nothing after it can refuse: git renames it before the name is recorded.
          if (branch?.renamed === true) {
            const failed = renameBranch(branch.repos, branch.from, branch.to);
            if (failed !== undefined) return yield* reject(failed);
          }
          yield* stage(
            payload.name === row.name
              ? []
              : [
                  newEvent(ThreadRenamed, {
                    name: payload.name,
                    ...(renamed === undefined ? {} : { branch: renamed }),
                  }),
                ],
          );
          return {
            result: {
              ...view,
              previousName: row.name,
              ...(branch === undefined
                ? {}
                : {
                    branch: branch.renamed
                      ? { renamed: true as const, from: branch.from, to: branch.to }
                      : { renamed: false as const, name: branch.name, reason: branch.reason },
                  }),
            },
          };
        }),
      ),
      [HEADLESS_MODEL_REPORTED]: command(HeadlessModelReported, ({ threadId, payload }) =>
        Effect.gen(function* () {
          const row = threadId === undefined ? undefined : yield* threadById(threadId);
          yield* stage(recordModel(row, payload.model));
          return {};
        }),
      ),
      [THREAD_SET]: command(
        ThreadSet,
        (sent) =>
          Effect.gen(function* () {
            const { commandId, threadId, payload } = sent;
            const { config, settings } = yield* loadValidConfig;
            if (threadId === undefined) return yield* reject("Set needs a Thread.");
            if (
              payload.harness === undefined &&
              payload.model === undefined &&
              payload.effort === undefined &&
              payload.permissionMode === undefined &&
              payload.parent === undefined &&
              payload.place === undefined
            ) {
              return yield* reject(
                "Nothing to set. Pass --harness, --model, --effort, --clear-effort, --permission-mode, --parent, --no-parent, --before, or --after.",
              );
            }
            if (payload.model !== undefined && payload.model.trim() === "") {
              return yield* reject("The model cannot be empty.");
            }
            // Anyone may set any Thread's (ADR-0020); the event records an agent's Thread (#765).
            const caller = payload.from === undefined ? undefined : yield* callerOf(payload.from);
            const row = yield* threadById(threadId);
            if (row === undefined) return yield* reject(`No Thread has id ${threadId}.`);
            if (isArchived(row)) {
              return yield* reject(
                `Thread ${qualifiedName(row)} (${row.thread_id}) is archived, so its settings cannot change.${payload.parent === undefined ? "" : ` To bring it back there, run \`regent unarchive ${row.thread_id} ${parentFlag(payload.parent)}\`.`}`,
              );
            }
            if (payload.expectedParent !== undefined && payload.expectedParent !== row.parent) {
              return yield* reject(
                `${qualifiedName(row)} has moved to another parent meanwhile, so it was left there.`,
              );
            }
            const {
              from: _,
              parent: __,
              place: ___,
              expectedParent: ____,
              ...settingsAsked
            } = payload;
            if (row.pending_swap !== null && Object.keys(settingsAsked).length > 0) {
              return yield* reject(
                `${qualifiedName(row)} is already changing harness. Wait until it has: \`regent show ${qualifiedName(row)}\` says.`,
              );
            }
            const move =
              payload.parent === undefined
                ? undefined
                : yield* planMove({ sent, caller, row, to: payload.parent, config, settings });
            const place =
              payload.place === undefined
                ? undefined
                : yield* planPlace({
                    sent,
                    caller,
                    row,
                    parent: payload.parent === undefined ? row.parent : payload.parent,
                    place: payload.place,
                  });
            const moved = {
              ...(move === undefined ? {} : { moved: move.moved }),
              ...(place === undefined ? {} : { placed: place.placed }),
            };
            // The place is among the new parent's children, so the move comes first.
            const treeEvents = [...(move?.events ?? []), ...(place?.events ?? [])];
            if (payload.harness !== undefined && payload.harness !== row.harness) {
              yield* stage(treeEvents);
              const swap = yield* moveToHarness(sent, row, payload.harness, caller, settings);
              return { ...swap, result: { ...swap.result, ...moved } };
            }
            if (payload.brief === true) {
              return yield* reject(
                `--brief goes with a change of harness, and ${qualifiedName(row)} ${payload.harness === undefined ? "gets none: pass --harness" : `already runs on ${row.harness}`}.`,
              );
            }
            const definition = harnesses.get(row.harness);
            if (typeof payload.effort === "string") {
              const refusal = effortProblem(definition, payload.effort, threadLaunchArgs(row));
              if (refusal !== undefined) return yield* reject(refusal);
            }
            const newModel =
              payload.model === undefined || payload.model === row.model
                ? undefined
                : payload.model;
            const model = newModel ?? row.model;
            // Null clears it (#808): `none` is a real Codex level, so it cannot mean "clear".
            const effortChanged = payload.effort !== undefined && payload.effort !== row.effort;
            const effort = effortChanged ? payload.effort! : row.effort;
            const permissionMode = payload.permissionMode ?? row.permission_mode;
            const changed: Array<SetResult["changed"][number]> = [];
            if (newModel !== undefined) {
              changed.push({ setting: "model", from: row.model, to: newModel });
            }
            if (effortChanged) changed.push({ setting: "effort", from: row.effort, to: effort });
            if (permissionMode !== row.permission_mode) {
              changed.push({
                setting: "permissionMode",
                from: row.permission_mode,
                to: permissionMode,
              });
            }
            const updated = {
              ...row,
              model,
              effort,
              permission_mode: permissionMode,
              parent: payload.parent === undefined ? row.parent : payload.parent,
            };
            // A harness with no permission prompts only records a new mode, so it never restarts.
            const enforces = definition?.enforcesPermissionModes !== false;
            const live = {
              ...(newModel === undefined ? {} : { model: newModel }),
              ...(effortChanged ? { effort } : {}),
              ...(permissionMode === row.permission_mode || !enforces ? {} : { permissionMode }),
            };
            yield* stage([
              ...(changed.length === 0
                ? []
                : [
                    newEvent(ThreadSettingsChanged, {
                      model,
                      effort,
                      permissionMode,
                      by: actorOf(sent, caller),
                    }),
                  ]),
              ...treeEvents,
            ]);
            const { position } = (yield* threadById(threadId)) ?? row;
            const view = yield* viewOf({ ...updated, position }, settings);
            return {
              effects: Object.keys(live).length === 0 ? [] : settingsContribution(commandId, live),
              result: {
                thread: view,
                changed,
                ...moved,
                ...(!enforces && payload.permissionMode !== undefined
                  ? {
                      note: `${row.harness} records the permission mode but does not enforce it: ${row.harness} has no permission prompts.`,
                    }
                  : {}),
              } satisfies SetResult,
            };
          }),
        {
          lockThreads: ({ threadId, payload }) =>
            parentLocks(threadId, payload.parent).pipe(
              Effect.map((locks) =>
                payload.place === undefined ? locks : [...locks, payload.place.sibling],
              ),
            ),
        },
      ),
      // Archive cascades (#44, story 61; #50): each live child is archived, and so stopped,
      // before its parent, all in this one transaction, under every archived Thread's lock.
      // Nothing is archived under a running TUI (#513), where t3code detaches sessions inside
      // its archive (`Orchestrator.ts:5995-6075`, commit 73c1866): a TUI's exit is not ours.
      [THREAD_ARCHIVE]: command(
        ThreadArchive,
        (sent, { now }) =>
          Effect.gen(function* () {
            const { commandId, threadId, payload, hook } = sent;
            const { settings } = yield* loadValidConfig;
            if (threadId === undefined) return yield* reject("Archive needs a Thread.");
            const row = yield* threadById(threadId);
            if (row === undefined) return yield* reject(`No Thread has id ${threadId}.`);
            // Anyone may archive any Thread (ADR-0020); the event records an agent's Thread.
            const caller = payload.from === undefined ? undefined : yield* callerOf(payload.from);
            // An agent that cannot show its Thread is an agent here too (#771).
            const requestedBy: RequestedBy =
              payload.from !== undefined || sent.unidentifiedAgent === true
                ? "agent"
                : hook !== undefined
                  ? hookSenderOf(hook.name)
                  : "human";
            // ADR-0015: a hook's or an agent's archive never closes a TUI unless it passes
            // --force, so an attached Thread keeps the archive off it, as it keeps its detach.
            const mayClose = requestedBy === "human" || payload.force === true;
            // Only a caller that waits for the TUIs to close has them closed: an older client's
            // archive is refused, or busy, as before.
            const closes = mayClose && payload.detach === true;
            const empty = { archived: [], failedMessages: [], busy: [] };
            if (isArchived(row)) {
              // A hook runs at least once, so its replay finds the work done (ADR-0015), and a
              // post-detach hook may archive a Thread whose TUI this archive closed.
              if (payload.ifIdle === true || payload.retry === true) {
                return {
                  result: { outcome: "already-archived", ...empty } satisfies ArchiveResult,
                };
              }
              return yield* reject(
                `Thread ${qualifiedName(row)} (${row.thread_id}) is already archived.`,
              );
            }
            const order = yield* archiveOrder(sql, row, threadById);
            if (payload.ifIdle === true) {
              const busy = yield* busyWork(
                order,
                !closes,
                payload.force === true ? undefined : now - RECENT_HUMAN_PROMPT_MS,
              );
              if (busy.length > 0) {
                return {
                  result: { outcome: "busy", ...empty, busy } satisfies ArchiveResult,
                };
              }
            }
            const attaches = (yield* Effect.forEach(order, (thread) =>
              phases
                .snapshot(thread.thread_id)
                .pipe(Effect.map((s) => (s === undefined ? [] : [{ thread, s }]))),
            )).flat();
            // Each attach ends as `regent detach` ends it: one waiting for its workspace (#581) ends
            // now, and any other's TUI is asked to close.
            const endings = attaches.map((a) => ({
              ...a,
              ...Phase.end(
                a.s,
                { requestedBy, hook },
                "its Thread was archived before its TUI opened",
              ),
            }));
            const ofThread = (e: (typeof endings)[number]) =>
              e.events.map((event) => ({ ...event, threadId: e.thread.thread_id }));
            if (closes) yield* stage(endings.flatMap(ofThread));
            const attached = closes ? endings.filter((e) => e.ending === "closing") : endings;
            const [first, ...rest] = attached;
            if (first !== undefined && closes) {
              const named = ({ thread }: (typeof attached)[number]) => ({
                id: thread.thread_id,
                thread: qualifiedName(thread),
              });
              return {
                result: {
                  outcome: "detaching",
                  ...empty,
                  detaching: [named(first), ...rest.map(named)],
                } satisfies ArchiveResult,
              };
            }
            if (attached.length > 0) {
              const names = attached.map(({ thread }) => qualifiedName(thread));
              const force = mayClose
                ? ""
                : ` Or archive it with --force, which closes ${names.length === 1 ? "that TUI" : "those TUIs"} first.`;
              return yield* reject(
                attached.some(({ thread }) => thread.thread_id === threadId)
                  ? `Thread ${qualifiedName(row)} is attached. Close its TUI, then archive it.${force}`
                  : `Archiving ${qualifiedName(row)} archives the Threads below it, and ${names.join(", ")} ${names.length === 1 ? "is" : "are"} attached. Close ${names.length === 1 ? "its TUI" : "their TUIs"}, then archive it.${force}`,
              );
            }
            const archived = yield* archiveSubtree(sql, {
              commandId,
              now,
              order,
              root: row,
              by: actorOf(sent, caller),
            });
            return {
              effects: archived.effects,
              cancelPendingEffects: archived.cancel,
              result: {
                outcome: "archived",
                archived: order.map((thread) => toView({ ...thread, archived_at: now }, settings)),
                failedMessages: archived.failedMessages,
                busy: [],
              } satisfies ArchiveResult,
            };
          }),
        {
          lockThreads: ({ threadId }) =>
            threadId === undefined ? Effect.succeed([]) : subtreeLocks(sql, threadId),
        },
      ),
      // What the archive ended (Requests, inbox, approvals, process) stays ended.
      [THREAD_UNARCHIVE]: command(
        ThreadUnarchive,
        (sent) =>
          Effect.gen(function* () {
            const { commandId, threadId, payload } = sent;
            const { config, settings } = yield* loadValidConfig;
            if (threadId === undefined) return yield* reject("Unarchive needs a Thread.");
            const row = yield* threadById(threadId);
            if (row === undefined) return yield* reject(`No Thread has id ${threadId}.`);
            const caller = payload.from === undefined ? undefined : yield* callerOf(payload.from);
            const named = qualifiedName(row);
            if (isLive(row)) {
              if (payload.parent !== undefined && payload.parent !== row.parent) {
                return yield* reject(
                  `${named} is not archived. To move it, run \`regent set ${row.thread_id} ${parentFlag(payload.parent)}\`.`,
                );
              }
              return {
                result: {
                  outcome: "not-archived",
                  thread: yield* viewOf(row, settings),
                } satisfies UnarchiveResult,
              };
            }
            if (
              row.project !== NO_PROJECT &&
              !config.projects.some((project) => project.name === row.project)
            ) {
              return yield* reject(
                `${named} is in project ${row.project}, which is no longer in the config, so it cannot be unarchived.`,
              );
            }
            const move =
              payload.parent === undefined
                ? undefined
                : yield* planMove({
                    sent,
                    caller,
                    row,
                    to: payload.parent,
                    config,
                    settings,
                  });
            const parent =
              move !== undefined || row.parent === null ? undefined : yield* threadById(row.parent);
            if (isArchived(parent)) {
              return yield* reject(
                `${named}'s parent ${qualifiedName(parent)} is archived. Unarchive it first (\`regent unarchive ${parent.thread_id}\`), or bring ${named} back without it (\`regent unarchive ${row.thread_id} --no-parent\`).`,
              );
            }
            const taken = (yield* liveInProject(row.project)).find(
              (live) => live.name === row.name,
            );
            if (taken !== undefined) {
              return yield* reject(
                `A live Thread already has the name ${named} (${taken.thread_id}). Rename or archive it, then unarchive ${row.thread_id}.`,
              );
            }
            const isolated = row.workspace_provider !== null && row.workspace_provider !== "shared";
            let workspace: { events: ReadonlyArray<NewEvent>; effects: ReadonlyArray<NewEffect> } =
              {
                events: [],
                effects: [],
              };
            if (!isolated) {
              // It may share the workspace of a Thread that stays archived (#850).
              const owner = yield* workspaceOwner(sql, row.cwd, row.thread_id);
              if (owner?.workspace_state === "creating" || owner?.workspace_state === "removing") {
                return yield* reject(
                  `${named} works in ${qualifiedName(owner)}'s workspace, which is being ${owner.workspace_state === "creating" ? "created" : "removed"}. Try again when that ends.`,
                );
              }
              if (Config.realDirectory(row.cwd) === undefined) {
                // A directory the user made is theirs to put back, as for a Thread outside any
                // project (#242).
                if (owner === undefined) {
                  return yield* reject(
                    `${named}'s directory ${row.cwd} is missing, and Regent makes again only a workspace it made. Put the directory back, then unarchive it.`,
                  );
                }
                const whose = qualifiedName(owner);
                return yield* reject(
                  `${named} worked in ${whose}'s workspace ${row.cwd}, which is gone. Unarchive ${whose} first (\`regent unarchive ${owner.thread_id}\`), which makes it again, then unarchive ${named}. With ${named} in it, the workspace stays when you archive ${whose} again.`,
                );
              }
            } else if (row.workspace_state === "creating" || row.workspace_state === "removing") {
              return yield* reject(
                `${named}'s workspace is being ${row.workspace_state === "creating" ? "created" : "removed"}. Try again when that ends.`,
              );
            } else if (row.workspace_checkouts === null || row.workspace_branch === null) {
              return yield* reject(
                `${named}'s workspace was never made, so it has no session to go back to.`,
              );
            } else {
              const checkouts = decodeCheckouts(row.workspace_checkouts);
              const onDisk = (path: string) => Config.realDirectory(path) !== undefined;
              const foreign = checkouts.find(
                (checkout) => onDisk(checkout.path) && !isCheckoutOf(checkout.repo, checkout.path),
              );
              if (foreign !== undefined) {
                return yield* reject(
                  `${foreign.path} is no longer a checkout of ${foreign.repo}, so ${named}'s workspace cannot come back there. Move it away, then unarchive it.`,
                );
              }
              workspace = unarchiveWorkspace(commandId, row, checkouts, onDisk);
            }
            const resolved = yield* resolveAttention(
              sql,
              { causeKeys: [keptCause(row.thread_id)] },
              "The Thread was unarchived.",
            );
            yield* stage([
              newEvent(ThreadUnarchived, {}),
              ...workspace.events,
              ...resolved,
              ...(move?.events ?? []),
            ]);
            const after = yield* threadById(row.thread_id);
            return {
              effects: workspace.effects,
              result: {
                outcome: "unarchived",
                thread: yield* viewOf(after ?? { ...row, archived_at: null }, settings),
                ...(move === undefined ? {} : { moved: move.moved }),
              } satisfies UnarchiveResult,
            };
          }),
        { lockThreads: ({ threadId, payload }) => parentLocks(threadId, payload.parent) },
      ),
    },
    projectors: [
      projector(
        ThreadCreated,
        Effect.fn("ThreadsModule.projectThreadCreated")(function* (event) {
          const created = event.payload;
          yield* sql`
              INSERT INTO threads (
                thread_id, project, name, harness, model, effort, permission_mode, cwd, created_at,
                role, layout, launch, role_instructions, creator, parent, workspace_provider,
                workspace_branch, workspace_branch_made, workspace_state, workspace_checkouts, position
              ) VALUES (
                ${created.threadId}, ${created.project}, ${created.name}, ${created.harness},
                ${created.model ?? null}, ${created.effort ?? null}, ${created.permissionMode},
                ${created.cwd}, ${event.occurredAt},
                ${created.role}, ${layoutJson(created.layout)},
                ${created.launch === undefined ? null : yield* encodeJson(created.launch)},
                ${created.instructions ?? null}, ${created.creator},
                ${created.parent ?? null}, ${created.workspaceProvider ?? null},
                ${created.workspaceBranch ?? null}, ${created.workspaceBranchMade === true ? 1 : 0},
                ${created.workspaceState ?? null},
                ${created.workspaceCheckouts === undefined ? null : yield* encodeJson(created.workspaceCheckouts)},
                (SELECT COALESCE(MAX(position), 0) + 1 FROM threads)
              )
            `.pipe(
            Effect.catchIf(isLiveNameConflict, () => nameTaken(created.project, created.name)),
          );
        }),
      ),
      projector(
        ThreadRenamed,
        Effect.fn("ThreadsModule.projectThreadRenamed")(function* (event) {
          const renamed = event.payload;
          const row = yield* threadById(event.threadId!);
          yield* sql`
              UPDATE threads SET name = ${renamed.name},
                workspace_branch = COALESCE(${renamed.branch ?? null}, workspace_branch)
              WHERE thread_id = ${event.threadId!}
            `.pipe(Effect.catchIf(isLiveNameConflict, () => nameTaken(row!.project, renamed.name)));
        }),
      ),
      projector(ThreadSettingsChanged, (event) => {
        const p = event.payload;
        return sql`
            UPDATE threads SET model = ${p.model}, permission_mode = ${p.permissionMode},
              effort = CASE WHEN ${p.effort === undefined ? 0 : 1} THEN ${p.effort ?? null} ELSE effort END
            WHERE thread_id = ${event.threadId!}
          `.pipe(Effect.asVoid);
      }),
      projector(ThreadMoved, (event) =>
        sql`
            UPDATE threads SET parent = ${event.payload.parent},
              position = (SELECT MAX(position) + 1 FROM threads)
            WHERE thread_id = ${event.threadId!}
          `.pipe(Effect.asVoid),
      ),
      projector(
        ThreadPlaced,
        Effect.fn("ThreadsModule.projectThreadPlaced")(function* (event) {
          const row = (yield* threadById(event.threadId!))!;
          const was = yield* siblingsIn(row.project, row.parent);
          const order = was
            .map((sibling) => sibling.thread_id)
            .filter((id) => id !== row.thread_id);
          const at = order.indexOf(event.payload.sibling);
          order.splice(event.payload.side === "before" ? at : at + 1, 0, row.thread_id);
          // The siblings share out the positions they had, so each stays unique.
          yield* Effect.forEach(
            order.flatMap((id, index) =>
              was[index]!.thread_id === id ? [] : [{ id, position: was[index]!.position }],
            ),
            ({ id, position }) =>
              sql`UPDATE threads SET position = ${position} WHERE thread_id = ${id}`,
            { discard: true },
          );
        }),
      ),
      projector(ThreadModelRecorded, (event) =>
        sql`
            UPDATE threads SET model = ${event.payload.model}
            WHERE thread_id = ${event.threadId!} AND model IS NULL
          `.pipe(Effect.asVoid),
      ),
      projector(ThreadArchived, (event) =>
        sql`
            UPDATE threads SET archived_at = ${event.occurredAt}, pending_swap = NULL
            WHERE thread_id = ${event.threadId!}
          `.pipe(Effect.asVoid),
      ),
      projector(ThreadUnarchived, (event) =>
        sql`
            UPDATE threads SET archived_at = NULL WHERE thread_id = ${event.threadId!}
          `.pipe(Effect.asVoid),
      ),
    ],
    queries: {
      [ROLE_LIST]: query(RoleListQuery, (input) =>
        Effect.gen(function* () {
          const config = yield* loadConfig;
          const name = yield* currentProjectName(config, input);
          const project = config.projects.find((candidate) => candidate.name === name);
          const disabled = config.projectProblems.find((problem) => problem.project === name);
          const listed = listRoles({ configDir: options.configDir, project, harnesses });
          const hooked = allHooks(config, name).hooks;
          return {
            project: name ?? null,
            ...(disabled === undefined ? {} : { projectProblem: Config.formatProblem(disabled) }),
            ...listed,
            roles: listed.roles.map((role) => {
              const events = [
                ...new Set(
                  hooked.filter((hook) => hook.role === role.name).map((hook) => hook.event),
                ),
              ];
              return events.length === 0 ? role : { ...role, hookEvents: events };
            }),
          } satisfies RoleListResult;
        }),
      ),
      [THREAD_RESOLVE]: query(ThreadResolve, (input) =>
        Effect.gen(function* () {
          const { config, settings } = yield* loadValidConfig;
          return yield* viewOf(yield* resolve(config, input), settings);
        }),
      ),
      [THREAD_SHOW]: query(ThreadShow, (input) =>
        Effect.gen(function* () {
          const { config, settings } = yield* loadValidConfig;
          return yield* detailOf(yield* resolve(config, input), settings);
        }),
      ),
      [THREAD_SKILLS]: query(ThreadSkills, ({ threadId }) =>
        Effect.gen(function* () {
          const row = yield* readThread(sql, threadId);
          if (row === undefined) return yield* reject(`No Thread has id ${threadId}.`);
          const { args, env } = threadLaunchSettings(options, row);
          return yield* searchSkills({ harness: row.harness, cwd: row.cwd, args, env }).pipe(
            Effect.catch((error) => reject(error.message)),
          );
        }),
      ),
      [THREAD_LIST]: query(ThreadList, (input) =>
        Effect.gen(function* () {
          const { config, settings } = yield* loadValidConfig;
          const project = input.all === true ? undefined : yield* currentProjectName(config, input);
          const fleet = yield* fleetOf(settings, {
            project,
            archived: input.archived === true,
          });
          return {
            project: project ?? null,
            threads: fleet.threads,
            problems: config.projectProblems.map(Config.formatProblem),
          } satisfies ListResult;
        }),
      ),
    },
    streams: {
      [FLEET]: stream(
        FleetStream,
        (input) =>
          Effect.gen(function* () {
            const initial = settingsNow();
            if ("problem" in initial)
              return yield* reject(`Invalid config. ${Config.formatProblem(initial)}`);
            let settings = initial;
            // A config that turns invalid mid-stream keeps the last valid settings.
            const read = Effect.suspend(() => {
              const current = settingsNow();
              if (!("problem" in current)) settings = current;
              return sharedFleet(settings, input.archived === true);
            }).pipe(
              sql.withTransaction,
              NodeSqliteClient.readOnly,
              gate.withPermits(1),
              Effect.orDie,
            );
            const committed = yield* engine.subscribe;
            return yield* fleetStream(committed, read, FLEET_BUFFER);
          }),
        { boundsItself: true },
      ),
    },
  };
});
