/**
 * Isolated Workspaces in the engine (#53): the names the Threads and Workspaces modules share, and
 * the helpers their deciders call, as `attention.ts` and `requests.ts` are called.
 *
 * An isolated Workspace is made by an effect after the Delegate commits, never by a decider:
 * `thread.delegate` records the Child with its Workspace `creating` and the Request open but not
 * sent, and enqueues `workspace.create`. The effect runs the provider and reports back with
 * `workspace.created`, whose decider marks it `ready` and sends the Request, or `failed`, which
 * archives the Child, drops its Request, and leaves no Workspace behind. Clients wait for that
 * outcome on the `workspace.settled` stream, so a Delegate whose Workspace fails still fails.
 * The effect is replay-safe: a Daemon restart mid-creation re-runs it, and it adopts what the
 * first run made.
 *
 * Archiving a Thread (and each Thread an archive cascades to) asks for `workspace.cleanup`, which
 * inspects the Workspace and removes it only when clean and merged or pushed, else keeps it and
 * raises `workspace-kept`. `regent workspace rm` asks for the same effect with the user's `--force`.
 *
 * Deviations, from t3code at commit 73c1866 and from #44:
 * - t3code's `ThreadLaunchService` claims the thread first and prepares its folder in a forked
 *   fiber, reporting a failure on the thread. regent's Delegate waits for the Workspace, so its
 *   caller learns of a failure from the Delegate itself (#44, story 107). The cost: an isolated
 *   Delegate returns once its Workspace is made, not at once (story 2), for up to the 10-minute
 *   command timeout.
 * - "No Thread remains" (#44) holds for live Threads: the Child is archived, its Workspace
 *   `failed`, and its name free. Its record stays, as every archived Thread's does, so `show`
 *   still explains it.
 * - A creation re-run after a Daemon restart adopts a worktree already on the branch instead of
 *   running the user's command again, so work their command does after making the worktree is skipped.
 *   Re-running would fail on the existing branch instead.
 */
import * as Schema from "effect/Schema";
import { eventDefinition, newEvent } from "../engine/Event.ts";
import type { NewEffect, NewEvent } from "../engine/Module.ts";
import { Checkout, type WorkspacePlan } from "./providers.ts";

/** A Workspace's lifecycle. Shared Workspaces are always `ready` and never removed. */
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

/** Every Workspace event above: the settled stream reads the Workspace again after each. */
export const WORKSPACE_EVENTS = [
  WorkspaceReady,
  WorkspaceFailed,
  WorkspaceRemoving,
  WorkspaceRemoved,
  WorkspaceKept,
];

/**
 * Hands a planned Workspace to its Thread (dispatches `WORKSPACE_BEGIN` on it), so the creation
 * runs on the Child's effect queue, not on its Parent's, which it would block.
 */
export const WORKSPACE_START_EFFECT = "workspace.start";
/** Queues the create effect on the Thread itself. */
export const WORKSPACE_BEGIN = "workspace.begin";
/** Runs the provider's `create`, then dispatches `WORKSPACE_CREATED`. */
export const WORKSPACE_CREATE_EFFECT = "workspace.create";
/** Inspects and removes (or keeps) a Workspace, then dispatches `WORKSPACE_CLEANED`. */
export const WORKSPACE_CLEANUP_EFFECT = "workspace.cleanup";

/** The create effect's report. */
export const WORKSPACE_CREATED = "workspace.created";
/** The cleanup effect's report. */
export const WORKSPACE_CLEANED = "workspace.cleaned";
/** `regent workspace rm <thread> [--force]`. The user only. */
export const WORKSPACE_REMOVE = "workspace.remove";

/** One event when a Thread's Workspace leaves `creating` or `removing`. */
export const WORKSPACE_SETTLED = "workspace.settled";
/** Finds a Thread by ref among those with a Workspace to remove, archived ones included. */
export const WORKSPACE_FIND = "workspace.find";

/** How a Workspace stands, as the settled stream and Thread views report it. */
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

/** What `thread.delegate` enqueues for an isolated Child. */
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
 * Asks for a cleanup of `threadId`'s Workspace. `force` and `explicit` come from `regent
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

/** The columns a Workspace contribution reads. */
export interface WorkspaceRow {
  readonly workspace_provider: string | null;
  readonly workspace_state: WorkspaceState | null;
}

/** Whether regent may ever remove this Thread's Workspace: it made it, and it is not gone. */
export const removable = (row: WorkspaceRow) =>
  row.workspace_provider !== null &&
  row.workspace_provider !== "shared" &&
  row.workspace_state !== "removed" &&
  row.workspace_state !== "failed";

/**
 * What archiving a Thread adds for its Workspace (#44, story 110): a cleanup of its own isolated
 * Workspace. Never for a shared one (story 113). `thread.archive` calls it per Thread it archives.
 */
export const archiveCleanup = (
  commandId: string,
  row: WorkspaceRow & { readonly thread_id: string },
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

/** The `workspace-kept` Attention item's cause key for a Thread. */
export const keptCause = (threadId: string) => `workspace-kept:${threadId}`;

export type { Checkout };
