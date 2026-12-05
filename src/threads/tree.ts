/**
 * The parent tree (#44, "Thread record and parents"): a Thread's live descendants, for the stop
 * and archive cascades (#50), and its ancestors, for who may stop, attach, detach, rename, or
 * archive it. Parents are fixed at
 * creation in step 4, so the tree has no cycles. An agent may also attach a Thread it created.
 *
 * Prior art, t3code at commit 73c1866: `stopDelegatedTasks` (`ThreadManagementService.ts:1815-1910`)
 * walks a thread's app-owned subagents recursively, one read per thread. Deviation: regent reads
 * the subtree in one recursive query, since its parents are a column on the Thread.
 */
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { CommandRejected } from "../engine/Module.ts";
import type { ThreadRow } from "./row.ts";
import { qualifiedName } from "./vocabulary.ts";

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

/** The ids of every Thread above `threadId` in its parent chain, nearest first. */
export const ancestorsOf = Effect.fn("tree.ancestorsOf")(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
) {
  const rows = yield* sql<{ readonly thread_id: string }>`
    WITH RECURSIVE above(thread_id, depth) AS (
      SELECT parent, 1 FROM threads WHERE thread_id = ${threadId} AND parent IS NOT NULL
      UNION
      SELECT t.parent, a.depth + 1 FROM threads t JOIN above a ON t.thread_id = a.thread_id
      WHERE t.parent IS NOT NULL
    )
    SELECT thread_id FROM above ORDER BY depth
  `;
  return rows.map((row) => row.thread_id);
});

/** A Thread as a refusal names it. */
export type Named = Pick<ThreadRow, "thread_id" | "project" | "name">;

/**
 * Refuses an agent's `verb` of `target` unless `target` is one of the agent's descendants. An agent
 * may also attach a Thread it created (#593), such as with `regent new --attach` from its shell.
 */
export const refuseUnlessDescendant = Effect.fn("tree.refuseUnlessDescendant")(function* (
  sql: SqlClient.SqlClient,
  agent: Named,
  target: Named,
  verb: "attach" | "detach" | "rename" | "archive" | "unarchive" | "settle" | "unsettle",
) {
  if ((yield* ancestorsOf(sql, target.thread_id)).includes(agent.thread_id)) return;
  const orCreated = verb === "attach";
  if (orCreated) {
    const created = yield* sql`
      SELECT 1 FROM threads WHERE thread_id = ${target.thread_id} AND creator = ${agent.thread_id}
    `;
    if (created.length > 0) return;
  }
  const asker = qualifiedName(agent);
  const targetName = qualifiedName(target);
  return yield* new CommandRejected({
    reason: orCreated
      ? `Thread ${targetName} is not a descendant of ${asker}, nor did ${asker} create it, so ${asker} cannot ${verb} it: an agent may ${verb} only the Threads it created, its own children, and their descendants.`
      : `Thread ${targetName} is not a descendant of ${asker}, so ${asker} cannot ${verb} it: an agent may ${verb} only its own children and their descendants.`,
  });
});
