/**
 * The stop cascade (#44, "Cancel and stop"; #50). Stopping a Thread interrupts its turn, cancels
 * its unsettled deliveries, ends the Requests it serves or has on their way as cancelled, and
 * does the same to every live Thread below it, each child before its parent. Every stopped Thread
 * stays live and idle: its inbox waits until the user next speaks to it. `regent stop`, `regent_stop`,
 * and `regent_cancel` (which stops the Request's responder) all commit one cascade in one
 * transaction, under every stopped Thread's lock.
 *
 * Who is told (#44, stories 57-59): a Request's requester hears who cancelled it and why, as a
 * notice that wakes it like a Reply, unless it is the canceller itself or stopped by the same
 * cascade. A stopped Thread that had received anything gets a note that opens its next
 * delivered prompt, saying who stopped it and which Requests were cancelled. Nothing wakes it
 * just to deliver the note (a deviation from t3code, which tells the stopped child nothing).
 *
 * Prior art, t3code at commit 73c1866: `cancelDelegatedTask` (`Orchestrator.ts:17888-17960`)
 * stops a task's descendants first, then the child, holding both threads' locks;
 * `stopDelegatedTasks` (`ThreadManagementService.ts:1815-1910`) walks the subtree and dispatches
 * one `thread.stop` per thread with a derived command id. Deviations:
 * - regent commits the whole cascade in one transaction, as archive does, so a daemon restart
 *   never leaves half a subtree stopped and the other half running.
 * - t3code's stop keeps the queue for a later Resume; regent's holds the inbox until the user next
 *   speaks to the Thread, the hold the user's own stop of a turn already uses (amendment 11 of #1).
 * - A Request still on its way to a stopped Thread is cancelled too, and its Message leaves the
 *   inbox (#44: "Queued Requests in a stopped Thread's inbox are cancelled too").
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { eventDefinition, newEvent } from "../engine/Event.ts";
import {
  hookNameOf,
  isHookSender,
  type NewEffect,
  type NewEvent,
  stage,
} from "../engine/Module.ts";
import { STOP_CANCELS_EFFECTS, stopContribution } from "../headless/HeadlessModule.ts";
import { readThreads } from "../threads/row.ts";
import { liveDescendants, type TreeThread } from "../threads/tree.ts";
import { qualifiedName } from "../threads/vocabulary.ts";
import { cancelWaitsOf } from "../waits/waits.ts";
import { cancelRequestsTo, firstLine, recipientsOf, type RequestRow } from "./requests.ts";

/** A Thread was stopped: by whom (`human`, `hook:<name>`, or a Thread id), and why. History only. */
const ThreadStopped = eventDefinition("thread.stopped", {
  payload: Schema.Struct({ by: Schema.String, reason: Schema.NullOr(Schema.String) }),
});

export interface StoppedThread {
  readonly id: string;
  /** `project:name`. */
  readonly thread: string;
}

export interface StopCascade {
  readonly effects: ReadonlyArray<NewEffect>;
  /** For the decision's `cancelPendingEffects`. */
  readonly cancelPendingEffects: {
    readonly threadIds: ReadonlyArray<string>;
    readonly effectTypes: ReadonlyArray<string>;
    readonly pendingOnly: true;
    readonly reason: string;
  };
  /** Every Thread stopped, each child before its parent, root by root. */
  readonly stopped: ReadonlyArray<StoppedThread>;
  /** Every Request the cascade cancelled. */
  readonly cancelled: ReadonlyArray<string>;
}

/** Stamps a helper's events and effects with the Thread they are about. */
const on = (
  threadId: string,
  planned: { readonly events: ReadonlyArray<NewEvent>; readonly effects: ReadonlyArray<NewEffect> },
) => ({
  events: planned.events.map((event) =>
    event.threadId === undefined ? { ...event, threadId } : event,
  ),
  effects: planned.effects.map((effect) =>
    effect.threadId === undefined ? { ...effect, threadId } : effect,
  ),
});

/**
 * Each root's live descendants, then the root, root by root: the order a cascade stops them in.
 * A Thread under two roots is stopped once, with the first.
 */
const cascadeOrder = Effect.fn("stop.cascadeOrder")(function* (
  sql: SqlClient.SqlClient,
  roots: ReadonlyArray<TreeThread>,
) {
  const order: Array<{ readonly thread: TreeThread; readonly root: TreeThread }> = [];
  const seen = new Set<string>();
  for (const root of roots) {
    for (const thread of [...(yield* liveDescendants(sql, root.thread_id)), root]) {
      if (seen.has(thread.thread_id)) continue;
      seen.add(thread.thread_id);
      order.push({ thread, root });
    }
  }
  return order;
});

/**
 * Stops each root and every live Thread below it, for `by` (`human`, `hook:<name>`, or the stopping
 * Thread's id), in one command: several roots for a batch's cancel (#148). The caller checks that
 * `by` may stop every root, and locks their subtrees. It stages each Thread's events before the
 * next Thread's reads, so a Request it already ended reads as ended.
 */
export const stopCascade = Effect.fn("stop.stopCascade")(function* (
  sql: SqlClient.SqlClient,
  commandId: string,
  now: number,
  input: {
    readonly roots: ReadonlyArray<TreeThread>;
    readonly by: string;
    readonly reason: string | undefined;
  },
) {
  const { roots, by, reason } = input;
  const order = yield* cascadeOrder(sql, roots);
  const inCascade = new Set(order.map(({ thread }) => thread.thread_id));
  const quiet = new Set([...inCascade, by]);
  const names = yield* threadLabels(sql, [by]);
  const byLabel =
    by === "human"
      ? "the human"
      : isHookSender(by)
        ? `the human's hook "${hookNameOf(by)}"`
        : (names.get(by) ?? by);
  const trimmed = reason?.trim() ?? "";
  const why = trimmed === "" ? "." : `: ${trimmed}${/[.!?]$/.test(trimmed) ? "" : "."}`;
  const effects: Array<NewEffect> = [];
  const cancelled: Array<RequestRow> = [];

  for (const { thread, root } of order) {
    const id = thread.thread_id;
    const stoppedWith = id === root.thread_id ? "" : ` (with ${qualifiedName(root)}, above it)`;
    const ended = yield* cancelRequestsTo(sql, commandId, now, id, {
      endedBy: by,
      outcome: `Cancelled: ${byLabel} stopped ${qualifiedName(thread)}${stoppedWith}${why}`,
      quiet,
    });
    cancelled.push(...ended.cancelled);
    const note = (yield* hasReceived(sql, id))
      ? yield* noteFor(sql, {
          byLabel,
          why,
          stoppedWith: id === root.thread_id ? "" : ` with ${qualifiedName(root)}, above you`,
          served: ended.cancelled,
          // Its own Requests to Threads below it, cancelled earlier in this same cascade.
          sent: cancelled.filter((request) => recipientsOf(request).includes(id)),
        })
      : undefined;
    const headless = yield* stopContribution(sql, id, {
      effectKey: `${commandId}:${id}`,
      withdrawn: ended.waiting,
      cancelledRequests: ended.cancelled.map((request) => request.request_id),
      withdrawReason: `Its Request was cancelled: ${byLabel} stopped ${qualifiedName(thread)}.`,
      note,
    });
    // Its waits end too, each waking it with why once the user next speaks to it (#716).
    const waits = yield* cancelWaitsOf(
      sql,
      id,
      `${byLabel} stopped ${id === root.thread_id ? "you" : `${qualifiedName(root)}, above you`}`,
    );
    const stamped = on(id, {
      events: [
        newEvent(ThreadStopped, { by, reason: reason ?? null }),
        ...headless.events,
        ...ended.events,
      ],
      effects: [...headless.effects, ...ended.effects, ...waits],
    });
    yield* stage(stamped.events);
    effects.push(...stamped.effects);
  }

  return {
    effects,
    cancelPendingEffects: {
      threadIds: order.map(({ thread }) => thread.thread_id),
      effectTypes: STOP_CANCELS_EFFECTS,
      pendingOnly: true,
      reason: `Thread stopped by ${byLabel}.`,
    },
    stopped: order.map(({ thread }) => ({ id: thread.thread_id, thread: qualifiedName(thread) })),
    cancelled: cancelled.map((request) => request.request_id),
  } satisfies StopCascade;
});

/** Whether the Thread has been handed anything yet: a child never started needs no note. */
const hasReceived = (sql: SqlClient.SqlClient, threadId: string) =>
  sql`
    SELECT 1 FROM messages WHERE thread_id = ${threadId} AND status = 'delivered' LIMIT 1
  `.pipe(Effect.map((rows) => rows.length > 0));

const threadLabels = Effect.fn("stop.threadLabels")(function* (
  sql: SqlClient.SqlClient,
  ids: ReadonlyArray<string>,
) {
  const threadIds = [...new Set(ids)].filter((id) => id !== "human" && id !== "regent");
  const rows = yield* readThreads(sql, threadIds);
  return new Map(rows.map((row) => [row.thread_id, qualifiedName(row)] as const));
});

/** What a stopped Thread reads first when something next wakes it. */
const noteFor = Effect.fn("stop.noteFor")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly byLabel: string;
    readonly why: string;
    readonly stoppedWith: string;
    readonly served: ReadonlyArray<RequestRow>;
    readonly sent: ReadonlyArray<RequestRow>;
  },
) {
  const names = yield* threadLabels(sql, [
    ...input.served.map((request) => request.requester),
    ...input.sent.map((request) => request.responder),
  ]);
  const name = (id: string) => (id === "human" ? "the human" : (names.get(id) ?? id));
  const lines = [
    `[regent: ${input.byLabel} stopped you${input.stoppedWith}${input.why}`,
    ...input.served.map(
      (request) =>
        `Request ${request.request_id} from ${name(request.requester)} ("${firstLine(request.task)}") was cancelled: do not continue it.`,
    ),
    ...input.sent.map(
      (request) =>
        `Your Request ${request.request_id} to ${name(request.responder)} ("${firstLine(request.task)}") was cancelled with it.`,
    ),
  ];
  return `${lines.join(" ")}]`;
});
