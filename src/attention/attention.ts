/**
 * Attention items: what only the user can unblock, surfaced rather than left silent (GLOSSARY.md).
 *
 * The read model is opened and resolved only by engine events. A decider that finds a cause
 * calls `openAttention` and commits its events and effects in its own transaction; a decider that
 * sees the cause clear calls `resolveAttention`. This is t3code's shape for cross-concern work:
 * the owning decider makes explicit calls, as `thread.archive` calls headless's
 * `archiveContribution`. t3code has no attention model (prior-art comment on #1, section 17).
 *
 * Each item has a cause key, and at most one item per cause key is open, so a repeated cause
 * (a second failed delivery, a second mismatched adapter) never stacks items. A new item runs
 * the `post-attention` hooks once (`../hooks/HooksModule.ts`), which replaced `notify_command`.
 */
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { eventDefinition, newEvent } from "../engine/Event.ts";
import type { NewEffect, NewEvent } from "../engine/Module.ts";
import { qualifiedName } from "../threads/vocabulary.ts";

/**
 * The kinds raised so far.
 */
export const AttentionKind = Schema.Literals([
  /** A Thread sent `human` a Message. Resolved when the user reads it or messages that Thread. */
  "message-to-human",
  /** An adapter's versions do not match the daemon's, so it went inert. */
  "adapter-mismatch",
  /** A delivery failed after every retry. Resolved when a later delivery reaches the harness. */
  "headless-failure",
  /**
   * An effect failed after every retry. Resolved when the Thread's next headless process starts,
   * or, for an effect with no Thread, when the daemon next starts.
   */
  "effect-failed",
  /**
   * A headless harness asked for a person in a way that is not an approval (a pi extension
   * dialog, Claude's AskUserQuestion or ExitPlanMode, an MCP elicitation), and regent answered it
   * so the run never hangs. Resolved when the user next messages the Thread.
   */
  "dialog-cancelled",
  /**
   * A tool call waits for the user's approval (#12). Resolved when they answer it, or when it expires,
   * is superseded by attach, or its Thread is archived.
   */
  "approval-pending",
  /**
   * An approval expired before its tool call could run, so the Thread will not continue on its
   * own. Resolved when the user next messages the Thread, or archives it.
   */
  "approval-expired",
  /**
   * A Thread's Wake budget is spent, so Messages from other Threads wait in its inbox (#7).
   * Resolved when the user speaks to the Thread or resets its budget.
   */
  "wake-budget-spent",
  /**
   * A Claude Thread meant to be born in a TUI was born headless (#11). No longer raised: every
   * Thread is born headless now (#208). Kept so earlier items still list.
   */
  "birth-fallback",
  /**
   * A Thread's session could not be resumed, so regent gave it a new session seeded with a
   * summary of its own record (#14). Resolved when the user next messages the Thread.
   */
  "lost-session",
  /**
   * A Thread's session could not be resumed, but it may still be live (its lease holder may be
   * running, or its file changed recently), so the Thread waits instead of forking it (#14).
   * Resolved when the user messages the Thread, which tells regent to replace the session.
   */
  "session-held",
  /**
   * A Thread did not stay on the harness it was to change to (#851): its agent wrote no brief, or the
   * new harness could not start, so regent returned it. Resolved when the user next messages the
   * Thread, or it changes harness again.
   */
  "swap-failed",
  /**
   * A Thread lost its process mid-turn more than the crash-loop cap allows (amendment 10 of #1),
   * so regent stopped continuing it. Resolved when the user next messages the Thread.
   */
  "crash-loop",
  /**
   * A Thread's session has transcript entries newer than regent's last hold on it, so something
   * regent did not run wrote to it (amendment 5 of #1). Resolved when the user next messages the
   * Thread.
   */
  "session-diverged",
  /**
   * A Request has been open longer than `request_attention_after_seconds`, and its responder is
   * idle with nothing holding its Reply (#49). Resolved when the Request ends or the responder
   * starts a turn.
   */
  "request-stalled",
  /**
   * A turn regent watches (headless, or an attached Codex turn the user did not start) has had no
   * driver event for `turn_silent_after_seconds`, or `turn_silent_tool_after_seconds` while a tool
   * runs (#385). Nothing is stopped. Resolved by the turn's next event, or its end.
   */
  "turn-silent",
  /**
   * A child's question (#51) is unanswered after `question_attention_after_seconds`, or at once
   * when its parent cannot be woken for it (Wake budget spent, blocked on an approval, archived),
   * or a parentless Thread asked the user. Resolved when the question ends.
   */
  "question-unanswered",
  /**
   * Archiving a Thread kept its isolated workspace, because it has uncommitted files or its branch
   * is neither merged nor pushed, or because removing it failed (#53). Resolved when `regent
   * workspace rm` removes it.
   */
  "workspace-kept",
  /**
   * A hook exited non-zero or ran past its timeout (ADR-0015). One per hook and Thread, resolved
   * when that hook next succeeds for that Thread.
   */
  "hook-failed",
  /**
   * A chain of hooks, each acting on what the one before caused, went past the causation depth
   * cap, so regent ran no more of it (ADR-0015). Resolved when the daemon restarts: nothing
   * later shows the chain has stopped.
   */
  "hook-chain",
  /**
   * An attach's layout failed, or never started `regent attach --here`, so the Thread stayed
   * headless (#157). Resolved when an attach of the Thread next starts its TUI.
   */
  "attach-failed",
  /**
   * A Thread outside any project found its directory missing when a turn would start, so its
   * inbox is held (#242). regent never recreates the directory. Resolved when a delivery next
   * reaches the Thread, when the user next speaks to it (a delivery then tries again), or when it is
   * archived.
   */
  "directory-missing",
  /**
   * An account hit its usage limit, so its Threads' inboxes wait until it resets (#421). One per
   * account, on the Thread whose failure paused it. Resolved when the pause lifts.
   */
  "usage-limit",
  /**
   * A turn failed for the account's credentials or billing (#427), which waiting won't fix. One
   * per account and class, on the Thread whose failure raised it. Resolved when a turn on the
   * account next completes.
   */
  "account-blocked",
  /**
   * A turn failed in a way only a change to its Thread fixes: an unknown model, an invalid
   * request, a full context window, an output limit (#427). Resolved when the Thread next
   * completes a turn.
   */
  "turn-failed",
  /**
   * A Thread's turn failed at its account's usage limit right after each of three known resets in
   * a row, with no completed turn between, so regent stopped continuing it (#426). Resolved when
   * the user next messages the Thread.
   */
  "usage-limit-loop",
]);
export type AttentionKind = typeof AttentionKind.Type;

export const AttentionOpened = eventDefinition("attention.opened", {
  payload: Schema.Struct({
    itemId: Schema.String,
    kind: AttentionKind,
    threadId: Schema.NullOr(Schema.String),
    causeKey: Schema.String,
    summary: Schema.String,
    hint: Schema.String,
    /**
     * The Request the item is about, which `post-attention` gives its hooks (#404). Absent for an
     * item about none, and in an event an earlier build stored.
     */
    requestId: Schema.optionalKey(Schema.String),
  }),
});
export const AttentionResolved = eventDefinition("attention.resolved", {
  payload: Schema.Struct({ itemId: Schema.String, resolution: Schema.String }),
});

/** The user looked at open items (#869), which stay open until their causes clear. */
export const AttentionSeen = eventDefinition("attention.seen", {
  payload: Schema.Struct({ itemIds: Schema.Array(Schema.String) }),
});

export const AttentionItemView = Schema.Struct({
  id: Schema.String,
  kind: AttentionKind,
  /** The Thread it concerns, or null. */
  threadId: Schema.NullOr(Schema.String),
  /** The Thread as `project:name`, when there is one. */
  thread: Schema.NullOr(Schema.String),
  summary: Schema.String,
  /** How the user resolves it. */
  hint: Schema.String,
  createdAt: Schema.String,
  /**
   * When the user first looked at it, or null while it is new. A Message's item stays null: reading
   * the Message resolves it. An older Daemon leaves it out.
   */
  seenAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  resolvedAt: Schema.NullOr(Schema.String),
  /** What resolved it, once resolved. */
  resolution: Schema.NullOr(Schema.String),
});
export type AttentionItemView = typeof AttentionItemView.Type;

export interface AttentionRow {
  readonly item_id: string;
  readonly kind: AttentionKind;
  readonly thread_id: string | null;
  readonly cause_key: string;
  readonly summary: string;
  readonly hint: string;
  readonly created_at: number;
  readonly seen_at: number | null;
  readonly resolved_at: number | null;
  readonly resolution: string | null;
}

const iso = (millis: number | null) =>
  millis === null ? null : DateTime.formatIso(DateTime.makeUnsafe(millis));

export const toItemView = (row: AttentionRow, thread: string | null): AttentionItemView => ({
  id: row.item_id,
  kind: row.kind,
  threadId: row.thread_id,
  thread,
  summary: row.summary,
  hint: row.hint,
  createdAt: DateTime.formatIso(DateTime.makeUnsafe(row.created_at)),
  seenAt: iso(row.seen_at),
  resolvedAt: iso(row.resolved_at),
  resolution: row.resolution,
});

/** A Thread's project and name through a left join: both null where it finds no Thread. */
export type JoinedThreadName =
  | { readonly project: string; readonly name: string }
  | { readonly project: null; readonly name: null };

/** An item as a left join to its Thread found it: no Thread name where it found none. */
export const joinedItemView = (row: AttentionRow & JoinedThreadName): AttentionItemView =>
  toItemView(row, row.project === null ? null : qualifiedName(row));

/**
 * Every open item, or with `all` every item, oldest first: what `regent inbox` lists and the
 * fleet's footer counts.
 */
export const listItems = (sql: SqlClient.SqlClient, all = false) =>
  sql<AttentionRow & JoinedThreadName>`
    SELECT a.*, t.project, t.name FROM attention_items a
    LEFT JOIN threads t ON t.thread_id = a.thread_id
    WHERE ${all ? 1 : 0} = 1 OR a.resolved_at IS NULL
    ORDER BY a.created_at, a.rowid
  `.pipe(Effect.map((rows) => rows.map(joinedItemView)));

export interface OpenAttention {
  readonly kind: AttentionKind;
  readonly threadId: string | null;
  /** At most one open item per cause key. */
  readonly causeKey: string;
  readonly summary: string;
  readonly hint: string;
  readonly requestId?: string;
}

export interface AttentionContribution {
  readonly events: ReadonlyArray<NewEvent>;
}

const NONE: AttentionContribution = { events: [] };

/** An item's id: deterministic in its command, and ending in its cause key. */
const itemIdOf = (commandId: string, causeKey: string) => `attention:${commandId}:${causeKey}`;

/**
 * The id after `kind` in the cause key that ends an item's id, such as the approval's id in
 * `approval:<id>`, or null when the item has another cause. A client finds what an item is about
 * from its id alone.
 */
export const causeIdOf = (
  itemId: string,
  kind: "approval" | "question-unanswered" | "message-to-human",
): string | null => {
  const at = itemId.lastIndexOf(`:${kind}:`);
  return at === -1 ? null : itemId.slice(at + kind.length + 2);
};

/**
 * Opens an item unless one with the same cause key is already open. `commandId` makes the item id
 * deterministic.
 */
export const openAttention = Effect.fn("attention.openAttention")(function* (
  sql: SqlClient.SqlClient,
  commandId: string,
  now: number,
  spec: OpenAttention,
) {
  const open = yield* sql`
    SELECT 1 FROM attention_items WHERE cause_key = ${spec.causeKey} AND resolved_at IS NULL
  `;
  if (open.length > 0) return NONE;
  const itemId = itemIdOf(commandId, spec.causeKey);
  return {
    events: [
      newEvent(AttentionOpened, {
        itemId,
        kind: spec.kind,
        threadId: spec.threadId,
        causeKey: spec.causeKey,
        summary: spec.summary,
        hint: spec.hint,
        ...(spec.requestId === undefined ? {} : { requestId: spec.requestId }),
      }),
    ],
  } satisfies AttentionContribution;
});

export interface ResolveWhere {
  readonly causeKeys?: ReadonlyArray<string>;
  /** A Thread's items, or with null the items that concern no Thread. */
  readonly threadId?: string | null;
  readonly kinds?: ReadonlyArray<AttentionKind>;
}

/** Resolves every open item that matches all the given conditions. */
export const resolveAttention = Effect.fn("attention.resolveAttention")(function* (
  sql: SqlClient.SqlClient,
  where: ResolveWhere,
  resolution: string,
) {
  const rows = yield* sql<AttentionRow>`
    SELECT * FROM attention_items WHERE resolved_at IS NULL ORDER BY rowid
  `;
  const matching = rows.filter(
    (row) =>
      (where.threadId === undefined || row.thread_id === where.threadId) &&
      (where.causeKeys === undefined || where.causeKeys.includes(row.cause_key)) &&
      (where.kinds === undefined || where.kinds.includes(row.kind)),
  );
  return matching.map((row) => newEvent(AttentionResolved, { itemId: row.item_id, resolution }));
});

/** Both helpers' results, for a decider that does several. */
export const combine = (
  ...parts: ReadonlyArray<{
    readonly events?: ReadonlyArray<NewEvent>;
    readonly effects?: ReadonlyArray<NewEffect>;
  }>
): { readonly events: Array<NewEvent>; readonly effects: Array<NewEffect> } => ({
  events: parts.flatMap((part) => part.events ?? []),
  effects: parts.flatMap((part) => part.effects ?? []),
});
