/**
 * Approvals (ticket #12): a headless Claude tool call outside the Thread's permission mode waits
 * for the user. `regent approve` and `regent deny` answer it; agents never can (`SocketServer.ts`
 * refuses the answer from any client but the CLI, and the CLI refuses it in an agent's shell).
 *
 * The flow, from t3code (`apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts:13541-13808`
 * and `O2/RuntimeRequestService.ts:66-142`, commit 73c1866):
 * 1. The Claude driver's `canUseTool` holds the call and reports it; the Supervisor records it
 *    with `approval.request`, which opens the approval and an attention item (the notify).
 * 2. `approval.answer` persists the user's answer first, then enqueues the process-bound
 *    `approval.deliver` effect, which hands it to the process that asked. An answer that finds
 *    that process gone expires the approval.
 * 3. An approval still pending when its turn ends, its process exits, the harness withdraws it,
 *    or the daemon restarts, expires: the tool call did not run. It raises an attention item and
 *    blocks automatic continuation until the user speaks to the Thread (amendment 9 of #1; t3code
 *    `O2/ProviderRuntimeRecoveryService.ts:678-689`, `O2/RestartContinuation.ts:69-80`).
 * 4. Attach supersedes a pending approval (`supersedeApprovals`): the TUI asks the user natively.
 *
 * As `attention.ts`, this is a set of helpers the owning deciders call, so each cause commits in
 * its own command's transaction: the headless deciders expire approvals at a turn's end and a
 * process's exit, archive cancels them, and the user's Message acknowledges expired ones. Counts are
 * derived from the rows, never stored (the lesson of t3code's migration 025). Deviation: t3code
 * has no attention model; regent raises one item per pending approval and one per Thread for
 * expired ones.
 */
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { eventDefinition, newEvent } from "../engine/Event.ts";
import { type NewEffect, type NewEvent, projector } from "../engine/Module.ts";
import type { ApprovalAnswer } from "../headless/Driver.ts";
import { ApprovalRequest } from "../headless/reports.ts";
import { combine, openAttention, resolveAttention } from "../attention/attention.ts";
import * as Row from "../threads/row.ts";
import { qualifiedName } from "../threads/vocabulary.ts";

/** A tool call waits for the user: the request its process reported, as the approval `approvalId`. */
export const ApprovalOpened = eventDefinition("approval.opened", {
  payload: Schema.Struct({
    approvalId: Schema.String,
    threadId: Schema.String,
    ...ApprovalRequest.payload.fields,
  }),
});
export const ApprovalAnswered = eventDefinition("approval.answered", {
  payload: Schema.Struct({
    approvalId: Schema.String,
    decision: Schema.Literals(["allow", "deny"]),
    scope: Schema.optionalKey(Schema.Literals(["once", "session"])),
    reason: Schema.optionalKey(Schema.String),
    /**
     * Who answered: `human`, or the answering agent's Thread id (#765, ADR-0020); absent in
     * events written before.
     */
    by: Schema.optionalKey(Schema.String),
  }),
});
/** The answer reached the process that asked. */
export const ApprovalDelivered = eventDefinition("approval.delivered", {
  payload: Schema.Struct({ approvalId: Schema.String }),
});
const Settled = Schema.Struct({ approvalId: Schema.String, reason: Schema.String });
export const ApprovalExpired = eventDefinition("approval.expired", { payload: Settled });
export const ApprovalSuperseded = eventDefinition("approval.superseded", { payload: Settled });
export const ApprovalCancelled = eventDefinition("approval.cancelled", { payload: Settled });
/** The user spoke to the Thread: these expired approvals no longer block continuation. */
const ApprovalAcknowledged = eventDefinition("approval.acknowledged", {
  payload: Schema.Struct({ approvalIds: Schema.Array(Schema.String) }),
});

const ApprovalStatus = Schema.Literals([
  "pending",
  "approved",
  "denied",
  /** The call did not run: its turn ended, its process exited, or the daemon restarted. */
  "expired",
  /** The user attached, so the TUI asks them instead. */
  "superseded",
  /** The user archived the Thread, or interrupted the turn that asked. */
  "cancelled",
]);
export type ApprovalStatus = typeof ApprovalStatus.Type;

export interface ApprovalRow {
  readonly approval_id: string;
  readonly thread_id: string;
  readonly generation: string;
  readonly request_id: string;
  readonly tool: string;
  readonly input_json: string;
  readonly suggestions_json: string;
  readonly title: string | null;
  readonly reason: string | null;
  readonly blocked_path: string | null;
  readonly status: ApprovalStatus;
  readonly scope: "once" | "session" | null;
  readonly deny_reason: string | null;
  readonly requested_at: number;
  readonly answered_at: number | null;
  readonly delivered_at: number | null;
  readonly settled_reason: string | null;
  readonly acknowledged_at: number | null;
}

export const ApprovalView = Schema.Struct({
  id: Schema.String,
  threadId: Schema.String,
  tool: Schema.String,
  input: Schema.Unknown,
  title: Schema.NullOr(Schema.String),
  reason: Schema.NullOr(Schema.String),
  status: ApprovalStatus,
  requestedAt: Schema.String,
});
export type ApprovalView = typeof ApprovalView.Type;

export const toApprovalView = (row: ApprovalRow): ApprovalView => ({
  id: row.approval_id,
  threadId: row.thread_id,
  tool: row.tool,
  input: JSON.parse(row.input_json),
  title: row.title,
  reason: row.reason,
  status: row.status,
  requestedAt: DateTime.formatIso(DateTime.makeUnsafe(row.requested_at)),
});

/** The answer the user recorded, as the driver takes it. */
export const answerOf = (row: ApprovalRow): ApprovalAnswer | undefined =>
  row.status === "approved"
    ? { decision: "allow", scope: row.scope ?? "once" }
    : row.status === "denied"
      ? { decision: "deny", ...(row.deny_reason === null ? {} : { reason: row.deny_reason }) }
      : undefined;

const SUMMARY_MAX_CHARS = 200;

/** What a tool call acts on, whole: a Bash command, a file path, or the input as JSON. */
export const callDetail = (input: unknown, title: string | null): string => {
  const record =
    typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
  const pick = (key: string) => (typeof record[key] === "string" ? record[key] : undefined);
  return (
    pick("command") ??
    pick("file_path") ??
    pick("notebook_path") ??
    pick("url") ??
    title ??
    JSON.stringify(input) ??
    ""
  );
};

/** What a tool call does, in one line: a Bash command, a file path, or the input as JSON. */
export const describeCall = (tool: string, input: unknown, title: string | null): string =>
  `${tool}: ${callDetail(input, title)}`.replaceAll("\n", " ").slice(0, SUMMARY_MAX_CHARS);

/** What an approval's call does, in one line. */
export const describeRow = (row: ApprovalRow): string =>
  describeCall(row.tool, JSON.parse(row.input_json), row.title);

/** The cause key of a pending approval's attention item. */
export const pendingCause = (approvalId: string) => `approval:${approvalId}`;
/** The cause key of a Thread's expired approvals' attention item: one per Thread. */
const expiredCause = (threadId: string) => `approval-expired:${threadId}`;

/** A short id the user can type. */
export const newApprovalId = Effect.fn("approvals.newApprovalId")(function* (
  sql: SqlClient.SqlClient,
) {
  while (true) {
    const id = SecureRandom.uuidV4Unsafe().slice(0, 8);
    const taken = yield* sql`SELECT 1 FROM approvals WHERE approval_id = ${id}`;
    if (taken.length === 0) return id;
  }
});

export const approvalById = (sql: SqlClient.SqlClient, approvalId: string) =>
  sql<ApprovalRow>`SELECT * FROM approvals WHERE approval_id = ${approvalId}`.pipe(
    Effect.map((rows) => rows[0]),
  );

export const approvalByRequest = (
  sql: SqlClient.SqlClient,
  threadId: string,
  generation: string,
  requestId: string,
) =>
  sql<ApprovalRow>`
    SELECT * FROM approvals
    WHERE thread_id = ${threadId} AND generation = ${generation} AND request_id = ${requestId}
  `.pipe(Effect.map((rows) => rows[0]));

/** The Thread's approvals that wait for the user. */
export const pendingApprovals = (sql: SqlClient.SqlClient, threadId: string) =>
  sql<ApprovalRow>`
    SELECT * FROM approvals WHERE thread_id = ${threadId} AND status = 'pending' ORDER BY rowid
  `;

/**
 * A Thread's approvals still waiting for the user. With `answered`, also those whose answer is
 * recorded but not yet confirmed delivered. Only recovery after a crash takes those: anywhere
 * else the deliver effect is still on its way, and its result settles them, so an answer that
 * reached Claude just before the turn ended is never mistaken for a call that never ran.
 */
const unsettled = (
  sql: SqlClient.SqlClient,
  threadId: string,
  options: { readonly generation?: string; readonly answered?: boolean } = {},
) =>
  sql<ApprovalRow>`
    SELECT * FROM approvals
    WHERE thread_id = ${threadId}
      AND (${options.generation ?? null} IS NULL OR generation = ${options.generation ?? null})
      AND (
        status = 'pending'
        OR (${options.answered === true ? 1 : 0} = 1
            AND status IN ('approved', 'denied') AND delivered_at IS NULL)
      )
    ORDER BY rowid
  `;

/**
 * Whether automatic continuation must wait for the user (amendment 9 of #1): an approval expired, so
 * a cut turn's tool call never ran, and the user has not spoken to the Thread since. Crash recovery's
 * continuation (#13) checks this.
 */
export const continuationBlocked = (sql: SqlClient.SqlClient, threadId: string) =>
  sql`
    SELECT 1 FROM approvals
    WHERE thread_id = ${threadId} AND status = 'expired' AND acknowledged_at IS NULL
    LIMIT 1
  `.pipe(Effect.map((rows) => rows.length > 0));

export interface ApprovalContribution {
  readonly events: Array<NewEvent>;
  readonly effects: Array<NewEffect>;
}

/** Expires the given approvals and raises the Thread's expired-approval item. */
export const expireRows = Effect.fn("approvals.expireRows")(function* (
  sql: SqlClient.SqlClient,
  commandId: string,
  now: number,
  rows: ReadonlyArray<ApprovalRow>,
  reason: string,
) {
  if (rows.length === 0) return { events: [], effects: [] } satisfies ApprovalContribution;
  const threadId = rows[0]!.thread_id;
  const thread = yield* Row.readThread(sql, threadId);
  const label = thread === undefined ? threadId : qualifiedName(thread);
  const calls = rows.map(describeRow);
  const resolved = yield* resolveAttention(
    sql,
    { causeKeys: rows.map((row) => pendingCause(row.approval_id)) },
    `The approval expired: ${reason}.`,
  );
  const raised = yield* openAttention(sql, commandId, now, {
    kind: "approval-expired",
    threadId,
    causeKey: expiredCause(threadId),
    summary: `${label}'s approval expired before its tool call could run (${reason}): ${calls.join("; ")}. Regent will not continue the Thread on its own until you speak to it.`,
    hint: `Tell the Thread what to do next with \`regent send ${label} "..."\`, which clears this. If it tries the call again, it asks again.`,
  });
  return combine(
    {
      events: rows.map((row) => newEvent(ApprovalExpired, { approvalId: row.approval_id, reason })),
    },
    { events: resolved },
    raised,
  ) satisfies ApprovalContribution;
});

/**
 * At a turn's end or a process's exit: the Thread's pending approvals expire. `generation` limits
 * it to one process's. After a crash (`afterCrash`), answered ones whose delivery was never
 * confirmed expire too: their deliver effect was cancelled, so nothing else will settle them.
 */
export const expireApprovals = Effect.fn("approvals.expireApprovals")(function* (
  sql: SqlClient.SqlClient,
  commandId: string,
  now: number,
  input: {
    readonly threadId: string;
    readonly generation?: string;
    readonly reason: string;
    readonly afterCrash?: boolean;
  },
) {
  return yield* expireRows(
    sql,
    commandId,
    now,
    yield* unsettled(sql, input.threadId, {
      ...(input.generation === undefined ? {} : { generation: input.generation }),
      answered: input.afterCrash === true,
    }),
    input.reason,
  );
});

/**
 * Settles the Thread's pending approvals with no item of their own, for attach, archive, and the user's
 * interrupt. An answered one is left to its deliver effect.
 */
const settleQuietly = Effect.fn("approvals.settleQuietly")(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  settled: typeof ApprovalSuperseded | typeof ApprovalCancelled,
  reason: string,
) {
  const rows = yield* unsettled(sql, threadId);
  const resolved = yield* resolveAttention(
    sql,
    { causeKeys: rows.map((row) => pendingCause(row.approval_id)) },
    reason,
  );
  return [
    ...rows.map((row) => newEvent(settled, { approvalId: row.approval_id, reason })),
    ...resolved,
  ];
});

/**
 * Attach's part (#10): the user attached to a Thread with a pending approval, so the TUI asks them
 * natively. The attach decider calls this in its own transaction, then stops the headless
 * process, which withdraws the call; the withdrawal then finds nothing to expire.
 */
export const supersedeApprovals = (sql: SqlClient.SqlClient, threadId: string) =>
  settleQuietly(
    sql,
    threadId,
    ApprovalSuperseded,
    "The Thread was attached, so its TUI asks instead.",
  );

/**
 * The user acted on the Thread in a way that drops its pending approvals (archive, or an interrupt):
 * they are cancelled, raise nothing, and never block continuation.
 */
export const cancelApprovals = (sql: SqlClient.SqlClient, threadId: string, reason: string) =>
  settleQuietly(sql, threadId, ApprovalCancelled, reason);

/** The user spoke to the Thread: its expired approvals no longer block continuation. */
export const acknowledgeExpired = Effect.fn("approvals.acknowledgeExpired")(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  resolution: string,
) {
  const rows = yield* sql<{ readonly approval_id: string }>`
    SELECT approval_id FROM approvals
    WHERE thread_id = ${threadId} AND status = 'expired' AND acknowledged_at IS NULL
  `;
  const resolved = yield* resolveAttention(
    sql,
    { causeKeys: [expiredCause(threadId)] },
    resolution,
  );
  return [
    ...(rows.length === 0
      ? []
      : [newEvent(ApprovalAcknowledged, { approvalIds: rows.map((row) => row.approval_id) })]),
    ...resolved,
  ];
});

/** The read model's writes, one per event. */
export const approvalProjectors = (sql: SqlClient.SqlClient) => {
  const settle = (
    settled: typeof ApprovalExpired | typeof ApprovalSuperseded | typeof ApprovalCancelled,
    status: ApprovalStatus,
  ) =>
    projector(settled, (event) =>
      sql`
        UPDATE approvals SET status = ${status}, settled_reason = ${event.payload.reason}
        WHERE approval_id = ${event.payload.approvalId}
      `.pipe(Effect.asVoid),
    );
  return [
    projector(ApprovalOpened, (event) => {
      const p = event.payload;
      return sql`
        INSERT INTO approvals (
          approval_id, thread_id, generation, request_id, tool, input_json, suggestions_json,
          title, reason, blocked_path, status, requested_at
        ) VALUES (
          ${p.approvalId}, ${p.threadId}, ${p.generation}, ${p.requestId}, ${p.tool},
          ${JSON.stringify(p.input ?? null)}, ${JSON.stringify(p.suggestions)}, ${p.title ?? null},
          ${p.reason ?? null}, ${p.blockedPath ?? null}, 'pending', ${event.occurredAt}
        )
      `.pipe(Effect.asVoid);
    }),
    projector(ApprovalAnswered, (event) => {
      const p = event.payload;
      return sql`
        UPDATE approvals SET
          status = ${p.decision === "allow" ? "approved" : "denied"},
          scope = ${p.decision === "allow" ? (p.scope ?? "once") : null},
          deny_reason = ${p.reason ?? null}, answered_at = ${event.occurredAt}
        WHERE approval_id = ${p.approvalId} AND status = 'pending'
      `.pipe(Effect.asVoid);
    }),
    projector(ApprovalDelivered, (event) =>
      sql`
        UPDATE approvals SET delivered_at = ${event.occurredAt}
        WHERE approval_id = ${event.payload.approvalId}
      `.pipe(Effect.asVoid),
    ),
    settle(ApprovalExpired, "expired"),
    settle(ApprovalSuperseded, "superseded"),
    settle(ApprovalCancelled, "cancelled"),
    projector(ApprovalAcknowledged, (event) =>
      sql`
        UPDATE approvals SET acknowledged_at = ${event.occurredAt}
        WHERE ${sql.in("approval_id", event.payload.approvalIds)}
      `.pipe(Effect.asVoid),
    ),
  ];
};
