/**
 * The Thread row (#612). A leaf, so any module can import it. A statement that filters or joins
 * Threads stays explicit SQL in its decider (ADR-0008), and tests the columns as the predicates do.
 */
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { HarnessName } from "../harness/HarnessDefinition.ts";
import type { WorkspaceState } from "../workspaces/workspaces.ts";
import type { PermissionMode } from "./vocabulary.ts";

export interface ThreadRow {
  readonly thread_id: string;
  readonly project: string;
  readonly name: string;
  readonly harness: HarnessName;
  /** None until its harness reports the one it runs, when nothing named a model (#245). */
  readonly model: string | null;
  /** In its harness's own words (#808); null: the harness's own default. */
  readonly effort: string | null;
  readonly permission_mode: PermissionMode;
  /** Where the Thread runs: its workspace, or the directory of one outside any project. */
  readonly cwd: string;
  readonly created_at: number;
  readonly archived_at: number | null;
  /** When it was settled (#511); null while it is in play. An archived Thread keeps it. */
  readonly settled_at: number | null;
  readonly session_ref: string | null;
  readonly session_ending: string | null;
  readonly session_ending_generation: string | null;
  readonly session_held: string | null;
  readonly session_released: string | null;
  readonly session_seed: string | null;
  /** 1: a context reminder, made when the prompt is, follows the seed (#851). */
  readonly seed_reminds: number;
  /** When regent's lease on the current session was last released. */
  readonly session_left_at: number | null;
  /** The role the Thread was created from; null before roles (#47). */
  readonly role: string | null;
  /** The role's layout command, a JSON argv, which attach runs instead of the project's. */
  readonly layout: string | null;
  /** The role's `[launch]` table, as JSON, as the Thread was created with it. */
  readonly launch: string | null;
  /** The harness the `launch` args are for, once the Thread changed harness (#851). */
  readonly launch_harness: string | null;
  readonly role_instructions: string | null;
  readonly parent: string | null;
  /** Who created it: a Thread's id, `human`, or a hook's sender; null before #48. */
  readonly creator: string | null;
  /** What the next delivered prompt opens with: who stopped the Thread, and why (#50). */
  readonly pending_note: string | null;
  /** The harness swap it waits for (#851), a `PendingSwap` as JSON. */
  readonly pending_swap: string | null;
  /** What its last harness swap left, until the new harness completes a turn: a `SwapOrigin`. */
  readonly swapped_from: string | null;
  readonly workspace_provider: string | null;
  readonly workspace_branch: string | null;
  /** 1 when Regent made the branch (#780), so `regent rename` may rename it; 0 when adopted or unknown. */
  readonly workspace_branch_made: number;
  readonly workspace_state: WorkspaceState | null;
  readonly workspace_checkouts: string | null;
  readonly workspace_reason: string | null;
}

export const readThread = (
  sql: SqlClient.SqlClient,
  threadId: string,
): Effect.Effect<ThreadRow | undefined, SqlError> =>
  sql<ThreadRow>`SELECT * FROM threads WHERE thread_id = ${threadId}`.pipe(
    Effect.map((rows) => rows[0]),
  );

/** In one query. An id no Thread has is left out. */
export const readThreads = (
  sql: SqlClient.SqlClient,
  threadIds: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<ThreadRow>, SqlError> =>
  threadIds.length === 0
    ? Effect.succeed<ReadonlyArray<ThreadRow>>([])
    : sql<ThreadRow>`SELECT * FROM threads WHERE ${sql.in("thread_id", threadIds)}`;

type ArchivedColumn = Pick<ThreadRow, "archived_at">;
type TimeColumns = Pick<ThreadRow, "archived_at" | "settled_at">;

/*
 * Each predicate's column test, the reference for SQL. A missing Thread is none of the four.
 *   live      archived_at IS NULL
 *   archived  archived_at IS NOT NULL
 *   settled   archived_at IS NULL AND settled_at IS NOT NULL
 *   in play   archived_at IS NULL AND settled_at IS NULL
 */

/** "Unknown or archived" is `!isLive`. */
export const isLive = <T extends ArchivedColumn>(
  thread: T | undefined,
): thread is T & { readonly archived_at: null } =>
  thread !== undefined && thread.archived_at === null;

export const isArchived = <T extends ArchivedColumn>(
  thread: T | undefined,
): thread is T & { readonly archived_at: number } =>
  thread !== undefined && thread.archived_at !== null;

/** An archived Thread keeps its settled time, and is not settled. */
export const isSettled = <T extends TimeColumns>(
  thread: T | undefined,
): thread is T & { readonly archived_at: null; readonly settled_at: number } =>
  isLive(thread) && thread.settled_at !== null;

export const isInPlay = <T extends TimeColumns>(
  thread: T | undefined,
): thread is T & { readonly archived_at: null; readonly settled_at: null } =>
  isLive(thread) && thread.settled_at === null;
