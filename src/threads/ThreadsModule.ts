/**
 * Projects and Thread identity (ticket #3): create, rename, and archive Threads, and read
 * them by `name`, `project/name`, or id.
 *
 * t3code has no counterpart for unique names or name resolution (prior-art comment on #1,
 * section 5), so those follow #1's "Thread record". Archive follows t3code's order
 * (`apps/server/src/orchestration-v2/Orchestrator.ts:4704-4747`, commit 73c1866): refuse an already archived Thread, cancel
 * its unsettled effects in the same transaction, and refuse later commands on it. The archive
 * decider also calls Headless's `archiveContribution` to cancel deliveries, fail the Inbox, and
 * stop the process (ticket #4), so this module depends on Headless openly (ticket #27). It refuses
 * an Attached Thread, or one being Attached (#9). It fails the open Requests the Thread was to
 * answer (#48) and cancels the Questions it asked (#51) (`requests.ts` `endRequestsOnArchive`),
 * sparing the effects that deliver those endings, and asks for each archived Thread's own
 * isolated Workspace's cleanup (#53, `workspaces.ts` `archiveCleanup`).
 * It cascades to the Thread's live Children, depth first, in the same transaction (#50): each goes
 * through the one-Thread path, `archiveOne`, and the result lists every Thread archived, each
 * Child before its Parent. t3code archives one thread per command and stops a parent's delegates
 * with `stopDelegatedTasks` (`ThreadManagementService.ts:1815-1910`); regent archives the subtree
 * in one transaction, so a restart never leaves a live Child under an archived Parent.
 *
 * `thread.delegate` (#48) is t3code's `delegate_task` (`apps/server/src/mcp/toolkits/orchestrator/tools.ts`,
 * `OrchestratorMcpService.ts`) as one engine command: resolve the Role, check the Permission cap
 * and the delegation limits, create the Child with Parent and Creator set, and open its Request,
 * whose delivery is an effect. It shares `thread.create`'s Role resolution and naming
 * (`planThread`). An isolated Child's Workspace is planned here (branch, base, path) and made by
 * an effect after commit, which sends the Request once it is ready (#53, `workspaces.ts`).
 * Deviation: Ben's `--parent` makes the Parent the requester and Ben the Creator, so the Reply
 * goes to the Parent while Ben's Delegate stays uncapped.
 *
 * Deviation from #1: a bare `name` outside any Project matches a live Thread of that name in
 * any Project when exactly one exists. #1 names only "`name` in the current Project", which
 * leaves this case open; an exact, unique match is not a fuzzy match.
 *
 * `regent set` (ticket #12) changes a Thread's model and Permission mode. t3code changes them on a
 * live session with the Claude query's `setModel` and `setPermissionMode`
 * (`O2/Adapters/ClaudeAdapterV2.ts:2080-2113`) and pi's `set_model`; regent's decider records
 * them and calls Headless's `settingsContribution`, whose effect does the same for Claude.
 * Deviations: pi's process is restarted when idle for a new model instead of calling `set_model`,
 * which needs pi's provider and model split apart; and pi's Permission mode is recorded only
 * (#1, "Approvals and Attention"), so changing it alone never touches the process. Only Ben may
 * set them (`protocol.ts` `BEN_ONLY_COMMANDS`), so an agent cannot widen its own mode.
 */
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { SqlError } from "effect/sql/SqlError";
import { listItems, resolveAttention } from "../attention/attention.ts";
import { type ApprovalView, pendingApprovals, toApprovalView } from "../approvals/approvals.ts";
import * as Config from "../config/Config.ts";
import type { HarnessName } from "../harness/HarnessDefinition.ts";
import { type HarnessRegistry, makeHarnessRegistry } from "../harness/HarnessRegistry.ts";
import {
  command,
  CommandRejected,
  DaemonEngine,
  type ModuleFactory,
  query,
  stream,
} from "../engine/Module.ts";
import { type Fleet, fleetStream } from "../fleet/fleetStream.ts";
import * as NodeSqliteClient from "../sqlite/NodeSqliteClient.ts";
import {
  archiveContribution,
  type FailedMessage,
  settingsContribution,
} from "../headless/HeadlessModule.ts";
import * as ReadModel from "../headless/readModel.ts";
import {
  GENERAL_ROLE,
  Isolation,
  listRoles,
  resolveRole,
  type RoleCreator,
  type RoleList,
  type RoleOverrides,
} from "../roles/Roles.ts";
import * as Requests from "../requests/requests.ts";
import { AgentCredentials, authenticateAgent } from "../adapters/agentIdentity.ts";
import { Checkout, decodeCheckouts, planWorkspace } from "../workspaces/providers.ts";
import { resolveWorkspaceSettings } from "../workspaces/workspaceConfig.ts";
import {
  archiveCleanup,
  startEffect,
  WORKSPACE_CREATE_EFFECT,
  WORKSPACE_START_EFFECT,
  type WorkspaceState,
} from "../workspaces/workspaces.ts";
import * as WakeBudget from "../headless/wakeBudget.ts";
import type { NewEffect, NewEvent } from "../engine/Module.ts";
import { liveDescendants } from "./tree.ts";
import {
  Born,
  didYouMean,
  isThreadId,
  nameProblem,
  PermissionMode,
  suggestionSuffix,
} from "./vocabulary.ts";

export const THREAD_CREATE = "thread.create";
export const THREAD_RENAME = "thread.rename";
export const THREAD_ARCHIVE = "thread.archive";
export const THREAD_LIST = "thread.list";
/** `regent tui`'s stream: the fleet's snapshot, then its changes (#44). */
export const FLEET = "fleet";
/** Marks of committed events a `fleet` reader may fall behind by before a re-snapshot. */
const FLEET_BUFFER = 1_000;
export const THREAD_SHOW = "thread.show";
export const THREAD_RESOLVE = "thread.resolve";
/** `regent set`: change a Thread's model or Permission mode. */
export const THREAD_SET = "thread.set";
/** `regent roles`: the Roles a Project can use, with where each field came from. */
export const ROLE_LIST = "role.list";
/**
 * `regent_delegate` and `regent delegate` (#48): create a Child from a Role and send it a
 * Request, in one command. Addressed to the Parent's Thread, or to none for Ben's own Delegate.
 */
export const THREAD_DELEGATE = "thread.delegate";

/** What a Delegate tells its caller to do next (#44, story 3). */
const DELEGATE_NEXT =
  "Its Reply will Wake you. Do not poll or wait. Continue other work, and end your turn when none is left.";

/** Where a command was run, so a Thread or Project can be found from it. */
const Where = {
  /** The client's working directory. Inside a Project's directory it picks that Project. */
  cwd: Schema.optionalKey(Schema.String),
  /** A Project name. Overrides `cwd`. */
  project: Schema.optionalKey(Schema.String),
};

const CreatePayload = Schema.Struct({
  ...Where,
  name: Schema.optionalKey(Schema.String),
  harness: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  permissionMode: Schema.optionalKey(PermissionMode),
  born: Schema.optionalKey(Born),
  /** The Role to start from. Defaults to `general`. */
  role: Schema.optionalKey(Schema.String),
  /**
   * The agent creating the Thread, from its shell. Its settings cap the new Thread's and its
   * Role's `overridable` list limits the fields above. Absent: Ben, uncapped.
   */
  from: Schema.optionalKey(AgentCredentials),
});

const DelegatePayload = Schema.Struct({
  ...Where,
  task: Schema.String,
  role: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  isolation: Schema.optionalKey(Isolation),
  /** Role fields to override: an agent only those its Role's `overridable` lists. */
  overrides: Schema.optionalKey(
    Schema.Struct({
      harness: Schema.optionalKey(Schema.String),
      model: Schema.optionalKey(Schema.String),
      permissionMode: Schema.optionalKey(PermissionMode),
      born: Schema.optionalKey(Born),
      layout: Schema.optionalKey(Schema.String),
    }),
  ),
  /** The delegating agent. Absent: Ben, whose Delegates are uncapped and unlimited. */
  from: Schema.optionalKey(AgentCredentials),
});

const RenamePayload = Schema.Struct({ name: Schema.String });
const SetPayload = Schema.Struct({
  model: Schema.optionalKey(Schema.String),
  permissionMode: Schema.optionalKey(PermissionMode),
});
const ArchivePayload = Schema.Struct({});

const ListInput = Schema.Struct({
  ...Where,
  /** Every Project, even when `cwd` is inside one. */
  all: Schema.optionalKey(Schema.Boolean),
  /** Include archived Threads. */
  archived: Schema.optionalKey(Schema.Boolean),
});

const RefInput = Schema.Struct({ ...Where, ref: Schema.String });

const FleetInput = Schema.Struct({
  /** Include archived Threads. */
  archived: Schema.optionalKey(Schema.Boolean),
});

type Where = { readonly cwd?: string; readonly project?: string };

const THREAD_CREATED = "thread.created";
const THREAD_RENAMED = "thread.renamed";
/** @public The Workspaces module archives a Child whose Workspace could not be made. */
export const THREAD_ARCHIVED = "thread.archived";
const THREAD_SETTINGS_CHANGED = "thread.settings-changed";

const CreatedEvent = Schema.Struct({
  threadId: Schema.String,
  project: Schema.String,
  name: Schema.String,
  harness: Schema.String,
  model: Schema.String,
  permissionMode: PermissionMode,
  cwd: Schema.String,
  // Absent on Threads created before ticket #5, which were never born in a TUI.
  born: Schema.optionalKey(Born),
  // Absent on Threads created before Roles (#47).
  role: Schema.optionalKey(Schema.String),
  layout: Schema.optionalKey(Schema.String),
  launch: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  instructions: Schema.optionalKey(Schema.String),
  // Absent on Threads created before Delegate (#48).
  creator: Schema.optionalKey(Schema.String),
  parent: Schema.optionalKey(Schema.String),
  workspaceProvider: Schema.optionalKey(Schema.String),
  workspaceBranch: Schema.optionalKey(Schema.String),
  // Absent on Threads created before isolated Workspaces (#53).
  workspaceState: Schema.optionalKey(Schema.Literals(["creating", "ready"])),
  workspaceCheckouts: Schema.optionalKey(Schema.Array(Checkout)),
});
const RenamedEvent = Schema.Struct({ name: Schema.String });
const decodeCreatedEvent = Schema.decodeUnknownEffect(CreatedEvent);
const decodeRenamedEvent = Schema.decodeUnknownEffect(RenamedEvent);
const encodeJsonEffect = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const encodeJson = (value: unknown) => encodeJsonEffect(value).pipe(Effect.orDie);

/** What `list` prints for each Thread, and the head of what `show` prints. */
export interface ThreadView {
  readonly id: string;
  readonly name: string;
  readonly project: string;
  readonly harness: HarnessName;
  readonly model: string;
  readonly permissionMode: PermissionMode;
  readonly cwd: string;
  /** The Role it was created from, or null for a Thread from before Roles. */
  readonly role: string | null;
  /** Its Role's Layout script, which Attach opens it in, or null for the Project's Layout. */
  readonly layout: string | null;
  /** Its Parent's id, or null for a Thread with no Parent. */
  readonly parent: string | null;
  /** The Thread that created it, or `ben`; null for a Thread from before Delegate. */
  readonly creator: string | null;
  /** Its Workspace: its cwd, and how it was made. */
  readonly workspace: {
    readonly path: string;
    readonly provider: string;
    readonly branch: string | null;
    /** Where an isolated Workspace is in its life; `ready` for a shared one. */
    readonly state: WorkspaceState;
    /** Why it failed or was kept. */
    readonly reason: string | null;
  };
  /** Attached from the moment an Attach starts handing it over until it Detaches (#9). */
  readonly mode: "headless" | "attached";
  readonly turnState: ReadModel.TurnState;
  /**
   * A tool call waits for Ben's Approval (#12). A Parent sees its Child as blocked on it in
   * `regent_threads`, and is not Woken for it (#51).
   */
  readonly blockedOnApproval: boolean;
  /** Messages the Thread has not received yet, held ones included. */
  readonly inboxCount: number;
  /** Messages the spent Wake budget holds in the Inbox until Ben speaks (ticket #7). */
  readonly heldCount: number;
  /** The Request it serves, from the turn that delivered it until it ends (#44). */
  readonly servedRequest: ServedRequest | null;
  /** Its open Attention items. */
  readonly attentionCount: number;
  /** Unsolicited Messages that may still Wake the Thread before Ben next speaks to it. */
  readonly wakeBudgetLeft: number;
  /** The configured Wake budget. */
  readonly wakeBudget: number;
  readonly createdAt: string;
  readonly archivedAt: string | null;
}

export interface ServedRequest {
  readonly id: string;
  /** `ben`, or the requesting Thread's name (`project/name` in another Project). */
  readonly requester: string;
  readonly firstLine: string;
  readonly openedAt: string;
}

export interface TurnView {
  readonly id: string;
  /** Who started it: `regent` (a delivery), `ben`, or `harness` (the Harness by itself). */
  readonly origin: ReadModel.TurnRow["origin"];
  readonly status: ReadModel.TurnRow["status"];
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly finalText: string | null;
}

export interface MessageView {
  readonly id: string;
  /** `ben`, or the sending Thread as `project/name`. */
  readonly sender: string;
  /** The sending Thread's id, or null for `ben`. */
  readonly senderThreadId: string | null;
  readonly body: string;
  readonly deliveryMode: string;
  /** What the send reported at once (`woke`, `queued`, `held`, ...), or a later change. */
  readonly outcome: string;
  /**
   * Where it is now: `pending`, `held`, or `delivering` (in the Inbox), `delivered`, or
   * `failed`.
   */
  readonly status: ReadModel.MessageRow["status"];
  readonly createdAt: string;
  readonly deliveredAt: string | null;
  readonly failure: string | null;
}

export interface ThreadDetail extends ThreadView {
  /** Approvals that wait for Ben, oldest first. */
  readonly approvals: ReadonlyArray<ApprovalView>;
  readonly session: {
    /** The pi session file or Claude session id, once the first Headless start learned it. */
    readonly current: string | null;
    readonly superseded: ReadonlyArray<string>;
    /**
     * The session could not be resumed but may still be live, so the Thread waits for Ben to
     * message it (#14). Absent otherwise.
     */
    readonly held?: true;
  };
  readonly lease: {
    readonly holder: string;
    readonly pid: number;
    readonly processStart: string;
    readonly since: string;
  } | null;
  /** The Attach in progress or in place (#9), or null while Headless. */
  readonly attach: {
    /** `handoff`: stopping the Headless process. `opening`: the Layout is opening the TUI. */
    readonly status: "handoff" | "opening" | "running";
    /** The Rex block the TUI runs in, once known. */
    readonly block: string | null;
    /** Whether the TUI's Adapter is connected, so Messages reach it. */
    readonly adapter: boolean;
    /**
     * The TUI is a second client of the Headless process (Codex, ADR-0012), which keeps the
     * Lease and delivers Messages: it has no Adapter of its own.
     */
    readonly shared: boolean;
  } | null;
  /** Newest first. */
  readonly recentTurns: ReadonlyArray<TurnView>;
  /** Newest first. */
  readonly recentMessages: ReadonlyArray<MessageView>;
}

export interface SetResult {
  readonly thread: ThreadView;
  /** What changed, from what. */
  readonly changed: ReadonlyArray<{
    readonly setting: "model" | "permissionMode";
    readonly from: string;
    readonly to: string;
  }>;
  /** Set for a pi Thread's Permission mode, which pi records but does not enforce. */
  readonly note?: string;
}

export interface ArchiveResult {
  /** Every Thread archived. */
  readonly archived: ReadonlyArray<ThreadView>;
  /** Messages that were waiting in the Inbox and will not be delivered. */
  readonly failedMessages: ReadonlyArray<FailedMessage>;
}

/** What `thread.create` returns: the new Thread, and whether its mode was stepped down. */
export interface CreateResult extends ThreadView {
  /** The Role's (or a default) mode, broader than the Creator's, that the Thread did not get. */
  readonly steppedDownFrom?: PermissionMode;
}

export interface RoleListResult extends RoleList {
  /** The Project whose Roles these are, or null for global Roles only. */
  readonly project: string | null;
  /**
   * Set when the Project's file is invalid: the Project is disabled, so only global Roles are
   * listed, as "file: key: problem".
   */
  readonly projectProblem?: string;
}

/** The Workspace a Delegate's Child works in. */
export interface DelegateWorkspace {
  /** For an isolated Workspace still `creating`, the planned or suggested path. */
  readonly path: string;
  readonly isolation: "shared" | "isolated";
  readonly provider: string;
  readonly branch: string | null;
  /** `creating` until the provider has made it: clients wait on `workspace.settled`. */
  readonly state: WorkspaceState;
  /** For an isolated Workspace: what it starts from, and that uncommitted edits stay out. */
  readonly note?: string;
}

/** What `thread.delegate` returns at once (#44, story 2). */
export interface DelegateResult {
  readonly status: "started";
  /** The Child. */
  readonly thread: CreateResult;
  readonly requestId: string;
  readonly workspace: DelegateWorkspace;
  readonly next: string;
}

export interface ListResult {
  /** The Project listed, or null for every Project. */
  readonly project: string | null;
  readonly threads: ReadonlyArray<ThreadView>;
  /** Config problems that disabled a Project, as "file: key: problem". */
  readonly problems: ReadonlyArray<string>;
}

interface ThreadRow {
  readonly thread_id: string;
  readonly project: string;
  readonly name: string;
  readonly harness: HarnessName;
  readonly model: string;
  readonly permission_mode: PermissionMode;
  readonly cwd: string;
  readonly role: string | null;
  readonly layout: string | null;
  readonly parent: string | null;
  readonly creator: string | null;
  readonly workspace_provider: string | null;
  readonly workspace_branch: string | null;
  readonly workspace_state: WorkspaceState | null;
  readonly workspace_checkouts: string | null;
  readonly workspace_reason: string | null;
  readonly session_ref: string | null;
  /** Absent on a row built before insertion. */
  readonly session_held?: string | null;
  readonly created_at: number;
  readonly archived_at: number | null;
}

const reject = (reason: string) => Effect.fail(new CommandRejected({ reason }));

const iso = (millis: number | null) =>
  millis === null ? null : DateTime.formatIso(DateTime.makeUnsafe(millis));

interface Runtime {
  readonly mode: "headless" | "attached";
  readonly turnState: ReadModel.TurnState;
  readonly blockedOnApproval: boolean;
  readonly inboxCount: number;
  readonly heldCount: number;
  readonly servedRequest: ServedRequest | null;
  readonly attentionCount: number;
  readonly wakeBudgetLeft: number;
}

/** A Thread with nothing recorded yet. */
const fresh = (settings: Config.DaemonSettings): Runtime => ({
  mode: "headless",
  turnState: "idle",
  blockedOnApproval: false,
  inboxCount: 0,
  heldCount: 0,
  servedRequest: null,
  attentionCount: 0,
  wakeBudgetLeft: settings.wakeBudget,
});

const toView = (
  row: ThreadRow,
  settings: Config.DaemonSettings,
  runtime: Runtime = fresh(settings),
): ThreadView => ({
  id: row.thread_id,
  name: row.name,
  project: row.project,
  harness: row.harness,
  model: row.model,
  permissionMode: row.permission_mode,
  cwd: row.cwd,
  role: row.role,
  layout: row.layout,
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
  turnState: runtime.turnState,
  blockedOnApproval: runtime.blockedOnApproval,
  inboxCount: runtime.inboxCount,
  heldCount: runtime.heldCount,
  servedRequest: runtime.servedRequest,
  attentionCount: runtime.attentionCount,
  wakeBudgetLeft: runtime.wakeBudgetLeft,
  wakeBudget: settings.wakeBudget,
  createdAt: DateTime.formatIso(DateTime.makeUnsafe(row.created_at)),
  archivedAt: iso(row.archived_at),
});

const RECENT_TURNS = 5;
const RECENT_MESSAGES = 10;

/**
 * The `threads_live_name` index refused a name. SQLite names a unique index's columns, not
 * the index, and the only other unique key is the random Thread id.
 */
const isLiveNameConflict = (error: SqlError) =>
  error.reason._tag === "UniqueViolation" &&
  String(error.reason.cause).includes("threads.project, threads.name");

export interface ThreadsModuleOptions {
  readonly configDir: string;
  /** The Harnesses Threads may use. Defaults to the built-in ones; this module runs no Driver. */
  readonly harnesses?: HarnessRegistry;
}

export const makeThreadsModule: (options: ThreadsModuleOptions) => ModuleFactory = Effect.fn(
  "ThreadsModule.makeThreadsModule",
)(function* (options) {
  const sql = yield* SqlClient.SqlClient;
  const engine = yield* DaemonEngine;
  const harnesses = options.harnesses ?? makeHarnessRegistry();

  const loadConfig = Effect.sync(() => Config.load(options.configDir));

  /** The config with valid Daemon settings, or a rejection naming what is wrong with `config.toml`. */
  const loadValidConfig = loadConfig.pipe(
    Effect.flatMap((config) => {
      const settings = config.settings;
      return "problem" in settings
        ? reject(`Invalid config. ${Config.formatProblem(settings)}`)
        : Effect.succeed({ config, settings });
    }),
  );

  const readModel = ReadModel.make(sql);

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
    const responder = yield* threadById(threadId);
    const requester =
      served.name === null
        ? served.requester
        : served.project === responder?.project
          ? served.name
          : `${served.project}/${served.name}`;
    return {
      id: served.request_id,
      requester,
      firstLine: Requests.firstLine(served.task),
      openedAt: iso(served.created_at)!,
    } satisfies ServedRequest;
  });

  const runtimeOf = Effect.fn("ThreadsModule.runtimeOf")(function* (
    threadId: string,
    settings: Config.DaemonSettings,
  ) {
    const inbox = yield* readModel.inbox(threadId);
    const attached = yield* sql`SELECT 1 FROM attachments WHERE thread_id = ${threadId}`;
    const attention = yield* sql<{ readonly count: number }>`
      SELECT count(*) AS count FROM attention_items
      WHERE thread_id = ${threadId} AND resolved_at IS NULL
    `;
    return {
      mode: attached.length > 0 ? ("attached" as const) : ("headless" as const),
      turnState: yield* readModel.turnState(threadId),
      blockedOnApproval: (yield* pendingApprovals(sql, threadId)).length > 0,
      inboxCount: inbox.length,
      heldCount: inbox.filter((message) => message.status === "held").length,
      servedRequest: yield* servedRequestOf(threadId),
      attentionCount: attention[0]?.count ?? 0,
      wakeBudgetLeft: yield* WakeBudget.left(sql, threadId, settings.wakeBudget),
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
    const attachment = (yield* sql<{
      readonly status: "handoff" | "opening" | "running";
      readonly block: string | null;
      readonly adapter: string | null;
      readonly shared: number;
    }>`
      SELECT status, block, adapter, shared FROM attachments WHERE thread_id = ${row.thread_id}
    `)[0];
    const superseded = yield* sql<{ readonly session_ref: string }>`
          SELECT session_ref FROM superseded_sessions WHERE thread_id = ${row.thread_id} ORDER BY rowid
        `;
    const turns = yield* readModel.recentTurns(row.thread_id, RECENT_TURNS);
    const messages = yield* readModel.recentMessages(row.thread_id, RECENT_MESSAGES);
    // Stored by id, shown by name (#1, story 21).
    const senderIds = [...new Set(messages.map((message) => message.sender))].filter(
      (sender) => sender !== "ben",
    );
    const senders = new Map(
      (senderIds.length === 0
        ? []
        : yield* sql<{
            readonly thread_id: string;
            readonly project: string;
            readonly name: string;
          }>`
            SELECT thread_id, project, name FROM threads WHERE ${sql.in("thread_id", senderIds)}
          `
      ).map((sender) => [sender.thread_id, `${sender.project}/${sender.name}`] as const),
    );
    return {
      ...(yield* viewOf(row, settings)),
      approvals: (yield* pendingApprovals(sql, row.thread_id)).map(toApprovalView),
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
      attach:
        attachment === undefined
          ? null
          : {
              status: attachment.status,
              block: attachment.block,
              adapter: attachment.adapter !== null,
              shared: attachment.shared === 1,
            },
      recentTurns: turns.map((turn) => ({
        id: turn.turn_id,
        origin: turn.origin,
        status: turn.status,
        startedAt: iso(turn.started_at)!,
        endedAt: iso(turn.ended_at),
        finalText: turn.final_text,
      })),
      recentMessages: messages.map((message) => ({
        id: message.message_id,
        sender: senders.get(message.sender) ?? message.sender,
        senderThreadId: message.sender === "ben" ? null : message.sender,
        body: message.body,
        deliveryMode: message.requested_mode,
        outcome: message.outcome,
        status: message.status,
        createdAt: iso(message.created_at)!,
        deliveredAt: iso(message.delivered_at),
        failure: message.failure,
      })),
    } satisfies ThreadDetail;
  });

  /**
   * The fleet: Threads in Project order, then by creation, and every open Attention item. `regent
   * list`, `regent_threads`, and the `fleet` stream all read it, so they never disagree (#44).
   * Archived Threads are left out unless asked for, except one with an open Attention item, such
   * as a kept Workspace (#53): what waits on Ben stays in sight.
   */
  const fleetOf = Effect.fn("ThreadsModule.fleetOf")(function* (
    settings: Config.DaemonSettings,
    filter: { readonly project?: string | undefined; readonly archived: boolean },
  ) {
    const rows = yield* sql<ThreadRow>`
      SELECT * FROM threads
      WHERE (${filter.project ?? null} IS NULL OR project = ${filter.project ?? null})
        AND (${filter.archived ? 1 : 0} = 1 OR archived_at IS NULL OR EXISTS (
          SELECT 1 FROM attention_items a
          WHERE a.thread_id = threads.thread_id AND a.resolved_at IS NULL
        ))
      ORDER BY project, created_at, rowid
    `;
    return {
      threads: yield* Effect.forEach(rows, (row) => viewOf(row, settings)),
      attention: yield* listItems(sql),
    } satisfies Fleet<ThreadView>;
  });

  const threadById = (threadId: string) =>
    sql<ThreadRow>`SELECT * FROM threads WHERE thread_id = ${threadId}`.pipe(
      Effect.map((rows) => rows[0]),
    );

  const liveThreads = sql<ThreadRow>`SELECT * FROM threads WHERE archived_at IS NULL`;

  const liveInProject = (project: string) =>
    sql<ThreadRow>`SELECT * FROM threads WHERE archived_at IS NULL AND project = ${project}`;

  const knownProjects = (config: Config.LoadedConfig) =>
    sql<{ readonly project: string }>`SELECT DISTINCT project FROM threads`.pipe(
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
          `No Project named "${name}". Declare it in ${options.configDir}/projects/${name}.toml.${suggestionSuffix(didYouMean(name, known))}`,
        ),
      ),
    );

  /**
   * The Project a command applies to: `--project`, else the one whose directory holds the
   * client's cwd. A name with only Threads and no config is still a scope for reads.
   */
  const currentProjectName = Effect.fn("ThreadsModule.currentProjectName")(function* (
    config: Config.LoadedConfig,
    where: Where,
  ) {
    if (where.project !== undefined) {
      const known = yield* knownProjects(config);
      if (!known.includes(where.project)) return yield* unknownProject(config, where.project);
      return where.project;
    }
    if (where.cwd === undefined) return undefined;
    return Config.projectNameAt(config, where.cwd);
  });

  /** A Project that can take new Threads: declared, and its file valid. */
  const projectForNewThread = Effect.fn("ThreadsModule.projectForNewThread")(function* (
    config: Config.LoadedConfig,
    where: Where,
  ) {
    const disabled = (name: string) =>
      config.projectProblems.find((problem) => problem.project === name);
    const name =
      where.project ??
      (where.cwd === undefined ? undefined : Config.projectNameAt(config, where.cwd));
    if (name !== undefined) {
      const found = config.projects.find((project) => project.name === name);
      if (found !== undefined) return found;
      const problem = disabled(name);
      if (problem !== undefined) {
        return yield* reject(
          `Project "${name}" is disabled by an invalid config file. ${Config.formatProblem(problem)}`,
        );
      }
      return yield* unknownProject(config, name);
    }
    const disabledNote =
      config.projectProblems.length === 0
        ? ""
        : ` These Project files are invalid, so their Projects are disabled: ${config.projectProblems.map(Config.formatProblem).join("; ")}`;
    return yield* reject(
      `${where.cwd ?? "This directory"} is not inside a Project's directory. Pass --project, or declare a Project in ${options.configDir}/projects/<name>.toml.${disabledNote}`,
    );
  });

  /**
   * Resolves `ref` as an exact id, then `project/name`, then `name` in the current Project
   * (#1, "Thread record"). Names match live Threads only; ids match archived ones too.
   * A miss fails with near names for the message; it never resolves to one.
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
    const slash = ref.indexOf("/");
    if (slash !== -1) {
      const project = ref.slice(0, slash);
      const name = ref.slice(slash + 1);
      const known = yield* knownProjects(config);
      if (!known.includes(project)) return yield* unknownProject(config, project);
      const rows = yield* liveInProject(project);
      const row = rows.find((candidate) => candidate.name === name);
      if (row !== undefined) return row;
      return yield* reject(
        `No live Thread named "${name}" in Project "${project}".${suggestionSuffix(
          didYouMean(
            ref,
            rows.map((candidate) => `${candidate.project}/${candidate.name}`),
          ),
        )}`,
      );
    }
    const current = yield* currentProjectName(config, input);
    if (current !== undefined) {
      const rows = yield* liveInProject(current);
      const row = rows.find((candidate) => candidate.name === ref);
      if (row !== undefined) return row;
      return yield* reject(
        `No live Thread named "${ref}" in Project "${current}".${suggestionSuffix(
          didYouMean(
            ref,
            rows.map((candidate) => candidate.name),
          ),
        )}`,
      );
    }
    const rows = yield* liveThreads;
    const matches = rows.filter((candidate) => candidate.name === ref);
    if (matches.length === 1) return matches[0]!;
    if (matches.length > 1) {
      return yield* reject(
        `"${ref}" names a Thread in more than one Project: ${matches.map((row) => `${row.project}/${row.name}`).join(", ")}. Use project/name.`,
      );
    }
    return yield* reject(
      `No live Thread named "${ref}" in any Project.${suggestionSuffix(
        didYouMean(
          ref,
          rows.flatMap((candidate) => [candidate.name, `${candidate.project}/${candidate.name}`]),
        ),
      )}`,
    );
  });

  const nameTaken = (project: string, name: string) =>
    reject(
      `Project "${project}" already has a live Thread named "${name}". Pick another name, or rename or archive that Thread first.`,
    );

  /** The Thread the credentials prove, with its record: the Creator of what it creates. */
  const callerOf = Effect.fn("ThreadsModule.callerOf")(function* (from: AgentCredentials) {
    const agent = yield* authenticateAgent(sql, from);
    return (yield* threadById(agent.thread_id))!;
  });

  /** The Thread's ancestors, nearest first. */
  const ancestorsOf = Effect.fn("ThreadsModule.ancestorsOf")(function* (threadId: string) {
    const rows = yield* sql<{ readonly thread_id: string }>`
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

  /**
   * A new Thread from a Role, as `thread.create` and `thread.delegate` both make it: resolve the
   * Role for its Creator (the caller, or Ben), name it, and place it. A Child shares its Parent's
   * Workspace.
   */
  const planThread = Effect.fn("ThreadsModule.planThread")(function* (input: {
    readonly settings: Config.DaemonSettings;
    readonly project: Config.Project;
    readonly now: number;
    readonly roleName: string;
    /** What a default name starts with; the Harness's name when undefined. */
    readonly nameStem: string | undefined;
    readonly name: string | undefined;
    /** The agent creating it; undefined for Ben. */
    readonly caller: ThreadRow | undefined;
    readonly overrides: RoleOverrides;
    readonly overridesBy: "ben" | "agent";
    readonly parent: ThreadRow | undefined;
  }) {
    const { project, caller, parent } = input;
    const creator: RoleCreator =
      caller === undefined
        ? "ben"
        : { harness: caller.harness, model: caller.model, permissionMode: caller.permission_mode };
    const resolved = resolveRole({
      configDir: options.configDir,
      project,
      harnesses,
      name: input.roleName,
      creator,
      overrides: input.overrides,
      overridesBy: input.overridesBy,
    });
    if ("refused" in resolved) return yield* reject(resolved.refused);
    const { role } = resolved;
    const { harness, model, permissionMode, born } = role;
    const live = yield* liveInProject(project.name);
    const taken = new Set(live.map((row) => row.name));
    let name = input.name;
    if (name === undefined) {
      // The Role's name plus the lowest free counter (#44, story 88). With no Role named,
      // the Harness's, as before Roles.
      const stem = input.nameStem ?? harness;
      let counter = 1;
      while (taken.has(`${stem}-${counter}`)) counter++;
      name = `${stem}-${counter}`;
    } else {
      const problem = nameProblem(name);
      if (problem !== undefined) return yield* reject(problem);
      if (taken.has(name)) return yield* nameTaken(project.name, name);
    }
    const created = {
      threadId: SecureRandom.uuidV4Unsafe(),
      project: project.name,
      name,
      harness,
      model,
      permissionMode,
      // A Child works in its Parent's Workspace (a shared Workspace, #44, story 108).
      cwd: parent?.cwd ?? project.root,
      born,
      role: role.name,
      ...(role.layout === undefined ? {} : { layout: role.layout }),
      ...(Object.keys(role.launch).length === 0 ? {} : { launch: role.launch }),
      ...(role.instructions === undefined ? {} : { instructions: role.instructions }),
      creator: caller?.thread_id ?? "ben",
      ...(parent === undefined ? {} : { parent: parent.thread_id }),
      workspaceProvider: "shared",
      // A shared Child's own Delegates start from its Parent's checkouts.
      ...(parent?.workspace_checkouts == null
        ? {}
        : { workspaceCheckouts: decodeCheckouts(parent.workspace_checkouts) }),
    };
    const row: ThreadRow = {
      session_ref: null,
      thread_id: created.threadId,
      project: created.project,
      name: created.name,
      harness: created.harness,
      model: created.model,
      permission_mode: created.permissionMode,
      cwd: created.cwd,
      role: created.role,
      layout: created.layout ?? null,
      parent: parent?.thread_id ?? null,
      creator: created.creator,
      workspace_provider: "shared",
      workspace_branch: null,
      workspace_state: null,
      workspace_checkouts: parent?.workspace_checkouts ?? null,
      workspace_reason: null,
      created_at: input.now,
      archived_at: null,
    };
    return {
      created,
      row,
      isolation: role.isolation,
      result: {
        ...toView(row, input.settings),
        ...(role.steppedDownFrom === undefined ? {} : { steppedDownFrom: role.steppedDownFrom }),
      } satisfies CreateResult,
    };
  });

  /**
   * Archives one Thread, for `thread.archive` to commit with the rest of its cascade (#50): its
   * Headless part, the Requests it leaves open, and the Attention items it caused. `root` is the
   * Thread Ben archived; `handled` collects the Requests this cascade already ended, which a
   * later Thread's reads cannot see yet. Each event and effect names its Thread.
   */
  const archiveOne = Effect.fn("ThreadsModule.archiveOne")(function* (
    commandId: string,
    now: number,
    thread: ThreadRow,
    root: ThreadRow,
    handled: Set<string>,
  ) {
    const id = thread.thread_id;
    const key = id === root.thread_id ? commandId : `${commandId}:${id}`;
    const headless = yield* archiveContribution(sql, readModel, id, key);
    // A Request it can no longer answer ends, and its requester hears why (#44, story 35).
    // A requester archived in this same cascade takes nothing.
    const ended = yield* Requests.endRequestsOnArchive(
      sql,
      commandId,
      now,
      id,
      id === root.thread_id
        ? `${thread.project}/${thread.name} was archived before it replied.`
        : `${thread.project}/${thread.name} was archived with ${root.project}/${root.name}, above it, before it replied.`,
      handled,
    );
    for (const requestId of ended.handled) handled.add(requestId);
    // Its causes went with it. Messages it sent Ben stay until he reads them.
    const resolved = yield* resolveAttention(
      sql,
      {
        threadId: id,
        kinds: [
          "adapter-mismatch",
          "headless-failure",
          "effect-failed",
          "dialog-cancelled",
          "session-held",
          "lost-session",
          "approval-expired",
        ],
      },
      "The Thread was archived.",
    );
    const stamp = <A extends { readonly threadId?: string }>(item: A): A =>
      item.threadId === undefined ? { ...item, threadId: id } : item;
    // Its own isolated Workspace is removed if nothing would be lost, else kept (#53).
    const workspace = archiveCleanup(key, thread);
    return {
      events: [
        { type: THREAD_ARCHIVED, payload: {} },
        ...headless.events,
        ...resolved,
        ...ended.events,
        ...workspace.events,
      ].map(stamp),
      effects: [...headless.effects, ...ended.effects, ...workspace.effects].map(stamp),
      failedMessages: headless.failedMessages,
    };
  });

  type Planned = Effect.Success<ReturnType<typeof planThread>>;

  /**
   * An isolated Workspace for a planned Child (#44, "Workspace providers"): the Project's
   * provider, a free branch, and each Repo's start commit, read now; the Workspace itself is made
   * by an effect (`workspaces.ts`). A `shared` provider leaves the Child in the shared Workspace.
   */
  const planIsolated = Effect.fn("ThreadsModule.planIsolated")(function* (input: {
    readonly project: Config.Project;
    readonly caller: ThreadRow | undefined;
    readonly planned: Planned;
  }) {
    const { project, caller, planned } = input;
    const resolved = resolveWorkspaceSettings(project);
    if ("problem" in resolved) {
      return yield* reject(
        `Cannot create an isolated Workspace. Invalid config. ${resolved.problem}`,
      );
    }
    const settings = resolved.settings;
    if (settings.provider === "shared") {
      return {
        created: planned.created,
        result: planned.result,
        effect: undefined,
        workspace: {
          path: planned.created.cwd,
          isolation: "shared",
          provider: "shared",
          branch: null,
          state: "ready",
          note: `Project ${project.name} uses workspace_provider = "shared", so the Child shares this Workspace.`,
        } satisfies DelegateWorkspace,
      };
    }
    // The Creator's checkout of each Repo: its HEAD is the base. Ben's is the Project's own.
    const creatorCheckouts =
      caller?.workspace_checkouts == null ? [] : decodeCheckouts(caller.workspace_checkouts);
    const claimed = yield* sql<{ readonly workspace_branch: string }>`
      SELECT workspace_branch FROM threads
      WHERE workspace_branch IS NOT NULL
        AND (archived_at IS NULL OR workspace_state IN ('creating', 'ready', 'removing', 'kept'))
    `;
    const outcome = planWorkspace({
      project,
      settings,
      thread: planned.created.name,
      creatorCheckouts: project.repos.map(
        (repo) => creatorCheckouts.find((checkout) => checkout.repo === repo)?.path ?? repo,
      ),
      claimedBranches: claimed.map((row) => row.workspace_branch),
    });
    if ("problem" in outcome) {
      return yield* reject(`Cannot create an isolated Workspace. ${outcome.problem}`);
    }
    const { plan } = outcome;
    const created = {
      ...planned.created,
      cwd: plan.suggestedPath,
      workspaceProvider: plan.provider,
      workspaceBranch: plan.branch,
      workspaceState: "creating" as const,
    };
    const from =
      settings.base === undefined
        ? `${caller === undefined ? "the Project's" : "your Workspace's"} HEAD commit (${plan.bases.map((sha) => sha.slice(0, 12)).join(", ")})`
        : `${settings.base} (${plan.bases.map((sha) => sha.slice(0, 12)).join(", ")})`;
    return {
      created,
      result: {
        ...planned.result,
        cwd: plan.suggestedPath,
        workspace: {
          path: plan.suggestedPath,
          provider: plan.provider,
          branch: plan.branch,
          state: "creating",
          reason: null,
        },
      } satisfies CreateResult,
      effect: startEffect(planned.created.threadId, plan),
      workspace: {
        path: plan.suggestedPath,
        isolation: "isolated",
        provider: plan.provider,
        branch: plan.branch,
        state: "creating",
        note: `Its branch ${plan.branch} starts from ${from}. Uncommitted edits stay out of it.`,
      } satisfies DelegateWorkspace,
    };
  });

  return {
    name: "threads",
    commands: {
      [THREAD_CREATE]: command(CreatePayload, ({ payload }, { now }) =>
        Effect.gen(function* () {
          const { config, settings } = yield* loadValidConfig;
          const project = yield* projectForNewThread(config, payload);
          const caller = payload.from === undefined ? undefined : yield* callerOf(payload.from);
          const planned = yield* planThread({
            settings,
            project,
            now,
            roleName: payload.role ?? GENERAL_ROLE,
            nameStem: payload.role,
            name: payload.name,
            caller,
            overrides: {
              harness: payload.harness,
              model: payload.model,
              permissionMode: payload.permissionMode,
              born: payload.born,
            },
            overridesBy: caller === undefined ? "ben" : "agent",
            parent: undefined,
          });
          return {
            events: [{ type: THREAD_CREATED, payload: planned.created }],
            result: planned.result,
          };
        }),
      ),
      [THREAD_DELEGATE]: command(DelegatePayload, ({ threadId, payload }, { now }) =>
        Effect.gen(function* () {
          const { config, settings } = yield* loadValidConfig;
          // An agent delegates as itself, under its own lock; Ben with --parent under the
          // Parent's; Ben alone, Daemon-wide.
          const caller = payload.from === undefined ? undefined : yield* callerOf(payload.from);
          if (caller !== undefined && caller.thread_id !== threadId) {
            return yield* reject("An agent delegates from its own Thread.");
          }
          const parent = threadId === undefined ? undefined : yield* threadById(threadId);
          if (threadId !== undefined && (parent === undefined || parent.archived_at !== null)) {
            return yield* reject(
              `Thread ${threadId} is unknown or archived, so it cannot be a Parent.`,
            );
          }
          // A Child belongs to its Parent's Project in this step (#44, story 16).
          const project =
            parent === undefined
              ? yield* projectForNewThread(config, payload)
              : yield* projectForNewThread(config, { project: parent.project });
          const task = payload.task.trim();
          if (task === "") return yield* reject("The task is empty.");
          const overrides = payload.overrides ?? {};
          const planned = yield* planThread({
            settings,
            project,
            now,
            roleName: payload.role ?? project.defaultRole ?? GENERAL_ROLE,
            nameStem: payload.role ?? project.defaultRole ?? GENERAL_ROLE,
            name: payload.name,
            caller,
            overrides: {
              harness: overrides.harness,
              model: overrides.model,
              permissionMode: overrides.permissionMode,
              born: overrides.born,
              layout: overrides.layout,
              isolation: payload.isolation,
            },
            overridesBy: caller === undefined ? "ben" : "agent",
            parent,
          });
          if (harnesses.get(planned.created.harness) === undefined) {
            return yield* reject(`No Harness named ${planned.created.harness}.`);
          }
          if (caller !== undefined) {
            const limits = { ...settings.limits, ...project.limits };
            const depth = (yield* ancestorsOf(caller.thread_id)).length + 1;
            if (depth > limits.maxDelegateDepth) {
              return yield* reject(
                `max_delegate_depth (${limits.maxDelegateDepth}) refuses this Delegate: the Child would sit ${depth} levels below a Thread with no Parent. Do the work yourself, or ask Ben.`,
              );
            }
            const live = yield* sql<{ readonly name: string }>`
              SELECT name FROM threads WHERE parent = ${caller.thread_id} AND archived_at IS NULL
            `;
            if (live.length >= limits.maxLiveChildren) {
              return yield* reject(
                `max_live_children (${limits.maxLiveChildren}) refuses this Delegate: you already have ${live.length} live Children (${live.map((row) => row.name).join(", ")}). Archive finished Children (\`regent archive <name>\`) to make room.`,
              );
            }
          }
          const isolated =
            planned.isolation === "isolated"
              ? yield* planIsolated({ project, caller, planned })
              : undefined;
          const created = isolated?.created ?? planned.created;
          const requestId = `request-${SecureRandom.uuidV4Unsafe()}`;
          const opened = Requests.openRequest(
            {
              requestId,
              kind: "delegate",
              // The requester is always the Parent in this step: Ben without one.
              requester: parent?.thread_id ?? "ben",
              responder: created.threadId,
              task,
            },
            // An isolated Child gets its Request once its Workspace is ready.
            { deferSend: isolated?.effect !== undefined },
          );
          const workspace: DelegateWorkspace = isolated?.workspace ?? {
            path: created.cwd,
            isolation: "shared",
            provider: "shared",
            branch: null,
            state: "ready",
          };
          return {
            events: [{ type: THREAD_CREATED, payload: created }, ...opened.events],
            effects: [
              ...(isolated?.effect === undefined ? [] : [isolated.effect]),
              ...opened.effects,
            ],
            result: {
              status: "started",
              thread: isolated?.result ?? planned.result,
              requestId,
              workspace,
              next: DELEGATE_NEXT,
            } satisfies DelegateResult,
          };
        }),
      ),
      [THREAD_RENAME]: command(RenamePayload, ({ threadId, payload }) =>
        Effect.gen(function* () {
          const { settings } = yield* loadValidConfig;
          if (threadId === undefined) return yield* reject("Rename needs a Thread.");
          const row = yield* threadById(threadId);
          if (row === undefined) return yield* reject(`No Thread has id ${threadId}.`);
          if (row.archived_at !== null) {
            return yield* reject(
              `Thread ${row.project}/${row.name} (${row.thread_id}) is archived and cannot be renamed.`,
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
          return {
            events:
              payload.name === row.name
                ? []
                : [{ type: THREAD_RENAMED, payload: { name: payload.name } }],
            result: {
              ...(yield* viewOf({ ...row, name: payload.name }, settings)),
              previousName: row.name,
            },
          };
        }),
      ),
      [THREAD_SET]: command(SetPayload, ({ commandId, threadId, payload }) =>
        Effect.gen(function* () {
          const { settings } = yield* loadValidConfig;
          if (threadId === undefined) return yield* reject("Set needs a Thread.");
          if (payload.model === undefined && payload.permissionMode === undefined) {
            return yield* reject("Nothing to set. Pass --model, --permission-mode, or both.");
          }
          if (payload.model !== undefined && payload.model.trim() === "") {
            return yield* reject("The model cannot be empty.");
          }
          const row = yield* threadById(threadId);
          if (row === undefined) return yield* reject(`No Thread has id ${threadId}.`);
          if (row.archived_at !== null) {
            return yield* reject(
              `Thread ${row.project}/${row.name} (${row.thread_id}) is archived, so its settings cannot change.`,
            );
          }
          const model = payload.model ?? row.model;
          const permissionMode = payload.permissionMode ?? row.permission_mode;
          const changed: Array<SetResult["changed"][number]> = [];
          if (model !== row.model) changed.push({ setting: "model", from: row.model, to: model });
          if (permissionMode !== row.permission_mode) {
            changed.push({
              setting: "permissionMode",
              from: row.permission_mode,
              to: permissionMode,
            });
          }
          const updated = { ...row, model, permission_mode: permissionMode };
          // A Harness with no permission prompts only records a new mode, so it never restarts.
          const enforces = harnesses.get(row.harness)?.enforcesPermissionModes !== false;
          const live = {
            ...(model === row.model ? {} : { model }),
            ...(permissionMode === row.permission_mode || !enforces ? {} : { permissionMode }),
          };
          return {
            events:
              changed.length === 0
                ? []
                : [{ type: THREAD_SETTINGS_CHANGED, payload: { model, permissionMode } }],
            effects: Object.keys(live).length === 0 ? [] : settingsContribution(commandId, live),
            result: {
              thread: yield* viewOf(updated, settings),
              changed,
              ...(!enforces && payload.permissionMode !== undefined
                ? {
                    note: `${row.harness} records the Permission mode but does not enforce it: ${row.harness} has no permission prompts.`,
                  }
                : {}),
            } satisfies SetResult,
          };
        }),
      ),
      // Archive cascades (#44, story 61; #50): each live Child is archived, and so stopped,
      // before its Parent, all in this one transaction, under every archived Thread's lock.
      [THREAD_ARCHIVE]: command(
        ArchivePayload,
        ({ commandId, threadId }, { now }) =>
          Effect.gen(function* () {
            const { settings } = yield* loadValidConfig;
            if (threadId === undefined) return yield* reject("Archive needs a Thread.");
            const row = yield* threadById(threadId);
            if (row === undefined) return yield* reject(`No Thread has id ${threadId}.`);
            if (row.archived_at !== null) {
              return yield* reject(
                `Thread ${row.project}/${row.name} (${row.thread_id}) is already archived.`,
              );
            }
            const below = yield* liveDescendants(sql, threadId);
            const order: Array<ThreadRow> = [];
            for (const child of below) {
              const childRow = yield* threadById(child.thread_id);
              if (childRow !== undefined) order.push(childRow);
            }
            order.push(row);
            const ids = order.map((thread) => thread.thread_id);
            const attached = yield* sql<{ readonly thread_id: string }>`
              SELECT thread_id FROM attachments WHERE ${sql.in("thread_id", ids)}
            `;
            if (attached.length > 0) {
              const names = order
                .filter((thread) => attached.some((a) => a.thread_id === thread.thread_id))
                .map((thread) => `${thread.project}/${thread.name}`);
              return yield* reject(
                attached.some((a) => a.thread_id === threadId)
                  ? `Thread ${row.project}/${row.name} is Attached. Close its TUI, then archive it.`
                  : `Archiving ${row.project}/${row.name} archives the Threads below it, and ${names.join(", ")} ${names.length === 1 ? "is" : "are"} Attached. Close ${names.length === 1 ? "its TUI" : "their TUIs"}, then archive it.`,
              );
            }
            const events: Array<NewEvent> = [];
            const effects: Array<NewEffect> = [];
            const failedMessages: Array<FailedMessage> = [];
            const handled = new Set<string>();
            for (const thread of order) {
              const one = yield* archiveOne(commandId, now, thread, row, handled);
              events.push(...one.events);
              effects.push(...one.effects);
              failedMessages.push(...one.failedMessages);
            }
            return {
              events,
              effects,
              // Its Replies and failures still reach their requesters.
              cancelUnsettledEffects: {
                reason: "Thread archived.",
                threadIds: ids,
                // A Workspace being made finishes, so its cleanup sees all of it (#53).
                spareEffectTypes: [
                  Requests.REQUEST_SEND_EFFECT,
                  WORKSPACE_START_EFFECT,
                  WORKSPACE_CREATE_EFFECT,
                ],
              },
              result: {
                archived: order.map((thread) => toView({ ...thread, archived_at: now }, settings)),
                failedMessages,
              } satisfies ArchiveResult,
            };
          }),
        {
          lockThreads: ({ threadId }) =>
            threadId === undefined
              ? Effect.succeed([])
              : liveDescendants(sql, threadId).pipe(
                  Effect.map((rows) => [threadId, ...rows.map((thread) => thread.thread_id)]),
                ),
        },
      ),
    },
    projectors: {
      [THREAD_CREATED]: Effect.fn("ThreadsModule.projectThreadCreated")(function* (event) {
        const created = yield* decodeCreatedEvent(event.payload).pipe(Effect.orDie);
        yield* sql`
              INSERT INTO threads (
                thread_id, project, name, harness, model, permission_mode, cwd, created_at, born,
                role, layout, launch, role_instructions, creator, parent, workspace_provider,
                workspace_branch, workspace_state, workspace_checkouts
              ) VALUES (
                ${created.threadId}, ${created.project}, ${created.name}, ${created.harness},
                ${created.model}, ${created.permissionMode}, ${created.cwd}, ${event.occurredAt},
                ${created.born ?? "headless"}, ${created.role ?? null}, ${created.layout ?? null},
                ${created.launch === undefined ? null : yield* encodeJson(created.launch)},
                ${created.instructions ?? null}, ${created.creator ?? null},
                ${created.parent ?? null}, ${created.workspaceProvider ?? null},
                ${created.workspaceBranch ?? null}, ${created.workspaceState ?? null},
                ${created.workspaceCheckouts === undefined ? null : yield* encodeJson(created.workspaceCheckouts)}
              )
            `.pipe(
          Effect.catchIf(isLiveNameConflict, () => nameTaken(created.project, created.name)),
        );
      }),
      [THREAD_RENAMED]: Effect.fn("ThreadsModule.projectThreadRenamed")(function* (event) {
        const renamed = yield* decodeRenamedEvent(event.payload).pipe(Effect.orDie);
        const row = yield* threadById(event.threadId!);
        yield* sql`
              UPDATE threads SET name = ${renamed.name} WHERE thread_id = ${event.threadId!}
            `.pipe(Effect.catchIf(isLiveNameConflict, () => nameTaken(row!.project, renamed.name)));
      }),
      [THREAD_SETTINGS_CHANGED]: (event) => {
        const p = event.payload as { model: string; permissionMode: PermissionMode };
        return sql`
            UPDATE threads SET model = ${p.model}, permission_mode = ${p.permissionMode}
            WHERE thread_id = ${event.threadId!}
          `.pipe(Effect.asVoid);
      },
      [THREAD_ARCHIVED]: (event) =>
        sql`
            UPDATE threads SET archived_at = ${event.occurredAt} WHERE thread_id = ${event.threadId!}
          `.pipe(Effect.asVoid),
    },
    queries: {
      [ROLE_LIST]: query(Schema.Struct(Where), (input) =>
        Effect.gen(function* () {
          const config = yield* loadConfig;
          const name = yield* currentProjectName(config, input);
          const project = config.projects.find((candidate) => candidate.name === name);
          const disabled = config.projectProblems.find((problem) => problem.project === name);
          return {
            project: name ?? null,
            ...(disabled === undefined ? {} : { projectProblem: Config.formatProblem(disabled) }),
            ...listRoles({ configDir: options.configDir, project, harnesses }),
          } satisfies RoleListResult;
        }),
      ),
      [THREAD_RESOLVE]: query(RefInput, (input) =>
        Effect.gen(function* () {
          const { config, settings } = yield* loadValidConfig;
          return yield* viewOf(yield* resolve(config, input), settings);
        }),
      ),
      [THREAD_SHOW]: query(RefInput, (input) =>
        Effect.gen(function* () {
          const { config, settings } = yield* loadValidConfig;
          return yield* detailOf(yield* resolve(config, input), settings);
        }),
      ),
      [THREAD_LIST]: query(ListInput, (input) =>
        Effect.gen(function* () {
          const { config, settings } = yield* loadValidConfig;
          const project = input.all === true ? undefined : yield* currentProjectName(config, input);
          const fleet = yield* fleetOf(settings, { project, archived: input.archived === true });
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
        FleetInput,
        (input) =>
          Effect.gen(function* () {
            let { settings } = yield* loadValidConfig;
            // A config that turns invalid mid-stream keeps the last valid settings.
            const read = loadConfig.pipe(
              Effect.flatMap((config) => {
                if (!("problem" in config.settings)) settings = config.settings;
                return fleetOf(settings, { archived: input.archived === true });
              }),
              NodeSqliteClient.readOnly,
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
