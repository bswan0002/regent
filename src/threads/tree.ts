/**
 * The parent tree (#44, "Thread record and parents"): a Thread's live descendants, for the stop
 * and archive cascades (#50). A move (#850) refuses a parent at or below the Thread, so the tree has
 * no cycles. Who may act on a Thread does not depend on the tree: the user and every agent may act
 * on any (ADR-0020).
 *
 * Prior art, t3code at commit 73c1866: `stopDelegatedTasks` (`ThreadManagementService.ts:1815-1910`)
 * walks a thread's app-owned subagents recursively, one read per thread. Deviation: regent reads
 * the subtree in one recursive query, since its parents are a column on the Thread.
 */
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { ThreadRow } from "./row.ts";

export type TreeThread = Pick<ThreadRow, "thread_id" | "project" | "name" | "parent">;

/**
 * The live (not archived) descendants of `root`, depth first with each child before its parent,
 * so a cascade reaches the leaves first. `root` itself is not included.
 */
export const liveDescendants = Effect.fn("tree.liveDescendants")(function* (
  sql: SqlClient.SqlClient,
  root: string,
) {
  const rows = yield* sql<TreeThread>`
    WITH RECURSIVE below(thread_id) AS (
      SELECT thread_id FROM threads WHERE parent = ${root} AND archived_at IS NULL
      UNION
      SELECT t.thread_id FROM threads t JOIN below b ON t.parent = b.thread_id
      WHERE t.archived_at IS NULL
    )
    SELECT t.thread_id, t.project, t.name, t.parent FROM threads t
    JOIN below b ON b.thread_id = t.thread_id
    ORDER BY t.rowid
  `;
  const children = new Map<string, Array<TreeThread>>();
  for (const row of rows) {
    const siblings = children.get(row.parent ?? "") ?? [];
    siblings.push(row);
    children.set(row.parent ?? "", siblings);
  }
  const ordered: Array<TreeThread> = [];
  const visit = (id: string) => {
    for (const child of children.get(id) ?? []) {
      visit(child.thread_id);
      ordered.push(child);
    }
  };
  visit(root);
  return ordered;
});

/** A Thread as a sentence names it. */
export type Named = Pick<ThreadRow, "thread_id" | "project" | "name">;
