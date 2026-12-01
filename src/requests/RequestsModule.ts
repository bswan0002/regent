/**
 * Requests (#48): the record of every Request, how a Request and its ending reach their Threads,
 * and the queries behind `regent_request` and `regent requests`.
 *
 * A Request opens in the command that creates it (`thread.delegate`), which enqueues an effect;
 * the effect asks the responder's Thread to queue it (`request.deliver`, under that Thread's
 * lock), so a Daemon restart between the two only delays it: the replay-safe effect is requeued.
 * Its ending goes back the same way to a requester Thread, as a Message that never spends the
 * Wake budget. The lifecycle rules themselves are helpers the owning deciders call
 * (`requests.ts`).
 *
 * Prior art, t3code at commit 73c1866: `OrchestratorMcpService` serves `delegate_task` and
 * `task_status` from one projection of tasks; regent's Request record plays that part. Deviation:
 * t3code delivers a child's completion through the parent's own run queue
 * (`offerDelegatedCompletionDelivery`); regent delivers it as a queued Message in the parent's
 * Inbox, which #49 turns into steer-or-queue with batching.
 */
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { AgentCredentials, authenticateAgent } from "../adapters/agentIdentity.ts";
import { command, CommandRejected, effect, type ModuleFactory, query } from "../engine/Module.ts";
import * as Decisions from "../headless/decisions.ts";
import {
  firstLine,
  REQUEST_DELIVER,
  REQUEST_ENDED,
  REQUEST_OPENED,
  REQUEST_SEND_EFFECT,
  type RequestKind,
  type RequestRow,
  type RequestState,
  requestById,
} from "./requests.ts";

/** One Request's full state, or the caller's open outgoing Requests. */
export const REQUEST_GET = "request.get";
/** Open Requests: an agent's outgoing ones, or the fleet's for Ben. */
export const REQUEST_LIST = "request.list";

const DeliverPayload = Schema.Struct({ requestId: Schema.String });
const SendEffectPayload = Schema.Struct({ requestId: Schema.String, to: Schema.String });

const GetInput = Schema.Struct({
  requestId: Schema.String,
  /** An agent asking: it sees only Requests it sent or serves. Absent: Ben. */
  from: Schema.optionalKey(AgentCredentials),
});
const ListInput = Schema.Struct({
  from: Schema.optionalKey(AgentCredentials),
  /** Ended Requests too. */
  all: Schema.optionalKey(Schema.Boolean),
});

export interface RequestView {
  readonly id: string;
  readonly kind: RequestKind;
  /** `ben`, or the requesting Thread as `project/name`. */
  readonly requester: string;
  readonly requesterId: string | null;
  readonly responder: string;
  readonly responderId: string;
  readonly task: string;
  readonly firstLine: string;
  readonly state: RequestState;
  /** The Reply, or why it failed or was cancelled, once it ended. */
  readonly outcome: string | null;
  readonly endedBy: string | null;
  readonly createdAt: string;
  readonly endedAt: string | null;
  /** Seconds since it opened, to its end if it ended. */
  readonly ageSeconds: number;
}

export interface RequestListResult {
  readonly requests: ReadonlyArray<RequestView>;
}

const reject = (reason: string) => Effect.fail(new CommandRejected({ reason }));

const iso = (millis: number | null) =>
  millis === null ? null : DateTime.formatIso(DateTime.makeUnsafe(millis));

export interface RequestsModuleOptions {
  readonly configDir: string;
}

export const makeRequestsModule: (options: RequestsModuleOptions) => ModuleFactory = Effect.fn(
  "RequestsModule.makeRequestsModule",
)(function* (options) {
  const sql = yield* SqlClient.SqlClient;
  const decisions = Decisions.make(sql, options.configDir);

  const labels = Effect.fn("RequestsModule.labels")(function* (ids: ReadonlyArray<string>) {
    const threadIds = [...new Set(ids)].filter((id) => id !== "ben" && id !== "regent");
    const rows =
      threadIds.length === 0
        ? []
        : yield* sql<{
            readonly thread_id: string;
            readonly project: string;
            readonly name: string;
          }>`
            SELECT thread_id, project, name FROM threads WHERE ${sql.in("thread_id", threadIds)}
          `;
    return new Map(rows.map((row) => [row.thread_id, `${row.project}/${row.name}`] as const));
  });

  const views = Effect.fn("RequestsModule.views")(function* (rows: ReadonlyArray<RequestRow>) {
    const now = yield* Clock.currentTimeMillis;
    const named = yield* labels(rows.flatMap((row) => [row.requester, row.responder]));
    const label = (id: string) => (id === "ben" ? "ben" : (named.get(id) ?? id));
    return rows.map((row): RequestView => ({
      id: row.request_id,
      kind: row.kind,
      requester: label(row.requester),
      requesterId: row.requester === "ben" ? null : row.requester,
      responder: label(row.responder),
      responderId: row.responder,
      task: row.task,
      firstLine: firstLine(row.task),
      state: row.state,
      outcome: row.outcome,
      endedBy: row.ended_by === null ? null : label(row.ended_by),
      createdAt: iso(row.created_at)!,
      endedAt: iso(row.ended_at),
      ageSeconds: Math.max(0, Math.round(((row.ended_at ?? now) - row.created_at) / 1000)),
    }));
  });

  /** Who asks: Ben, or the Thread the credentials prove. */
  const asker = (from: AgentCredentials | undefined) =>
    from === undefined
      ? Effect.succeed("ben")
      : authenticateAgent(sql, from).pipe(Effect.map((thread) => thread.thread_id));

  return {
    name: "requests",
    commands: {
      /**
       * Queues a Request at its responder, or its ending at its requester, whichever Thread this
       * is. Each part is queued once, by its Message id, so a re-run effect does nothing.
       */
      [REQUEST_DELIVER]: command(DeliverPayload, ({ commandId, threadId, payload }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return yield* reject("A Request is delivered to a Thread.");
          const request = yield* requestById(sql, payload.requestId);
          if (request === undefined) return yield* reject(`No Request ${payload.requestId}.`);
          const thread = yield* decisions.threadById(threadId);
          // An archived Thread takes nothing; its own Requests were failed when it was archived.
          if (thread === undefined || thread.archived_at !== null) return {};
          const part =
            threadId === request.responder && request.state === "open"
              ? ("request" as const)
              : threadId === request.requester && request.state !== "open"
                ? ("ending" as const)
                : undefined;
          if (part === undefined) return {};
          const messageId = `${part}:${request.request_id}`;
          const exists = yield* sql`SELECT 1 FROM messages WHERE message_id = ${messageId}`;
          if (exists.length > 0) return {};
          const sender = part === "request" ? request.requester : request.responder;
          const named = yield* labels([sender]);
          const queued = yield* decisions.queueMessage(commandId, threadId, {
            messageId,
            sender,
            senderName: sender === "ben" ? "ben" : (named.get(sender) ?? sender),
            body: part === "request" ? request.task : (request.outcome ?? ""),
            requestId: request.request_id,
            requestPart: part,
            // A Request spends its responder's Wake budget; an ending never spends its
            // requester's (#44, stories 39 and 79).
            free: part === "ending",
          });
          return { events: queued.events, effects: queued.effects };
        }),
      ),
    },
    projectors: {
      [REQUEST_OPENED]: (event) => {
        const p = event.payload as {
          requestId: string;
          kind: RequestKind;
          requester: string;
          responder: string;
          task: string;
        };
        return sql`
          INSERT INTO requests (request_id, kind, requester, responder, task, state, created_at)
          VALUES (${p.requestId}, ${p.kind}, ${p.requester}, ${p.responder}, ${p.task}, 'open',
            ${event.occurredAt})
        `.pipe(Effect.asVoid);
      },
      [REQUEST_ENDED]: (event) => {
        const p = event.payload as {
          requestId: string;
          state: RequestState;
          outcome: string;
          endedBy: string;
          turnId: string | null;
        };
        // Whichever ending commits first wins (#44, "Requests").
        return sql`
          UPDATE requests SET state = ${p.state}, outcome = ${p.outcome}, ended_by = ${p.endedBy},
            reply_turn_id = ${p.turnId}, ended_at = ${event.occurredAt}
          WHERE request_id = ${p.requestId} AND state = 'open'
        `.pipe(Effect.asVoid);
      },
    },
    effects: {
      [REQUEST_SEND_EFFECT]: effect(SendEffectPayload, {
        processBound: false,
        execute: ({ payload }) =>
          Effect.succeed({
            type: REQUEST_DELIVER,
            threadId: payload.to,
            payload: { requestId: payload.requestId },
          }),
      }),
    },
    queries: {
      [REQUEST_GET]: query(GetInput, (input) =>
        Effect.gen(function* () {
          const who = yield* asker(input.from);
          const request = yield* requestById(sql, input.requestId);
          if (
            request === undefined ||
            (who !== "ben" && request.requester !== who && request.responder !== who)
          ) {
            return yield* reject(
              `No Request ${input.requestId}${who === "ben" ? "" : " that you sent or serve"}.`,
            );
          }
          return (yield* views([request]))[0]!;
        }),
      ),
      [REQUEST_LIST]: query(ListInput, (input) =>
        Effect.gen(function* () {
          const who = yield* asker(input.from);
          const all = input.all === true ? 1 : 0;
          const rows =
            who === "ben"
              ? yield* sql<RequestRow>`
                  SELECT * FROM requests WHERE (${all} = 1 OR state = 'open') ORDER BY rowid
                `
              : yield* sql<RequestRow>`
                  SELECT * FROM requests
                  WHERE requester = ${who} AND (${all} = 1 OR state = 'open') ORDER BY rowid
                `;
          return { requests: yield* views(rows) } satisfies RequestListResult;
        }),
      ),
    },
  };
});
