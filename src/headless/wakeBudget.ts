/**
 * The Wake budget (ticket #7; #1, "Messages, inbox, wake, Wake budget"): how many wakes by
 * unsolicited Messages a Thread may take before the user next speaks to it, so two agents cannot keep
 * each other running forever. It counts turns, not Messages (#35): a loop costs turns.
 *
 * - A prompt that regent hands to the harness starts a turn: a wake. It spends one when it
 *   carries at least one Message from another Thread that has not paid yet, however many it
 *   carries; a prompt of only `human` Messages spends none. A steer read into a running turn is no
 *   wake and spends nothing; one that arrives too late and runs as the next prompt is a wake.
 *   Each Message in a paid wake is marked paid: one put back in the inbox goes out again for
 *   free.
 * - A continuation spends one when its turn starts (amendment 7's origins; crash recovery and
 *   detach deliver them). Whoever delivers one should check `left` first and hold it when the
 *   budget is spent; it must not spend again.
 * - When the budget is spent, unsolicited Messages wait in the inbox as `held`, and one
 *   attention item is raised. Messages from `human` never spend it and are never held.
 * - Known gaps, both rare: a steer that arrives late, and an interrupt-mode Message whose turn
 *   ends after the budget ran out. The late steer is already in the harness, so it spends even
 *   past the budget. The interrupt's Message is held after its turn was stopped.
 * - the user speaking (a `human` Message or a turn the user typed), or anyone's `regent budget
 *   --reset` (ADR-0020), resets it to full and releases what it held. Released Messages go out
 *   free: whoever reset it let them through, so
 *   they do not use up the budget they just restored. Self-started turns, subagent hand-backs, and turns regent
 *   delivered never do.
 *
 * The reset is written as "The user spoke to this Thread or an ancestor": `humanSpokeTo` resets every
 * Thread for which the user speaking to `threadId` counts, which is the Thread and its descendants
 * through the parent chain.
 *
 * The deciders that own a Message's route call these helpers and commit their events in their
 * own transaction, as `attention.ts` is called (t3code's explicit calls from the owning decider).
 *
 * Prior art, t3code at commit 73c1866: t3code has no Wake budget. Its nearest counterpart is
 * the held queue after Stop, which only the user's own message releases, never an agent's or a
 * scheduled send (`apps/server/src/orchestration-v2/ThreadStop.test.ts:832-905`). regent copies
 * that rule: only text the user typed resets the budget. Deviation: t3code holds every queued run;
 * regent holds only Messages from other Threads, since the user's own never spend.
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { openAttention, resolveAttention } from "../attention/attention.ts";
import * as Config from "../config/Config.ts";
import { eventDefinition, newEvent } from "../engine/Event.ts";
import { type NewEffect, type NewEvent, projector } from "../engine/Module.ts";
import { readThread, type ThreadRow } from "../threads/row.ts";
import { qualifiedName } from "../threads/vocabulary.ts";

/**
 * One wake spent, by a prompt carrying the unsolicited `messageIds`, which it marks paid, or by
 * the continuation `continuation`. `count` is 1 from #35 on, one per Message in events written
 * before.
 */
export const WakeSpent = eventDefinition("wake.spent", {
  payload: Schema.Struct({
    messageIds: Schema.Array(Schema.String),
    count: Schema.Number,
    continuation: Schema.optionalKey(Schema.String),
  }),
});
/** The user spoke: the budgets of `threadIds` are full again, and what they held is released. */
/**
 * `by` is who reset it with `regent budget --reset`: `human`, or the resetting agent's Thread id
 * (#765, ADR-0020). Absent when the user spoke to a Thread, and in events written before.
 */
export const WakeReset = eventDefinition("wake.reset", {
  payload: Schema.Struct({
    threadIds: Schema.Array(Schema.String),
    by: Schema.optionalKey(Schema.String),
  }),
});
export const MessagesHeld = eventDefinition("messages.held", {
  payload: Schema.Struct({ messageIds: Schema.Array(Schema.String) }),
});
/**
 * Delivers what a reset released in a descendant of the Thread the user spoke to, under that
 * descendant's own lock: dispatches `wake.budget.reset` on it.
 */
export const WAKE_RELEASE_EFFECT = "wake.release";

/** The configured budget, or the default when the config is invalid. */
export const budgetSize = (configDir: string): number => {
  const settings = Config.load(configDir).settings;
  return "problem" in settings ? Config.DEFAULT_SETTINGS.wakeBudget : settings.wakeBudget;
};

/** Wakes spent since the user last spoke to the Thread. */
const spent = (sql: SqlClient.SqlClient, threadId: string) =>
  sql<{ readonly spent: number }>`
    SELECT spent FROM wake_budgets WHERE thread_id = ${threadId}
  `.pipe(Effect.map((rows) => rows[0]?.spent ?? 0));

/** Wakes left before the budget holds unsolicited Messages. */
export const left = (sql: SqlClient.SqlClient, threadId: string, size: number) =>
  spent(sql, threadId).pipe(Effect.map((count) => Math.max(0, size - count)));

/**
 * Wakes the next unsolicited Message may use. None while the budget holds any Message, so a
 * budget raised in the config never lets a sender's later Message pass its held earlier one
 * (amendment 14 of #1: delivery order is per sender); the user's reset releases them all together.
 */
export const remaining = Effect.fn("wakeBudget.remaining")(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  size: number,
) {
  const held = yield* sql`
    SELECT 1 FROM messages WHERE thread_id = ${threadId} AND status = 'held' LIMIT 1
  `;
  return held.length > 0 ? 0 : yield* left(sql, threadId, size);
});

/**
 * The Threads the user speaking to `threadId` resets: the Thread and every descendant, since each of
 * those has the user speaking to it or an ancestor in its parent chain (#48).
 */
const reachedBy = (sql: SqlClient.SqlClient, threadId: string) =>
  sql<Pick<ThreadRow, "thread_id">>`
    WITH RECURSIVE down(thread_id, depth) AS (
      SELECT ${threadId}, 0
      UNION ALL
      SELECT t.thread_id, down.depth + 1 FROM threads t JOIN down ON t.parent = down.thread_id
      WHERE down.depth < 64
    )
    SELECT DISTINCT thread_id FROM down
  `.pipe(Effect.map((rows) => rows.map((row) => row.thread_id)));

/** A Message that may go out as a prompt. */
export interface Candidate {
  readonly message_id: string;
  readonly sender: string;
  /** 1 when the Message already paid for a wake. */
  readonly budget_spent: number;
}

export interface Allotment {
  readonly deliver: ReadonlyArray<string>;
  /** The unsolicited Messages one wake pays for: empty when the prompt is free. */
  readonly spend: ReadonlyArray<string>;
  readonly hold: ReadonlyArray<string>;
}

/** Whether a Message still has to pay for a wake: one from another Thread, not yet paid. */
export const paysForWake = (message: Candidate): boolean =>
  message.sender !== "human" && message.budget_spent === 0;

/**
 * Splits Messages bound for one prompt, in arrival order, into those that go and those the
 * budget holds. The prompt is one wake: with any wake left, they all go together and their
 * unsolicited Messages that have not paid share one. With none left, every such Message is held
 * and the rest go, which keeps each sender's order.
 */
export const allot = (candidates: ReadonlyArray<Candidate>, remaining: number): Allotment => {
  const ids = (list: ReadonlyArray<Candidate>) => list.map((candidate) => candidate.message_id);
  const paying = candidates.filter(paysForWake);
  if (remaining > 0) return { deliver: ids(candidates), spend: ids(paying), hold: [] };
  return {
    deliver: ids(candidates.filter((candidate) => !paysForWake(candidate))),
    spend: [],
    hold: ids(paying),
  };
};

/**
 * Events that spend one wake: for a prompt carrying the unsolicited `messageIds`, which it marks
 * paid, or for a continuation turn. None for a prompt with no unsolicited Message to pay for.
 */
export const spend = (
  input: { readonly messageIds: ReadonlyArray<string> } | { readonly continuation: string },
): Array<NewEvent> => {
  if (!("messageIds" in input)) {
    return [newEvent(WakeSpent, { messageIds: [], count: 1, continuation: input.continuation })];
  }
  if (input.messageIds.length === 0) return [];
  return [newEvent(WakeSpent, { messageIds: input.messageIds, count: 1 })];
};

/**
 * Holds Messages in the inbox and raises the Thread's one spent-budget attention item, unless
 * it is already open.
 */
export const hold = Effect.fn("wakeBudget.hold")(function* (
  sql: SqlClient.SqlClient,
  commandId: string,
  threadId: string,
  messageIds: ReadonlyArray<string>,
  size: number,
) {
  if (messageIds.length === 0) return { events: [], effects: [] };
  const thread = yield* readThread(sql, threadId);
  const label = thread === undefined ? threadId : qualifiedName(thread);
  const raised = yield* openAttention(sql, commandId, yield* Clock.currentTimeMillis, {
    kind: "wake-budget-spent",
    threadId,
    causeKey: `wake-budget-spent:${threadId}`,
    summary: `${label} spent its Wake budget of ${size}: Messages from other Threads wait in its inbox instead of waking it.`,
    hint: `Read them with \`regent show ${label}\`. Release them with \`regent budget ${label} --reset\`, or by sending ${label} a Message yourself.`,
  });
  return {
    events: [newEvent(MessagesHeld, { messageIds }), ...raised.events],
    effects: [],
  } satisfies { events: Array<NewEvent>; effects: Array<NewEffect> };
});

/**
 * The user spoke to `threadId`, or `by` reset its budget by hand: reset the budget of every Thread
 * that reaches, release the Messages it held, and resolve the spent-budget attention items with
 * `resolution`. `released` are the Messages this puts back in the inbox, by Thread, for the caller
 * to deliver when the Thread is idle.
 */
export const humanSpokeTo = Effect.fn("wakeBudget.humanSpokeTo")(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  resolution: string,
  by?: string,
) {
  const threadIds = yield* reachedBy(sql, threadId);
  const held = yield* sql<{ readonly message_id: string; readonly thread_id: string }>`
    SELECT message_id, thread_id FROM messages
    WHERE ${sql.in("thread_id", threadIds)} AND status = 'held' ORDER BY rowid
  `;
  const spentRows = yield* sql<{ readonly thread_id: string }>`
    SELECT thread_id FROM wake_budgets WHERE ${sql.in("thread_id", threadIds)} AND spent > 0
  `;
  const resolved: Array<NewEvent> = [];
  for (const id of threadIds) {
    resolved.push(
      ...(yield* resolveAttention(sql, { threadId: id, kinds: ["wake-budget-spent"] }, resolution)),
    );
  }
  const events: Array<NewEvent> =
    held.length === 0 && spentRows.length === 0
      ? []
      : [newEvent(WakeReset, by === undefined ? { threadIds } : { threadIds, by })];
  // The caller delivers its own Thread's; each descendant's go out under its own lock.
  const descendants = new Map<string, string>();
  for (const row of held) {
    if (row.thread_id !== threadId && !descendants.has(row.thread_id)) {
      descendants.set(row.thread_id, row.message_id);
    }
  }
  return {
    events: [...events, ...resolved],
    released: held.filter((row) => row.thread_id === threadId).map((row) => row.message_id),
    effects: [...descendants].map(([descendant, first]): NewEffect => ({
      id: `effect:wake-release:${first}`,
      type: WAKE_RELEASE_EFFECT,
      payload: { threadId: descendant },
    })),
  };
});

/** Projectors for the budget's events. */
export const projectors = (sql: SqlClient.SqlClient) => [
  projector(
    WakeSpent,
    Effect.fn("wakeBudget.projectSpent")(function* (event) {
      const p = event.payload;
      yield* sql`
        INSERT INTO wake_budgets (thread_id, spent) VALUES (${event.threadId!}, ${p.count})
        ON CONFLICT (thread_id) DO UPDATE SET spent = spent + excluded.spent
      `;
      if (p.messageIds.length > 0) {
        yield* sql`UPDATE messages SET budget_spent = 1 WHERE ${sql.in("message_id", p.messageIds)}`;
      }
    }),
  ),
  projector(
    WakeReset,
    Effect.fn("wakeBudget.projectReset")(function* (event) {
      const p = event.payload;
      yield* sql`UPDATE wake_budgets SET spent = 0 WHERE ${sql.in("thread_id", p.threadIds)}`;
      yield* sql`
        UPDATE messages SET status = 'pending', outcome = 'queued', budget_spent = 1
        WHERE ${sql.in("thread_id", p.threadIds)} AND status = 'held'
      `;
    }),
  ),
  projector(MessagesHeld, (event) =>
    sql`
      UPDATE messages SET status = 'held', outcome = 'held', delivery_id = NULL
      WHERE ${sql.in("message_id", event.payload.messageIds)}
    `.pipe(Effect.asVoid),
  ),
];
