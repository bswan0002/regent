/**
 * The archive cascade (#50), as functions that decide for the two commands that archive a Thread:
 * `thread.archive` (`regent archive`, a hook's, an agent's), and `workspace.created` when a
 * Thread's workspace could not be made, at its birth or on its unarchive (#620). Both archive
 * through here, so a Thread archived for a failed workspace loses everything `regent archive`
 * would end: its headless part (`archiveContribution`), the Requests it leaves open
 * (`endRequestsOnArchive`), the attention items it caused, its live descendants, its pending
 * waits (#716), and its pending effects. The caller holds the subtree's locks (`subtreeLocks`), stages nothing of its
 * own between the Threads, and returns `cancel` as its decision's `cancelPendingEffects`.
 *
 * What stays with `thread.archive`: refusing an archived Thread, `--if-idle`, and closing or
 * refusing attached TUIs and waiting for them to close (#513). A failed workspace can neither
 * refuse nor wait, so it archives the subtree whatever is attached: an attach still waiting for
 * the workspace ends on `workspace.failed` (#581), and `endDescendantAttaches` asks each attached
 * descendant's TUI to close, as the Daemon (#651). Its detach finds the Thread archived, so
 * nothing goes back to headless (`../attach/detach.ts`).
 *
 * This follows ADR-0008's "only deciders stage": the cascade is a function that decides for its
 * command, as Detach and the stop cascade are, so the failure archives in the transaction that
 * records it, with no live moment between a failed workspace and its archive.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import * as Phase from "../attach/phase.ts";
import { resolveAttention } from "../attention/attention.ts";
import { eventDefinition, newEvent } from "../engine/Event.ts";
import { type NewEffect, stage } from "../engine/Module.ts";
import { archiveContribution, type FailedMessage } from "../headless/HeadlessModule.ts";
import * as ReadModel from "../headless/readModel.ts";
import * as Requests from "../requests/requests.ts";
import { cancelWaitsOf } from "../waits/waits.ts";
import { archiveCleanup, type WorkspaceRow } from "../workspaces/workspaces.ts";
import type { ThreadRow } from "./row.ts";
import { liveDescendants } from "./tree.ts";
import { qualifiedName } from "./vocabulary.ts";

/**
 * Staged only by the archive cascade below. `by` is who archived it: `human`, `hook:<name>`, or
 * the archiving agent's Thread id (ADR-0020); absent for the Daemon's own archive and older events.
 */
export const ThreadArchived = eventDefinition("thread.archived", {
  payload: Schema.Struct({ by: Schema.optionalKey(Schema.String) }),
});

/** The columns the cascade reads of each Thread it archives. */
export type ArchiveRow = WorkspaceRow & Pick<ThreadRow, "thread_id" | "project" | "name">;

/** The Thread and its live descendants: the locks an archive of it holds. */
export const subtreeLocks = (sql: SqlClient.SqlClient, threadId: string) =>
  liveDescendants(sql, threadId).pipe(
    Effect.map((rows) => [threadId, ...rows.map((thread) => thread.thread_id)]),
  );

/**
 * `root`'s live descendants, each child before its parent, then `root`: the archive's order.
 * `read` loads each descendant's row, so a caller gets back rows of its own type.
 */
export const archiveOrder = Effect.fn("archive.archiveOrder")(function* <R extends ArchiveRow, E>(
  sql: SqlClient.SqlClient,
  root: R,
  read: (threadId: string) => Effect.Effect<R | undefined, E>,
) {
  const order: Array<R> = [];
  for (const child of yield* liveDescendants(sql, root.thread_id)) {
    const row = yield* read(child.thread_id);
    if (row !== undefined) order.push(row);
  }
  order.push(root);
  return order;
});

/**
 * Ends the attach of each descendant in `order`, as the Daemon (#651). The effects that carry a
 * closing attach to its end outlive the archive. The root's attach waits for the failed workspace,
 * and `workspace.failed` ends it (#581).
 */
export const endDescendantAttaches = Effect.fn("archive.endDescendantAttaches")(function* (
  sql: SqlClient.SqlClient,
  order: ReadonlyArray<ArchiveRow>,
  root: ArchiveRow,
) {
  const phases = Phase.make(sql);
  for (const thread of order) {
    if (thread.thread_id === root.thread_id) continue;
    const s = yield* phases.snapshot(thread.thread_id);
    if (s === undefined) continue;
    const { events } = Phase.end(
      s,
      { requestedBy: "daemon" },
      "its Thread was archived before its TUI opened",
    );
    yield* stage(events.map((event) => ({ ...event, threadId: thread.thread_id })));
  }
});

/**
 * Archives one Thread: its headless part, the Requests it leaves open, and the attention items it
 * caused. `root` is the Thread the archive was for. It stages its events, so a later Thread's
 * reads see a Request it ended as ended. Each event and effect names its Thread.
 */
const archiveOne = Effect.fn("archive.archiveOne")(function* (
  sql: SqlClient.SqlClient,
  readModel: ReadModel.ReadModel,
  input: {
    readonly commandId: string;
    readonly now: number;
    readonly thread: ArchiveRow;
    readonly root: ArchiveRow;
    readonly rootReason: string;
    readonly by?: string | undefined;
  },
) {
  const { commandId, now, thread, root } = input;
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
      ? input.rootReason
      : `${qualifiedName(thread)} was archived with ${qualifiedName(root)}, above it, before it replied.`,
  );
  // Its causes went with it. Messages it sent the user stay until they read them.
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
        "swap-failed",
        "approval-expired",
        "directory-missing",
        "turn-failed",
      ],
    },
    "The Thread was archived.",
  );
  const stamp = <A extends { readonly threadId?: string | null }>(item: A): A =>
    item.threadId === undefined ? { ...item, threadId: id } : item;
  // Its own isolated workspace is removed if nothing would be lost, else kept (#53).
  const workspace = archiveCleanup(key, thread);
  // Its waits are cancelled; their ends find it archived, so none wakes it (#716).
  const waits = yield* cancelWaitsOf(sql, id, `${qualifiedName(thread)} was archived`);
  yield* stage(
    [
      newEvent(ThreadArchived, input.by === undefined ? {} : { by: input.by }),
      ...headless.events,
      ...resolved,
      ...ended.events,
      ...workspace.events,
    ].map(stamp),
  );
  return {
    effects: [...headless.effects, ...ended.effects, ...workspace.effects].map(stamp).concat(waits),
    failedMessages: headless.failedMessages,
  };
});

/**
 * Archives `order` (from `archiveOrder`) in one transaction, under the caller's subtree locks.
 * `rootReason` is what a requester of the root's open Requests is told; its default is
 * `regent archive`'s. Returns the effects to enqueue, the Messages failed, and the cancellation
 * to return with them.
 */
export const archiveSubtree = Effect.fn("archive.archiveSubtree")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly commandId: string;
    readonly now: number;
    readonly order: ReadonlyArray<ArchiveRow>;
    readonly root: ArchiveRow;
    readonly rootReason?: string;
    /** Who archived it, recorded on each Thread's `thread.archived`. */
    readonly by?: string;
  },
) {
  const readModel = ReadModel.make(sql);
  const { root } = input;
  const rootReason = input.rootReason ?? `${qualifiedName(root)} was archived before it replied.`;
  const effects: Array<NewEffect> = [];
  const failedMessages: Array<FailedMessage> = [];
  for (const thread of input.order) {
    const one = yield* archiveOne(sql, readModel, { ...input, thread, rootReason });
    effects.push(...one.effects);
    failedMessages.push(...one.failedMessages);
  }
  return {
    effects,
    failedMessages,
    cancel: {
      reason: "Thread archived.",
      threadIds: input.order.map((thread) => thread.thread_id),
      spareWhatOutlives: "archive" as const,
    },
  };
});
