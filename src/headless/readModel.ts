/**
 * Reads of the headless read models (inbox, deliveries, lease, Turn ledger) that the headless
 * module decides with and that `list`, `show`, and peek display.
 *
 * t3code's counterpart is its `ProjectionStore` (`apps/server/src/orchestration-v2/ProjectionStore.ts`,
 * commit 73c1866), whose projector upserts the rows these read. Deviation: t3code reads
 * projections through one store service; regent's modules read their tables with plain SQL, as
 * `ThreadsModule` does, so this is a set of queries rather than a service. Turn state and inbox
 * counts are derived from source rows, never stored (prior-art comment on #1, section 4).
 */
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { batchAwaits, receives } from "../requests/requests.ts";
import { hasPendingWait } from "../waits/waits.ts";
import type { DeliveryKind, TurnOrigin } from "./decisions.ts";
import type { FailureClass } from "./turnFailure.ts";

/** `waiting`: idle with open outgoing Requests (tasks or questions), whose Replies wake it. */
export type TurnState = "idle" | "waiting" | "working" | "cut-off" | "blocked-on-approval";

export interface MessageRow {
  readonly message_id: string;
  readonly thread_id: string;
  readonly sender: string;
  readonly body: string;
  readonly requested_mode: string;
  readonly outcome: string;
  /** `held`: the spent Wake budget keeps it in the inbox until the user speaks (ticket #7). */
  readonly status: "pending" | "held" | "delivering" | "delivered" | "failed";
  readonly delivery_id: string | null;
  readonly created_at: number;
  readonly delivered_at: number | null;
  readonly failure: string | null;
  /** 1 once the Message paid its recipient's Wake budget. */
  readonly budget_spent: number;
  /** The Request it carries (#48), or null for a plain Message. */
  readonly request_id: string | null;
  /** `request` to the responder, or `ending` to the requester. */
  readonly request_part: "request" | "ending" | null;
  /** A delayed Message's time, until its release (#388); null for any other. */
  readonly not_before: number | null;
  /** 1 once settling could not tell whether the harness read it (#413): it may be a repeat. */
  readonly possible_repeat: number;
  /** What its author selected in `body`, as JSON (#900); null for nothing. */
  readonly mentions: string | null;
}

export interface TurnRow {
  readonly turn_id: string;
  readonly thread_id: string;
  readonly origin: TurnOrigin;
  readonly delivery_id: string | null;
  readonly status: "open" | "completed" | "interrupted" | "failed";
  readonly started_at: number;
  readonly ended_at: number | null;
  readonly final_text: string | null;
  /** Claude's prompt_id; null for pi. */
  readonly prompt_id: string | null;
  readonly result_checked: number;
  /** 1 when a Claude Stop hook listed background work that holds a Reply (#48). */
  readonly background_pending: number;
  /** Why the turn failed; null unless it did. */
  readonly failure_class: FailureClass | null;
  /** When the limit that failed it resets, in epoch milliseconds, if the harness said. */
  readonly failure_resets_at: number | null;
  /** The harness's own name for the error. */
  readonly failure_label: string | null;
}

export interface LeaseRow {
  readonly thread_id: string;
  readonly holder_kind: "headless" | "attached";
  readonly generation: string;
  readonly pid: number;
  readonly process_start: string;
  readonly acquired_at: number;
  /** The SHA-256 of the holder's launch token, once the holder has one. */
  readonly token_hash: string | null;
  /**
   * The `<regent-role>` block the holder's session has in its instructions, for a harness whose
   * registry entry says `roleInstructions: "session"` (#849). Null: none, or not known.
   */
  readonly session_role: string | null;
}

/** Whether a delivery's prompt goes after the running turn or into it. */
export type { DeliveryKind } from "./decisions.ts";

export interface DeliveryRow {
  readonly delivery_id: string;
  readonly thread_id: string;
  readonly status: "scheduled" | "sent" | "done" | "failed" | "cancelled";
  readonly kind: DeliveryKind;
  /** The exact prompt text the send stored (#412). Null before the send. */
  readonly sent_text: string | null;
  /** The lease generation of the process the delivery was sent to. */
  readonly sent_generation: string | null;
  readonly sent_at: number | null;
  /** Where the harness's record stood just before the send (#909). Null: unknown. */
  readonly sent_checkpoint: string | null;
  /** When the harness answered that it accepted the prompt, if it did. */
  readonly accepted_at: number | null;
  /** The harness's id for the prompt, as its history gives it (`NativeHistoryItem.inputId`). */
  readonly input_id: string | null;
  /** The skill the harness showed it loaded for the prompt; null says nothing either way. */
  readonly skill_loaded: string | null;
}

/** Sent, and the harness said it took it: a delivery a turn may have read without naming it. */
export const isAccepted = (delivery: DeliveryRow) =>
  delivery.status === "sent" && delivery.accepted_at !== null;

/** A Message in the inbox, and the `all` batch it ends a Request of, if any (#147). */
export interface InboxRow extends MessageRow {
  /** The `all` batch, when it is an ending of one of its Requests. */
  readonly all_batch_id: string | null;
  /** 1 while that batch is not complete yet (`batchAwaits`). */
  readonly awaits_batch: number;
}

export const make = (sql: SqlClient.SqlClient) => {
  const inbox = (threadId: string) =>
    sql<InboxRow>`
      SELECT m.*, CASE WHEN m.request_part = 'ending' AND ${batchAwaits(sql, "m.request_id", "m.thread_id")}
        THEN 1 ELSE 0 END AS awaits_batch,
        (SELECT b.batch_id FROM requests r
          JOIN batches b ON b.batch_id = r.batch_id AND b.wake_policy = 'all'
          WHERE r.request_id = m.request_id AND m.request_part = 'ending') AS all_batch_id
      FROM messages m
      WHERE m.thread_id = ${threadId} AND m.status IN ('pending', 'held', 'delivering')
      ORDER BY m.rowid
    `;

  const message = (messageId: string) =>
    sql<MessageRow>`SELECT * FROM messages WHERE message_id = ${messageId}`.pipe(
      Effect.map((rows) => rows[0]),
    );

  const turn = (turnId: string) =>
    sql<TurnRow>`SELECT * FROM turns WHERE turn_id = ${turnId}`.pipe(Effect.map((rows) => rows[0]));

  const openTurn = (threadId: string) =>
    sql<TurnRow>`
      SELECT * FROM turns WHERE thread_id = ${threadId} AND status = 'open'
    `.pipe(Effect.map((rows) => rows[0]));

  const unfinishedDeliveries = (threadId: string) =>
    sql<DeliveryRow>`
      SELECT * FROM deliveries
      WHERE thread_id = ${threadId} AND status IN ('scheduled', 'sent')
      ORDER BY rowid
    `;

  /**
   * Sent deliveries whose process is gone, which no settle has decided yet (#413): sent to a
   * lease generation that no longer holds the lease, or before regent recorded which.
   */
  const unsettledDeliveries = (threadId: string) =>
    sql<DeliveryRow>`
      SELECT d.* FROM deliveries d LEFT JOIN leases l ON l.thread_id = d.thread_id
      WHERE d.thread_id = ${threadId} AND d.status = 'sent'
        AND (d.sent_generation IS NULL OR l.generation IS NULL
          OR l.generation <> d.sent_generation)
      ORDER BY d.rowid
    `;

  const lease = (threadId: string) =>
    sql<LeaseRow>`SELECT * FROM leases WHERE thread_id = ${threadId}`.pipe(
      Effect.map((rows) => rows[0]),
    );

  const recentTurns = (threadId: string, limit: number) =>
    sql<TurnRow>`
      SELECT * FROM turns WHERE thread_id = ${threadId} ORDER BY started_at DESC, rowid DESC LIMIT ${limit}
    `;

  const recentMessages = (threadId: string, limit: number) =>
    sql<MessageRow>`
      SELECT * FROM messages WHERE thread_id = ${threadId} ORDER BY rowid DESC LIMIT ${limit}
    `;

  /**
   * Blocked on an approval while one waits for the user (#12); working while a turn is open or a
   * delivery has not reached the harness yet; cut off when the last turn was interrupted;
   * waiting when otherwise idle with open outgoing Requests (#44, "Fleet stream") or a pending
   * wait (#714).
   */
  const turnState = Effect.fn("readModel.turnState")(function* (threadId: string) {
    const pending = yield* sql`
      SELECT 1 FROM approvals WHERE thread_id = ${threadId} AND status = 'pending' LIMIT 1
    `;
    if (pending.length > 0) return "blocked-on-approval" as const;
    if ((yield* openTurn(threadId)) !== undefined) return "working" as const;
    if ((yield* unfinishedDeliveries(threadId)).length > 0) return "working" as const;
    const last = (yield* recentTurns(threadId, 1))[0];
    if (last?.status === "interrupted") return "cut-off" as const;
    const outgoing = yield* sql`
      SELECT 1 FROM requests
      WHERE state = 'open' AND ${receives(sql, "requests.recipients", threadId)} LIMIT 1
    `;
    if (outgoing.length > 0) return "waiting" as const;
    return (yield* hasPendingWait(sql, threadId)) ? ("waiting" as const) : ("idle" as const);
  });

  return {
    inbox,
    message,
    turn,
    openTurn,
    unfinishedDeliveries,
    unsettledDeliveries,
    lease,
    recentTurns,
    recentMessages,
    turnState,
  };
};

export type ReadModel = ReturnType<typeof make>;
