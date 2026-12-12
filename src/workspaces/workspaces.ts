/**
 * Isolated workspaces in the engine (#53): the names the Threads and workspaces modules share, and
 * the helpers their deciders call, as `attention.ts` and `requests.ts` are called.
 *
 * An isolated workspace is made by an effect after the create commits, never by a decider:
 * `thread.create` records the child with its workspace `creating` and the Request open but not
 * sent, and enqueues `workspace.create`. The effect runs the provider and reports back with
 * `workspace.created`, whose decider marks it `ready` and sends the Request, or `failed`, which
 * fails its Request, archives the child as `regent archive` would (#620), and leaves no workspace
 * behind. Clients wait for that
 * outcome on the `workspace.settled` stream, so a create whose workspace fails still fails.
 * The effect is replay-safe: a daemon restart mid-creation re-runs it, and it adopts what the
 * first run made.
 *
 * Archiving a Thread (and each Thread an archive cascades to) asks for `workspace.cleanup`, which
 * inspects the workspace and removes it only when clean and merged or pushed, else keeps it and
 * raises `workspace-kept`. `regent workspace rm` asks for the same effect with the user's `--force`.
 *
 * Unarchiving a Thread (#566) whose checkouts are gone marks its workspace `creating` and enqueues
 * `workspace.restore` on the Thread, which makes them again (`providers.ts` `restoreWorkspace`)
 * and reports with `workspace.created`, as a creation does: `ready`, or `failed`, which archives
 * the Thread again, with every consequence of an archive: what reached it since its unarchive
 * ends. A delivery to it queues behind the restore on the same Thread.
 *
 * Deviations, from t3code at commit 73c1866 and from #44:
 * - t3code's `ThreadLaunchService` claims the thread first and prepares its folder in a forked
 *   fiber, reporting a failure on the thread. regent's create waits for the workspace, so its
 *   caller learns of a failure from the create itself (#44, story 107). The cost: an isolated
 *   create returns once its workspace is made, not at once (story 2), for up to the 10-minute
 *   command timeout.
 * - "No Thread remains" (#44) holds for live Threads: the child is archived, its workspace
 *   `failed`, and its name free. Its record stays, as every archived Thread's does, so `show`
 *   still explains it.
 * - A creation re-run after a daemon restart adopts a worktree already on the branch instead of
 *   running the user's command again, so work their command does after making the worktree is skipped.
 *   Re-running would fail on the existing branch instead.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { eventDefinition, newEvent } from "../engine/Event.ts";
import type { NewEffect, NewEvent } from "../engine/Module.ts";
import type { ThreadRow } from "../threads/row.ts";
import { qualifiedName } from "../threads/vocabulary.ts";
import { Checkout, type WorkspacePlan } from "./providers.ts";

/** A workspace's lifecycle. Shared workspaces are always `ready` and never removed. */
export const WorkspaceState = Schema.Literals([
  "creating",
  "ready",
  "failed",
  "removing",
  "removed",
  "kept",
]);
export type WorkspaceState = typeof WorkspaceState.Type;

export const WorkspaceReady = eventDefinition("workspace.ready", {
  payload: Schema.Struct({
    threadId: Schema.String,
    path: Schema.String,
    checkouts: Schema.Array(Checkout),
  }),
});
export const WorkspaceFailed = eventDefinition("workspace.failed", {
  payload: Schema.Struct({ threadId: Schema.String, reason: Schema.String }),
});
export const WorkspaceRemoving = eventDefinition("workspace.removing", {
  payload: Schema.Struct({ threadId: Schema.String }),
});
export const WorkspaceRemoved = eventDefinition("workspace.removed", {
  payload: Schema.Struct({ threadId: Schema.String }),
});
export const WorkspaceKept = eventDefinition("workspace.kept", {
  payload: Schema.Struct({ threadId: Schema.String, reason: Schema.String }),
});
/** `regent unarchive` (#566) makes a removed workspace again: it is `creating` until reported. */
export const WorkspaceRestoring = eventDefinition("workspace.restoring", {
  payload: Schema.Struct({ threadId: Schema.String }),
});

/** Every workspace event above: the settled stream reads the workspace again after each. */
export const WORKSPACE_EVENTS = [
  WorkspaceReady,
  WorkspaceFailed,
  WorkspaceRemoving,
  WorkspaceRemoved,
  WorkspaceKept,
  WorkspaceRestoring,
];

/**
 * Hands a planned workspace to its Thread (dispatches `WORKSPACE_BEGIN` on it), so the creation
 * runs on the child's effect queue, not on its parent's, which it would block.
 */
export const WORKSPACE_START_EFFECT = "workspace.start";
/** Queues the create effect on the Thread itself. */
export const WORKSPACE_BEGIN = "workspace.begin";
/** Runs the provider's `create`, then dispatches `WORKSPACE_CREATED`. */
export const WORKSPACE_CREATE_EFFECT = "workspace.create";
/** Inspects and removes (or keeps) a workspace, then dispatches `WORKSPACE_CLEANED`. */
export const WORKSPACE_CLEANUP_EFFECT = "workspace.cleanup";
/**
 * Makes an unarchived Thread's workspace again at its recorded checkouts (#566), then dispatches
 * `WORKSPACE_CREATED`, as the create effect does.
 */
export const WORKSPACE_RESTORE_EFFECT = "workspace.restore";

/** The create effect's report. */
export const WORKSPACE_CREATED = "workspace.created";
/** The cleanup effect's report. */
export const WORKSPACE_CLEANED = "workspace.cleaned";
/** `regent workspace rm <thread> [--force]`. The user only. */
export const WORKSPACE_REMOVE = "workspace.remove";

/** One event when a Thread's workspace leaves `creating` or `removing`. */
export const WORKSPACE_SETTLED = "workspace.settled";
/** Finds a Thread by ref among those with a workspace to remove, archived ones included. */
export const WORKSPACE_FIND = "workspace.find";

/** How a workspace stands, as the settled stream and Thread views report it. */
export const WorkspaceStatus = Schema.Struct({
  threadId: Schema.String,
  state: WorkspaceState,
  path: Schema.String,
  provider: Schema.String,
  branch: Schema.NullOr(Schema.String),
  /** Why it failed, or why it was kept. */
  reason: Schema.NullOr(Schema.String),
});
export type WorkspaceStatus = typeof WorkspaceStatus.Type;

export const isSettled = (state: WorkspaceState) => state !== "creating" && state !== "removing";

/** What `thread.create` enqueues for an isolated child. */
export const startEffect = (threadId: string, plan: WorkspacePlan): NewEffect => ({
  id: `effect:workspace:start:${threadId}`,
  type: WORKSPACE_START_EFFECT,
  payload: { threadId, plan },
});

export const createEffect = (threadId: string, plan: WorkspacePlan): NewEffect => ({
  id: `effect:workspace:create:${threadId}`,
  type: WORKSPACE_CREATE_EFFECT,
  payload: { plan },
});

/**
 * Asks for a cleanup of `threadId`'s workspace. `force` and `explicit` come from `regent
 * workspace rm`. The Thread is in the payload, so an archive that cascades from another Thread's
 * command can ask for it.
 */
export const cleanupEffect = (
  commandId: string,
  input: { readonly threadId: string; readonly force: boolean; readonly explicit: boolean },
): NewEffect => ({
  id: `effect:workspace:cleanup:${commandId}:${input.threadId}`,
  type: WORKSPACE_CLEANUP_EFFECT,
  payload: input,
});

/** The columns a workspace contribution reads. */
export type WorkspaceRow = Pick<ThreadRow, "workspace_provider" | "workspace_state">;

/** Whether regent may ever remove this Thread's workspace: it made it, and it is not gone. */
export const removable = (row: WorkspaceRow) =>
  row.workspace_provider !== null &&
  row.workspace_provider !== "shared" &&
  row.workspace_state !== "removed" &&
  row.workspace_state !== "failed";

/**
 * What archiving a Thread adds for its workspace (#44, story 110): a cleanup of its own isolated
 * workspace. Never for a shared one (story 113). `thread.archive` calls it per Thread it archives.
 */
export const archiveCleanup = (
  commandId: string,
  row: WorkspaceRow & Pick<ThreadRow, "thread_id">,
): { readonly events: ReadonlyArray<NewEvent>; readonly effects: ReadonlyArray<NewEffect> } =>
  // One still being made is cleaned up once made: `workspace.created` sees the archive.
  !removable(row) || row.workspace_state === "removing" || row.workspace_state === "creating"
    ? { events: [], effects: [] }
    : {
        events: [newEvent(WorkspaceRemoving, { threadId: row.thread_id })],
        effects: [
          cleanupEffect(commandId, { threadId: row.thread_id, force: false, explicit: false }),
        ],
      };

/**
 * What unarchiving a Thread (#566) adds for its own isolated workspace: nothing when every
 * checkout is on disk, beyond marking a kept one `ready` again; else a restore, queued on the
 * Thread itself, so a delivery to it waits until the workspace is back. `checkouts` is the
 * recorded checkouts of a workspace that was made once.
 */
export const unarchiveWorkspace = (
  commandId: string,
  row: WorkspaceRow & Pick<ThreadRow, "thread_id" | "cwd">,
  checkouts: ReadonlyArray<Checkout>,
  onDisk: (path: string) => boolean,
): { readonly events: ReadonlyArray<NewEvent>; readonly effects: ReadonlyArray<NewEffect> } => {
  const threadId = row.thread_id;
  if (onDisk(row.cwd) && checkouts.every((checkout) => onDisk(checkout.path))) {
    return {
      events:
        row.workspace_state === "ready"
          ? []
          : [newEvent(WorkspaceReady, { threadId, path: row.cwd, checkouts })],
      effects: [],
    };
  }
  return {
    events: [newEvent(WorkspaceRestoring, { threadId })],
    effects: [
      {
        id: `effect:workspace:restore:${commandId}`,
        type: WORKSPACE_RESTORE_EFFECT,
        payload: {
          threadId,
          missing: checkouts.flatMap((checkout) => (onDisk(checkout.path) ? [] : [checkout.path])),
        },
      },
    ],
  };
};

/** The Thread, other than `except`, whose isolated workspace `cwd` is: a live one first, then the newest. */
export const workspaceOwner = (sql: SqlClient.SqlClient, cwd: string, except: string) =>
  sql<ThreadRow>`
    SELECT * FROM threads
    WHERE cwd = ${cwd} AND thread_id <> ${except}
      AND workspace_provider IS NOT NULL AND workspace_provider <> 'shared'
    ORDER BY archived_at IS NULL DESC, created_at DESC, rowid DESC LIMIT 1
  `.pipe(Effect.map((rows) => rows[0]));

/**
 * The live Threads still working in an archived Thread's workspace, such as shared children that
 * moved away from it (#850), as `alpha:a, alpha:b still work`. Undefined for none.
 */
export const stillWorkingIn = Effect.fn("workspaces.stillWorkingIn")(function* (
  sql: SqlClient.SqlClient,
  row: Pick<ThreadRow, "thread_id" | "cwd">,
) {
  const working = yield* sql<Pick<ThreadRow, "project" | "name">>`
    SELECT project, name FROM threads
    WHERE cwd = ${row.cwd} AND thread_id <> ${row.thread_id} AND archived_at IS NULL
    ORDER BY rowid
  `;
  if (working.length === 0) return undefined;
  return `${working.map(qualifiedName).join(", ")} still ${working.length === 1 ? "works" : "work"}`;
});

/** The `workspace-kept` attention item's cause key for a Thread. */
export const keptCause = (threadId: string) => `workspace-kept:${threadId}`;

export type { Checkout };
