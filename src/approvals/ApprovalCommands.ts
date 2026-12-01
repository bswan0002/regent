/**
 * The Approval commands and the answer's delivery (ticket #12), registered by the Headless
 * module, whose Supervisor holds the processes that ask. See `approvals.ts` for the flow.
 *
 * Prior art, t3code at commit 73c1866: `RuntimeRequestService.respond`
 * (`apps/server/src/orchestration-v2/RuntimeRequestService.ts:66-142`) persists the answer, then
 * delivers it as an effect after checking the session is live; regent's process-bound
 * `approval.deliver` does the same through the Supervisor. Deviations:
 * - t3code answers from its own UI. regent's answer is a CLI command only Ben may send
 *   (`protocol.ts` `BEN_ONLY_COMMANDS`), addressed to the Approval's Thread so it is decided in
 *   order with the turn end or exit that would expire it.
 * - An answer that finds the process no longer waiting expires the Approval with an Attention
 *   item, where t3code marks the request `not_resumable` (`PSM:971-1030`) and shows it in place.
 * - Approvals get short ids Ben can type; t3code's are UUIDs behind a card.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import {
  command,
  CommandRejected,
  effect,
  query,
  type CommandHandler,
  type EffectHandler,
  type QueryHandler,
} from "../engine/Module.ts";
import { combine, openAttention, resolveAttention, threadLabel } from "../attention/attention.ts";
import * as Supervisor from "../headless/Supervisor.ts";
import {
  answerOf,
  APPROVAL_ANSWERED,
  APPROVAL_DELIVERED,
  APPROVAL_OPENED,
  approvalById,
  approvalByRequest,
  type ApprovalView,
  describeCall,
  describeRow,
  expireRows,
  newApprovalId,
  pendingCause,
  toApprovalView,
} from "./approvals.ts";

/**
 * Ben answers an Approval: `regent approve` or `regent deny`. Only the CLI may send it. It is
 * addressed to the Approval's Thread, so it is decided under that Thread's lock, in order with
 * the turn end or exit that would expire it.
 */
export const APPROVAL_ANSWER = "approval.answer";
/** One Approval by id, for the CLI to find its Thread. */
export const APPROVAL_GET = "approval.get";
/** The deliver effect reports whether the answer reached the process that asked. */
const APPROVAL_SETTLE = "approval.settle";
const APPROVAL_DELIVER_EFFECT = "approval.deliver";

const RequestPayload = Schema.Struct({
  generation: Schema.String,
  requestId: Schema.String,
  tool: Schema.String,
  input: Schema.Unknown,
  suggestions: Schema.Array(Schema.Unknown),
  title: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
  blockedPath: Schema.optionalKey(Schema.String),
});
const WithdrawnPayload = Schema.Struct({ generation: Schema.String, requestId: Schema.String });
const AnswerPayload = Schema.Struct({
  approvalId: Schema.String,
  decision: Schema.Literals(["allow", "deny"]),
  /** For `allow`: `session` allows the same call for the rest of the session. */
  scope: Schema.optionalKey(Schema.Literals(["once", "session"])),
  /** For `deny`: told to the agent. */
  reason: Schema.optionalKey(Schema.String),
});
const SettlePayload = Schema.Struct({ approvalId: Schema.String, delivered: Schema.Boolean });
const DeliverPayload = Schema.Struct({ approvalId: Schema.String });

export interface ApprovalRequestResult {
  readonly approvalId: string;
}

export interface ApprovalAnswerResult {
  readonly approvalId: string;
  /** The Thread as `project/name`. */
  readonly thread: string;
  readonly call: string;
  readonly decision: "allow" | "deny";
}

const reject = (reason: string) => Effect.fail(new CommandRejected({ reason }));

const normalize = (approvalId: string) => approvalId.trim().toLowerCase();

const noSuchApproval = (approvalId: string) =>
  `No Approval has id ${approvalId}. \`regent attention\` lists the pending ones.`;

const STATUS_TEXT = {
  approved: "already approved",
  denied: "already denied",
  expired:
    "expired: its tool call never ran, and the Thread no longer waits for it. Send the Thread a Message to go on; if it tries the call again, it asks again",
  superseded: "superseded: you attached to the Thread, so its TUI asks you instead",
  cancelled: "cancelled: you archived its Thread or interrupted its turn",
} as const;

export const makeApprovalCommands = (deps: {
  readonly sql: SqlClient.SqlClient;
  readonly supervisor: Supervisor.Supervisor;
}): {
  readonly commands: Record<string, CommandHandler>;
  readonly effects: Record<string, EffectHandler>;
  readonly queries: Record<string, QueryHandler>;
} => {
  const { sql, supervisor } = deps;
  return {
    commands: {
      // The Supervisor records a held tool call. Only the Lease holder's process may ask.
      [Supervisor.APPROVAL_REQUEST]: command(
        RequestPayload,
        ({ commandId, threadId, payload }, { now }) =>
          Effect.gen(function* () {
            if (threadId === undefined) return yield* reject("An Approval needs a Thread.");
            const existing = yield* approvalByRequest(
              sql,
              threadId,
              payload.generation,
              payload.requestId,
            );
            if (existing !== undefined) {
              return { result: { approvalId: existing.approval_id } };
            }
            const thread = yield* sql<{ readonly archived_at: number | null }>`
              SELECT archived_at FROM threads WHERE thread_id = ${threadId}
            `;
            if (thread[0] === undefined || thread[0].archived_at !== null) {
              return yield* reject("The Thread is unknown or archived.");
            }
            const lease = yield* sql<{ readonly generation: string }>`
              SELECT generation FROM leases WHERE thread_id = ${threadId}
            `;
            if (lease[0]?.generation !== payload.generation) {
              return yield* reject("Only the Thread's Lease holder can ask for an Approval.");
            }
            const approvalId = yield* newApprovalId(sql);
            const label = (yield* threadLabel(sql, threadId)) ?? threadId;
            const call = describeCall(payload.tool, payload.input, payload.title ?? null);
            const raised = yield* openAttention(sql, commandId, now, {
              kind: "approval-pending",
              threadId,
              causeKey: pendingCause(approvalId),
              summary: `${label} waits for your Approval ${approvalId} to run ${call}${payload.reason === undefined ? "" : ` (${payload.reason})`}.`,
              hint: `Run \`regent approve ${approvalId}\` (add --session to allow it for the rest of the session) or \`regent deny ${approvalId} [reason]\`.`,
            });
            return {
              ...combine(
                {
                  events: [
                    {
                      type: APPROVAL_OPENED,
                      payload: { approvalId, threadId, ...payload },
                    },
                  ],
                },
                raised,
              ),
              result: { approvalId } satisfies ApprovalRequestResult,
            };
          }),
      ),
      // Claude withdrew the call, as an interrupt does: it did not run.
      [Supervisor.APPROVAL_WITHDRAWN]: command(
        WithdrawnPayload,
        ({ commandId, threadId, payload }, { now }) =>
          Effect.gen(function* () {
            if (threadId === undefined) return {};
            const row = yield* approvalByRequest(
              sql,
              threadId,
              payload.generation,
              payload.requestId,
            );
            // An answered one is settled by its deliver effect, which now finds no request.
            if (row?.status !== "pending") return {};
            return yield* expireRows(sql, commandId, now, [row], "Claude withdrew the request");
          }),
      ),
      // Persisted first, then handed to the process (t3code `RuntimeRequestService.ts:66-142`).
      [APPROVAL_ANSWER]: command(AnswerPayload, ({ commandId, threadId, payload }) =>
        Effect.gen(function* () {
          const approvalId = normalize(payload.approvalId);
          const row = yield* approvalById(sql, approvalId);
          if (row === undefined || row.thread_id !== threadId) {
            return yield* reject(noSuchApproval(payload.approvalId));
          }
          if (row.status !== "pending") {
            return yield* reject(`Approval ${approvalId} is ${STATUS_TEXT[row.status]}.`);
          }
          const label = (yield* threadLabel(sql, row.thread_id)) ?? row.thread_id;
          const resolved = yield* resolveAttention(
            sql,
            { causeKeys: [pendingCause(approvalId)] },
            payload.decision === "allow" ? "Ben approved it." : "Ben denied it.",
          );
          return {
            events: [
              {
                type: APPROVAL_ANSWERED,
                payload: {
                  approvalId,
                  decision: payload.decision,
                  ...(payload.decision === "allow" ? { scope: payload.scope ?? "once" } : {}),
                  ...(payload.decision === "deny" && payload.reason !== undefined
                    ? { reason: payload.reason }
                    : {}),
                },
              },
              ...resolved,
            ],
            effects: [
              {
                id: `effect:approval:${commandId}`,
                type: APPROVAL_DELIVER_EFFECT,
                payload: { approvalId },
              },
            ],
            result: {
              approvalId,
              thread: label,
              call: describeRow(row),
              decision: payload.decision,
            } satisfies ApprovalAnswerResult,
          };
        }),
      ),
      [APPROVAL_SETTLE]: command(SettlePayload, ({ commandId, payload }, { now }) =>
        Effect.gen(function* () {
          const row = yield* approvalById(sql, payload.approvalId);
          if (row === undefined || row.delivered_at !== null) return {};
          if (row.status !== "approved" && row.status !== "denied") return {};
          if (payload.delivered) {
            return {
              events: [{ type: APPROVAL_DELIVERED, payload: { approvalId: row.approval_id } }],
            };
          }
          return yield* expireRows(
            sql,
            commandId,
            now,
            [row],
            "the Headless process that asked was gone before your answer reached it",
          );
        }),
      ),
    },
    queries: {
      [APPROVAL_GET]: query(Schema.Struct({ approvalId: Schema.String }), ({ approvalId }) =>
        approvalById(sql, normalize(approvalId)).pipe(
          Effect.flatMap((row) =>
            row === undefined
              ? reject(noSuchApproval(approvalId))
              : Effect.succeed(toApprovalView(row) satisfies ApprovalView),
          ),
        ),
      ),
    },
    effects: {
      // Process-bound: after a Daemon crash the process that asked is gone, and recovery has
      // expired the Approval.
      [APPROVAL_DELIVER_EFFECT]: effect(DeliverPayload, {
        processBound: true,
        execute: Effect.fn("ApprovalCommands.deliver")(function* ({ threadId, payload }) {
          const row = yield* approvalById(sql, payload.approvalId);
          const answer = row === undefined ? undefined : answerOf(row);
          if (row === undefined || answer === undefined || row.delivered_at !== null) return;
          const delivered = yield* supervisor.answerApproval(
            row.thread_id,
            row.generation,
            row.request_id,
            answer,
          );
          return {
            type: APPROVAL_SETTLE,
            ...(threadId === undefined ? {} : { threadId }),
            payload: { approvalId: row.approval_id, delivered },
          };
        }),
      }),
    },
  };
};
