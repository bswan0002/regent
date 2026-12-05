/**
 * The Thread row (#612): one type with every column of `threads`, the two reads of it by id, and
 * the four questions about a Thread's state. A leaf: it imports nothing at runtime from the
 * Threads, headless, attach, requests or workspaces modules, so any of them can import it.
 *
 * A reader that needs fewer columns takes a `Pick` of the row. A statement that filters or joins
 * Threads stays explicit SQL in its decider (ADR-0008), and tests the columns as the predicates
 * below do. How a Thread is named in text is the vocabulary module's (`./vocabulary.ts`).
 */
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { HarnessName } from "../harness/HarnessDefinition.ts";
import type { WorkspaceState } from "../workspaces/workspaces.ts";
import type { PermissionMode } from "./vocabulary.ts";

/** A row of `threads`, every column as the table holds it. */
export interface ThreadRow {
  readonly thread_id: string;
  readonly project: string;
  readonly name: string;
  readonly harness: HarnessName;
  /** None until its harness reports the one it runs, when nothing named a model (#245). */
  readonly model: string | null;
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
  /** When regent's lease on the current session was last released. */
  readonly session_left_at: number | null;
  /** The role the Thread was created from; null before roles (#47). */
  readonly role: string | null;
  /** The role's layout command, a JSON argv, which attach runs instead of the project's. */
  readonly layout: string | null;
  /** The role's `[launch]` table, as JSON, as the Thread was created with it. */
  readonly launch: string | null;
  readonly role_instructions: string | null;
  readonly parent: string | null;
  /** Who created it: a Thread's id, `human`, or a hook's sender; null before #48. */
  readonly creator: string | null;
  /** What the next delivered prompt opens with: who stopped the Thread, and why (#50). */
  readonly pending_note: string | null;
  readonly workspace_provider: string | null;
  readonly workspace_branch: string | null;
  readonly workspace_state: WorkspaceState | null;
  readonly workspace_checkouts: string | null;
  readonly workspace_reason: string | null;
}

/** The Thread with this id, whole, or undefined when no Thread has it. */
export const readThread = (sql: SqlClient.SqlClient, threadId: string) =>
  sql<ThreadRow>`SELECT * FROM threads WHERE thread_id = ${threadId}`.pipe(
    Effect.map((rows): ThreadRow | undefined => rows[0]),
  );

/** The Threads with these ids, whole, in one query. An id no Thread has is left out. */
export const readThreads = (sql: SqlClient.SqlClient, threadIds: ReadonlyArray<string>) =>
  threadIds.length === 0
    ? Effect.succeed<ReadonlyArray<ThreadRow>>([])
    : sql<ThreadRow>`SELECT * FROM threads WHERE ${sql.in("thread_id", threadIds)}`;

type Archivable = Pick<ThreadRow, "archived_at">;
type Settleable = Pick<ThreadRow, "archived_at" | "settled_at">;

/*
 * Each predicate's column test, the reference for SQL that filters or joins Threads:
 *
 *   live      the row exists, and archived_at IS NULL
 *   archived  the row exists, and archived_at IS NOT NULL
 *   settled   archived_at IS NULL AND settled_at IS NOT NULL
 *   in play   archived_at IS NULL AND settled_at IS NULL
 *
 * A missing Thread answers no to all four. An archived Thread keeps its settled time, and is
 * neither settled nor in play. Each narrows its argument to a row with those columns.
 */

/** A Thread that is not archived. "Unknown or archived" is `!isLive`. */
export const isLive = <T extends Archivable>(
  thread: T | undefined,
): thread is T & { readonly archived_at: null } =>
  thread !== undefined && thread.archived_at === null;

export const isArchived = <T extends Archivable>(
  thread: T | undefined,
): thread is T & { readonly archived_at: number } =>
  thread !== undefined && thread.archived_at !== null;

/** A live Thread that is done for now (#511). */
export const isSettled = <T extends Settleable>(
  thread: T | undefined,
): thread is T & { readonly archived_at: null; readonly settled_at: number } =>
  isLive(thread) && thread.settled_at !== null;

/** A live Thread that is not settled: the default views show it. */
export const isInPlay = <T extends Settleable>(
  thread: T | undefined,
): thread is T & { readonly archived_at: null; readonly settled_at: null } =>
  isLive(thread) && thread.settled_at === null;
