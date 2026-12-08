/**
 * The approval commands and the answer's delivery (ticket #12), registered by the headless
 * module, whose Supervisor holds the processes that ask. See `approvals.ts` for the flow.
 *
 * Prior art, t3code at commit 73c1866: `RuntimeRequestService.respond`
 * (`apps/server/src/orchestration-v2/RuntimeRequestService.ts:66-142`) persists the answer, then
 * delivers it as an effect after checking the session is live; regent's process-bound
 * `approval.deliver` does the same through the Supervisor. Deviations:
 * - t3code answers from its own UI. regent's answer is a command the user or any agent may send
 *   (ADR-0020), and no hook, addressed to the approval's Thread so it is decided in order with the
 *   turn end or exit that would expire it.
 * - An answer that finds the process no longer waiting expires the approval with an attention
 *   item, where t3code marks the request `not_resumable` (`PSM:971-1030`) and shows it in place.
 * - Approvals get short ids the user can type; t3code's are UUIDs behind a card.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import {
  actorOf,
  command,
  CommandRejected,
  effect,
  query,
  type CommandHandler,
  type EffectHandler,
  type QueryHandler,
  stage,
} from "../engine/Module.ts";
import { authenticateAgent } from "../adapters/agentIdentity.ts";
import { openAttention, resolveAttention } from "../attention/attention.ts";
import * as Reports from "../headless/reports.ts";
import type * as Supervisor from "../headless/Supervisor.ts";
import {
  answerOf,
  ApprovalAnswered,
  approvalById,
  approvalByRequest,
  ApprovalDelivered,
  ApprovalOpened,
  describeCall,
  describeRow,
  expireRows,
  newApprovalId,
  pendingCause,
  toApprovalView,
} from "./approvals.ts";
import { newEvent } from "../engine/Event.ts";
import { commandOperation, NoResult } from "../engine/Operation.ts";
import { APPROVAL_ANSWER, APPROVAL_GET, ApprovalAnswer, ApprovalGet } from "./operations.ts";
import * as Row from "../threads/row.ts";
import { qualifiedName } from "../threads/vocabulary.ts";

/** The deliver effect reports whether the answer reached the process that asked. */
const APPROVAL_SETTLE = "approval.settle";
const APPROVAL_DELIVER_EFFECT = "approval.deliver";

const DeliverPayload = Schema.Struct({ approvalId: Schema.String });

const ApprovalSettle = commandOperation(APPROVAL_SETTLE, {
  payload: Schema.Struct({ approvalId: Schema.String, delivered: Schema.Boolean }),
  result: NoResult,
});

const reject = (reason: string) => Effect.fail(new CommandRejected({ reason }));

const normalize = (approvalId: string) => approvalId.trim().toLowerCase();

const noSuchApproval = (approvalId: string) =>
  `No approval has id ${approvalId}. \`regent attention\` lists the pending ones.`;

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
      // The Supervisor records a held tool call. Only the lease holder's process may ask.
      [Reports.APPROVAL_REQUEST]: command(
        Reports.ApprovalRequest,
        ({ commandId, threadId, payload }, { now }) =>
          Effect.gen(function* () {
            if (threadId === undefined) return yield* reject("An approval needs a Thread.");
            const existing = yield* approvalByRequest(
              sql,
              threadId,
              payload.generation,
              payload.requestId,
            );
            if (existing !== undefined) {
              return { result: { approvalId: existing.approval_id } };
            }
            const thread = yield* Row.readThread(sql, threadId);
            if (!Row.isLive(thread)) {
              return yield* reject("The Thread is unknown or archived.");
            }
            const lease = yield* sql<{ readonly generation: string }>`
              SELECT generation FROM leases WHERE thread_id = ${threadId}
            `;
            if (lease[0]?.generation !== payload.generation) {
              return yield* reject("Only the Thread's lease holder can ask for an approval.");
            }
            const approvalId = yield* newApprovalId(sql);
            const label = qualifiedName(thread);
            const call = describeCall(payload.tool, payload.input, payload.title ?? null);
            const raised = yield* openAttention(sql, commandId, now, {
              kind: "approval-pending",
              threadId,
              causeKey: pendingCause(approvalId),
              summary: `${label} waits for your approval ${approvalId} to run ${call}${payload.reason === undefined ? "" : ` (${payload.reason})`}.`,
              hint: `Run \`regent approve ${approvalId}\` (add --session to allow it for the rest of the session) or \`regent deny ${approvalId} [reason]\`.`,
            });
            yield* stage([
              newEvent(ApprovalOpened, { approvalId, threadId, ...payload }),
              ...raised.events,
            ]);
            return { result: { approvalId } };
          }),
      ),
      // The harness withdrew the call, as an interrupt does: it did not run. Claude and Codex both
      // withdraw, so the reason names neither (#346).
      [Reports.APPROVAL_WITHDRAWN]: command(
        Reports.ApprovalWithdrawn,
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
            const expired = yield* expireRows(
              sql,
              commandId,
              now,
              [row],
              "the harness withdrew the request",
            );
            yield* stage(expired.events);
            return { effects: expired.effects };
          }),
      ),
      // Persisted first, then handed to the process (t3code `RuntimeRequestService.ts:66-142`).
      [APPROVAL_ANSWER]: command(ApprovalAnswer, (sent) =>
        Effect.gen(function* () {
          const { commandId, threadId, payload } = sent;
          const approvalId = normalize(payload.approvalId);
          const row = yield* approvalById(sql, approvalId);
          if (row === undefined || row.thread_id !== threadId) {
            return yield* reject(noSuchApproval(payload.approvalId));
          }
          if (row.status !== "pending") {
            return yield* reject(`Approval ${approvalId} is ${STATUS_TEXT[row.status]}.`);
          }
          // Any agent may answer (ADR-0020); the answer records its Thread, and its text names it.
          const agent =
            payload.from === undefined ? undefined : yield* authenticateAgent(sql, payload.from);
          const thread = yield* Row.readThread(sql, row.thread_id);
          const label = thread === undefined ? row.thread_id : qualifiedName(thread);
          const verb = payload.decision === "allow" ? "approved" : "denied";
          const resolved = yield* resolveAttention(
            sql,
            { causeKeys: [pendingCause(approvalId)] },
            agent !== undefined
              ? `${qualifiedName(agent)} ${verb} it.`
              : sent.unidentifiedAgent === true
                ? `An unidentified agent ${verb} it.`
                : `You ${verb} it.`,
          );
          yield* stage([
            newEvent(ApprovalAnswered, {
              approvalId,
              decision: payload.decision,
              by: actorOf(sent, agent),
              ...(payload.decision === "allow" ? { scope: payload.scope ?? "once" } : {}),
              ...(payload.decision === "deny" && payload.reason !== undefined
                ? { reason: payload.reason }
                : {}),
            }),
            ...resolved,
          ]);
          return {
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
            },
          };
        }),
      ),
      [APPROVAL_SETTLE]: command(ApprovalSettle, ({ commandId, payload }, { now }) =>
        Effect.gen(function* () {
          const row = yield* approvalById(sql, payload.approvalId);
          if (row === undefined || row.delivered_at !== null) return {};
          if (row.status !== "approved" && row.status !== "denied") return {};
          if (payload.delivered) {
            yield* stage([newEvent(ApprovalDelivered, { approvalId: row.approval_id })]);
            return {};
          }
          const expired = yield* expireRows(
            sql,
            commandId,
            now,
            [row],
            "the headless process that asked was gone before your answer reached it",
          );
          yield* stage(expired.events);
          return { effects: expired.effects };
        }),
      ),
    },
    queries: {
      [APPROVAL_GET]: query(ApprovalGet, ({ approvalId }) =>
        approvalById(sql, normalize(approvalId)).pipe(
          Effect.flatMap((row) =>
            row === undefined
              ? reject(noSuchApproval(approvalId))
              : Effect.succeed(toApprovalView(row)),
          ),
        ),
      ),
    },
    effects: {
      // Process-bound: after a daemon crash the process that asked is gone, and recovery has
      // expired the approval.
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
