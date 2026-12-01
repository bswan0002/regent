/**
 * Headless Threads and Messages that wake (ticket #4): the Inbox, deliveries, the Lease, and the
 * Turn ledger, decided as engine commands, with the Supervisor running the processes.
 *
 * A Message sent to an idle Thread Wakes it: the send schedules a delivery, and the deliver
 * effect starts or reuses the Thread's Headless process and prompts it. A Message to a busy
 * Thread waits in the Inbox; when the turn ends, every waiting Message goes out together as one
 * prompt, in arrival order (story 76). The process stays warm for the idle timeout, then
 * exits; its exit releases the Lease.
 *
 * Prior art, t3code at commit 73c1866:
 * - `sendToThread` (`apps/server/src/orchestration-v2/ThreadManagementService.ts:905-1039`):
 *   refuse archived Threads, and return the outcome as recorded in the command's own events.
 *   The outcome is the initial one (amendment 3 of #1): `woke` or `queued`. Later changes are
 *   recorded on the Message and shown by `show` and `peek`.
 * - Effect ids derive from the command, and a deliver effect that finds its delivery already
 *   handled does nothing, so a re-run never prompts twice.
 * - Archive cancels the Thread's unsettled effects (amendment 2) and stops its process.
 * Deviations:
 * - t3code queues each Message as its own run (`O2/QueuedRunOrder.ts:13-51`); regent batches
 *   (story 76).
 * - t3code cancels undelivered Messages silently on archive (`Orchestrator.ts:5910-5931`);
 *   regent fails them and returns them in the archive result, which tells `ben`. Telling
 *   agent senders arrives with agent messaging (#6).
 * - Turn origin is `regent` for a turn started by a delivery and `harness` for one pi started
 *   by itself. `ben` arrives with Attach, where Ben types (#9, #10).
 */
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import {
  command,
  CommandRejected,
  DaemonEngine,
  type Decision,
  effect,
  type ModuleFactory,
  type NewEffect,
  type NewEvent,
  type StoredEvent,
  stream,
} from "../engine/Module.ts";
import { MAX_EFFECT_ATTEMPTS } from "../engine/Worker.ts";
import { THREAD_ARCHIVE } from "../threads/ThreadsModule.ts";
import type { Harness } from "../threads/vocabulary.ts";
import type { HeadlessDrivers } from "./Driver.ts";
import { isSameProcess } from "./processIdentity.ts";
import * as ReadModel from "./readModel.ts";
import * as Supervisor from "./Supervisor.ts";

export const MESSAGE_SEND = "message.send";
/** Wall time, not the Daemon clock: the OS reaps the process on its own schedule. */
const ORPHAN_EXIT_WAIT_MS = 5_000;
export const THREAD_PEEK = "thread.peek";

// Commands the deliver effect reports with.
const DELIVERY_CONFIRM = "delivery.confirm";
const DELIVERY_FAIL = "delivery.fail";
const HEADLESS_RECOVER = "headless.recover";
const HEADLESS_DELIVER_EFFECT = "headless.deliver";
const HEADLESS_STOP_EFFECT = "headless.stop";

// Events. Each carries what its projector writes.
const MESSAGE_QUEUED = "message.queued";
const MESSAGE_FAILED = "message.failed";
const DELIVERY_SCHEDULED = "delivery.scheduled";
const DELIVERY_SENT_EVENT = "delivery.sent";
const DELIVERY_FAILED_EVENT = "delivery.failed";
const DELIVERY_CANCELLED = "delivery.cancelled";
const LEASE_ACQUIRED = "lease.acquired";
const LEASE_RELEASED = "lease.released";
const SESSION_CHANGED = "session.changed";
const TURN_STARTED_EVENT = "turn.started";
const TURN_ENDED_EVENT = "turn.ended";

export const DeliveryMode = Schema.Literals(["queue", "steer", "interrupt"]);
export type DeliveryMode = typeof DeliveryMode.Type;

/** What a send did at once. Changes after that are recorded on the Message. */
export type SendOutcome = "woke" | "queued";

export interface SendResult {
  readonly messageId: string;
  readonly outcome: SendOutcome;
}

export interface FailedMessage {
  readonly messageId: string;
  readonly sender: string;
  readonly body: string;
}

const SendPayload = Schema.Struct({
  body: Schema.String.check(Schema.isNonEmpty()),
  deliveryMode: Schema.optionalKey(DeliveryMode),
});

const TurnOutcome = Schema.Literals(["completed", "interrupted", "failed"]);

const StartedPayload = Schema.Struct({
  generation: Schema.String,
  pid: Schema.Number,
  processStart: Schema.String,
  sessionRef: Schema.String,
});
const ExitedPayload = Schema.Struct({
  generation: Schema.String,
  code: Schema.optionalKey(Schema.Number),
  detail: Schema.String,
});
const SessionChangedPayload = Schema.Struct({
  generation: Schema.String,
  sessionRef: Schema.String,
});
const TurnStartedPayload = Schema.Struct({
  turnId: Schema.String,
  deliveryId: Schema.optionalKey(Schema.String),
});
const TurnEndedPayload = Schema.Struct({
  turnId: Schema.String,
  outcome: TurnOutcome,
  finalText: Schema.optionalKey(Schema.String),
});
const DeliverySentPayload = Schema.Struct({
  deliveryId: Schema.String,
  disposition: Schema.Literals(["started", "queued", "handled"]),
});
const DeliveryFailedPayload = Schema.Struct({
  deliveryId: Schema.String,
  error: Schema.String,
});
const DeliverEffectPayload = Schema.Struct({ deliveryId: Schema.String });

interface ThreadRow {
  readonly thread_id: string;
  readonly project: string;
  readonly name: string;
  readonly harness: Harness;
  readonly session_ref: string | null;
  readonly archived_at: number | null;
}

const reject = (reason: string) => Effect.fail(new CommandRejected({ reason }));

/**
 * The prompt for a batch. One Message from Ben reads as if he typed it. A batch numbers its
 * Messages and names each sender. The full sender envelope (Project, Delivery mode) arrives
 * with agent messaging (#6).
 */
const formatPrompt = (messages: ReadonlyArray<ReadModel.MessageRow>): string => {
  if (messages.length === 1 && messages[0]!.sender === "ben") return messages[0]!.body;
  return [
    `${messages.length} Messages arrived while you were working. Read them all before you answer.`,
    ...messages.map((message, index) => `[${index + 1}] From ${message.sender}:\n${message.body}`),
  ].join("\n\n");
};

/** What Peek shows for a committed event, or undefined for events it does not show. */
const peekEvent = (event: StoredEvent): Record<string, unknown> | undefined => {
  const payload = event.payload as Record<string, unknown>;
  const at = new Date(event.occurredAt).toISOString();
  switch (event.type) {
    case MESSAGE_QUEUED:
      return {
        type: "message",
        at,
        messageId: payload["messageId"],
        sender: payload["sender"],
        body: payload["body"],
        outcome: payload["outcome"],
      };
    case DELIVERY_SCHEDULED:
      return { type: "delivering", at, messageIds: payload["messageIds"] };
    case DELIVERY_SENT_EVENT:
      return payload["done"] === true
        ? { type: "delivered", at, messageIds: payload["messageIds"] }
        : { type: "accepted", at, deliveryId: payload["deliveryId"] };
    case MESSAGE_FAILED:
      return {
        type: "messages-failed",
        at,
        messageIds: payload["messageIds"],
        reason: payload["reason"],
      };
    case TURN_STARTED_EVENT:
      return { type: "turn-started", at, turnId: payload["turnId"], origin: payload["origin"] };
    case TURN_ENDED_EVENT:
      return {
        type: "turn-ended",
        at,
        turnId: payload["turnId"],
        outcome: payload["outcome"],
        finalText: payload["finalText"],
      };
    case LEASE_ACQUIRED:
      return { type: "process-started", at, pid: payload["pid"] };
    case LEASE_RELEASED:
      return { type: "process-exited", at, detail: payload["detail"] };
    case SESSION_CHANGED:
      return { type: "session-changed", at, sessionRef: payload["sessionRef"] };
    default:
      return undefined;
  }
};

export interface HeadlessModuleOptions {
  readonly configDir: string;
  readonly drivers: HeadlessDrivers;
}

export const makeHeadlessModule = (options: HeadlessModuleOptions): ModuleFactory =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const engine = yield* DaemonEngine;
    const readModel = ReadModel.make(sql);
    const supervisor = yield* Supervisor.make({
      sql,
      engine,
      drivers: options.drivers,
      configDir: options.configDir,
    });

    const threadById = (threadId: string) =>
      sql<ThreadRow>`
        SELECT thread_id, project, name, harness, session_ref, archived_at
        FROM threads WHERE thread_id = ${threadId}
      `.pipe(Effect.map((rows) => rows[0]));

    const describe = (row: ThreadRow) => `${row.project}/${row.name}`;

    /**
     * A delivery of every Message waiting in the Inbox, when there are any. `alsoWaiting` are
     * Messages this same command adds.
     */
    const scheduleDelivery = (
      commandId: string,
      waiting: ReadonlyArray<string>,
    ): { readonly events: Array<NewEvent>; readonly effects: Array<NewEffect> } => {
      if (waiting.length === 0) return { events: [], effects: [] };
      const deliveryId = `delivery:${commandId}`;
      return {
        events: [{ type: DELIVERY_SCHEDULED, payload: { deliveryId, messageIds: waiting } }],
        effects: [
          { id: `effect:${deliveryId}`, type: HEADLESS_DELIVER_EFFECT, payload: { deliveryId } },
        ],
      };
    };

    const pendingIds = (threadId: string) =>
      readModel
        .inbox(threadId)
        .pipe(
          Effect.map((rows) =>
            rows.filter((row) => row.status === "pending").map((row) => row.message_id),
          ),
        );

    /** After a turn or delivery finishes: deliver what waited, if nothing else is under way. */
    const deliverWaiting = (commandId: string, threadId: string) =>
      Effect.gen(function* () {
        const thread = yield* threadById(threadId);
        if (thread === undefined || thread.archived_at !== null) return { events: [], effects: [] };
        return scheduleDelivery(commandId, yield* pendingIds(threadId));
      });

    const messagesOf = (deliveryId: string) =>
      sql<ReadModel.MessageRow>`
        SELECT * FROM messages WHERE delivery_id = ${deliveryId} ORDER BY rowid
      `;

    const deliveryById = (deliveryId: string) =>
      sql<ReadModel.DeliveryRow>`SELECT * FROM deliveries WHERE delivery_id = ${deliveryId}`.pipe(
        Effect.map((rows) => rows[0]),
      );

    /** Closes the open turn as interrupted, for a process that went away mid-turn. */
    const cutOpenTurn = (threadId: string, detail: string) =>
      readModel.openTurn(threadId).pipe(
        Effect.map((turn): Array<NewEvent> =>
          turn === undefined
            ? []
            : [
                {
                  type: TURN_ENDED_EVENT,
                  payload: { turnId: turn.turn_id, outcome: "interrupted", detail },
                },
              ],
        ),
      );

    return {
      name: "headless",
      commands: {
        [MESSAGE_SEND]: command(SendPayload, ({ commandId, threadId, payload }) =>
          Effect.gen(function* () {
            if (threadId === undefined) return yield* reject("A Message needs a Thread.");
            const thread = yield* threadById(threadId);
            if (thread === undefined) return yield* reject(`No Thread has id ${threadId}.`);
            if (thread.archived_at !== null) {
              return yield* reject(
                `Thread ${describe(thread)} is archived, so a Message to it would never be delivered.`,
              );
            }
            const deliveryMode = payload.deliveryMode ?? "queue";
            if (deliveryMode !== "queue") {
              return yield* reject(
                `Delivery mode ${deliveryMode} is not available yet; only queue is. Send without --mode.`,
              );
            }
            if (options.drivers[thread.harness] === undefined) {
              return yield* reject(
                `regent cannot run ${thread.harness} Threads Headless yet, so ${describe(thread)} cannot receive Messages.`,
              );
            }
            const messageId = NodeCrypto.randomUUID();
            const busy =
              (yield* readModel.openTurn(threadId)) !== undefined ||
              (yield* readModel.unfinishedDeliveries(threadId)).length > 0;
            const outcome: SendOutcome = busy ? "queued" : "woke";
            const delivery = busy
              ? { events: [], effects: [] }
              : scheduleDelivery(commandId, [...(yield* pendingIds(threadId)), messageId]);
            return {
              events: [
                {
                  type: MESSAGE_QUEUED,
                  payload: {
                    messageId,
                    sender: "ben",
                    body: payload.body,
                    deliveryMode,
                    outcome,
                  },
                },
                ...delivery.events,
              ],
              effects: delivery.effects,
              result: { messageId, outcome } satisfies SendResult,
            };
          }),
        ),
        [DELIVERY_CONFIRM]: command(DeliverySentPayload, ({ commandId, threadId, payload }) =>
          Effect.gen(function* () {
            const delivery = yield* deliveryById(payload.deliveryId);
            const messageIds = (yield* messagesOf(payload.deliveryId))
              .filter((message) => message.status === "delivering")
              .map((message) => message.message_id);
            const events: Array<NewEvent> = [];
            if (delivery?.status === "scheduled") {
              const handled = payload.disposition === "handled";
              events.push({
                type: DELIVERY_SENT_EVENT,
                payload: {
                  deliveryId: payload.deliveryId,
                  // Accepted is not yet delivered: the Messages count as delivered when their turn
                  // starts, or when pi is idle again having read them. A prompt pi consumed
                  // starts no turn, so it is delivered and done now.
                  messageIds: handled ? messageIds : [],
                  done: handled,
                },
              });
            }
            if (payload.disposition !== "handled" || threadId === undefined) return { events };
            if ((yield* readModel.openTurn(threadId)) !== undefined) return { events };
            const next = yield* deliverWaiting(commandId, threadId);
            return { events: [...events, ...next.events], effects: next.effects };
          }),
        ),
        [DELIVERY_FAIL]: command(DeliveryFailedPayload, ({ commandId, threadId, payload }) =>
          Effect.gen(function* () {
            const delivery = yield* deliveryById(payload.deliveryId);
            if (delivery === undefined || delivery.status !== "scheduled") return {};
            const messageIds = (yield* messagesOf(payload.deliveryId))
              .filter((message) => message.status === "delivering")
              .map((message) => message.message_id);
            const failed: NewEvent = {
              type: DELIVERY_FAILED_EVENT,
              payload: { deliveryId: payload.deliveryId, messageIds, error: payload.error },
            };
            // Messages that queued behind the failed delivery get their own attempt.
            if (threadId === undefined || (yield* readModel.openTurn(threadId)) !== undefined) {
              return { events: [failed] };
            }
            const next = yield* deliverWaiting(commandId, threadId);
            return { events: [failed, ...next.events], effects: next.effects };
          }),
        ),
        [Supervisor.HEADLESS_STARTED]: command(StartedPayload, ({ threadId, payload }) =>
          Effect.gen(function* () {
            if (threadId === undefined) return yield* reject("A process report needs a Thread.");
            const thread = yield* threadById(threadId);
            if (thread === undefined) return yield* reject(`No Thread has id ${threadId}.`);
            if (thread.archived_at !== null) {
              return yield* reject(`Thread ${describe(thread)} is archived.`);
            }
            const held = yield* readModel.lease(threadId);
            if (held !== undefined && held.generation !== payload.generation) {
              return yield* reject(
                `Thread ${describe(thread)}'s Lease is held by a ${held.holder_kind} process (pid ${held.pid}).`,
              );
            }
            const events: Array<NewEvent> = [
              {
                type: LEASE_ACQUIRED,
                payload: {
                  holderKind: "headless",
                  generation: payload.generation,
                  pid: payload.pid,
                  processStart: payload.processStart,
                },
              },
            ];
            if (thread.session_ref !== payload.sessionRef) {
              events.push({
                type: SESSION_CHANGED,
                payload: { sessionRef: payload.sessionRef, previous: thread.session_ref },
              });
            }
            return { events };
          }),
        ),
        [Supervisor.HEADLESS_SESSION_CHANGED]: command(
          SessionChangedPayload,
          ({ threadId, payload }) =>
            Effect.gen(function* () {
              const thread = threadId === undefined ? undefined : yield* threadById(threadId);
              if (thread === undefined || thread.session_ref === payload.sessionRef) return {};
              return {
                events: [
                  {
                    type: SESSION_CHANGED,
                    payload: { sessionRef: payload.sessionRef, previous: thread.session_ref },
                  },
                ],
              };
            }),
        ),
        // Accepted for archived Threads too: an exit must always release the Lease.
        [Supervisor.HEADLESS_EXITED]: command(ExitedPayload, ({ commandId, threadId, payload }) =>
          Effect.gen(function* () {
            if (threadId === undefined) return {};
            const held = yield* readModel.lease(threadId);
            if (held === undefined || held.generation !== payload.generation) return {};
            const events: Array<NewEvent> = [
              {
                type: LEASE_RELEASED,
                payload: { generation: payload.generation, detail: payload.detail },
              },
              ...(yield* cutOpenTurn(threadId, payload.detail)),
            ];
            const unfinished = yield* readModel.unfinishedDeliveries(threadId);
            // A prompt pi accepted but never started a turn for was never read: its Messages go
            // back to the Inbox. They are not redelivered at once, so a pi that dies on every
            // prompt cannot loop; the next send or turn end takes them. Automatic resumption,
            // with a crash-loop cap, is crash recovery's (#13).
            for (const delivery of unfinished) {
              if (delivery.status !== "sent") continue;
              const requeue = (yield* messagesOf(delivery.delivery_id))
                .filter((message) => message.status === "delivering")
                .map((message) => message.message_id);
              events.push({
                type: DELIVERY_CANCELLED,
                payload: { deliveryId: delivery.delivery_id, requeue },
              });
            }
            // A scheduled delivery starts a new process itself.
            if (unfinished.some((delivery) => delivery.status === "scheduled")) return { events };
            const next = yield* deliverWaiting(commandId, threadId);
            return { events: [...events, ...next.events], effects: next.effects };
          }),
        ),
        [Supervisor.TURN_STARTED]: command(TurnStartedPayload, ({ threadId, payload }) =>
          Effect.gen(function* () {
            if (threadId === undefined) return {};
            if ((yield* readModel.openTurn(threadId)) !== undefined) return {};
            const delivery =
              payload.deliveryId === undefined
                ? undefined
                : yield* deliveryById(payload.deliveryId);
            const fromDelivery =
              delivery !== undefined &&
              (delivery.status === "scheduled" || delivery.status === "sent");
            return {
              events: [
                {
                  type: TURN_STARTED_EVENT,
                  payload: {
                    turnId: payload.turnId,
                    origin: fromDelivery ? "regent" : "harness",
                    deliveryId: fromDelivery ? payload.deliveryId : null,
                  },
                },
              ],
            };
          }),
        ),
        [Supervisor.TURN_ENDED]: command(TurnEndedPayload, ({ commandId, threadId, payload }) =>
          Effect.gen(function* () {
            if (threadId === undefined) return {};
            const open = yield* readModel.openTurn(threadId);
            if (open === undefined || open.turn_id !== payload.turnId) return {};
            const ended: NewEvent = {
              type: TURN_ENDED_EVENT,
              payload: {
                turnId: payload.turnId,
                outcome: payload.outcome,
                finalText: payload.finalText ?? null,
              },
            };
            const events: Array<NewEvent> = [ended];
            const unfinished = yield* readModel.unfinishedDeliveries(threadId);
            // pi is idle with nothing pending, so a prompt it accepted has been read, even if it
            // folded into this turn instead of starting its own.
            for (const delivery of unfinished) {
              if (delivery.status !== "sent") continue;
              const messageIds = (yield* messagesOf(delivery.delivery_id))
                .filter((message) => message.status === "delivering")
                .map((message) => message.message_id);
              events.push({
                type: DELIVERY_SENT_EVENT,
                payload: { deliveryId: delivery.delivery_id, messageIds, done: true },
              });
            }
            if (unfinished.some((delivery) => delivery.status === "scheduled")) return { events };
            const next = yield* deliverWaiting(commandId, threadId);
            return { events: [...events, ...next.events], effects: next.effects };
          }),
        ),
        // After a Daemon that ended without stopping its processes. Releases the Lease, cuts the
        // open turn, and puts undelivered Messages back in the Inbox without delivering them:
        // what to resume is crash recovery's call (#13).
        [HEADLESS_RECOVER]: command(Schema.Struct({}), ({ threadId }) =>
          Effect.gen(function* () {
            if (threadId === undefined) return {};
            const events: Array<NewEvent> = [];
            const held = yield* readModel.lease(threadId);
            if (held !== undefined && held.holder_kind === "headless") {
              events.push({
                type: LEASE_RELEASED,
                payload: { generation: held.generation, detail: "the previous Daemon ended" },
              });
            }
            events.push(...(yield* cutOpenTurn(threadId, "the previous Daemon ended")));
            for (const delivery of yield* readModel.unfinishedDeliveries(threadId)) {
              const requeue =
                delivery.status === "scheduled"
                  ? (yield* messagesOf(delivery.delivery_id))
                      .filter((message) => message.status === "delivering")
                      .map((message) => message.message_id)
                  : [];
              events.push({
                type: DELIVERY_CANCELLED,
                payload: { deliveryId: delivery.delivery_id, requeue },
              });
            }
            return { events };
          }),
        ),
      },
      amends: {
        // Archiving stops the process and fails the Inbox, in the archive's own transaction.
        [THREAD_ARCHIVE]: (
          { commandId, threadId },
          _context,
          decision,
        ): Effect.Effect<Decision, never> =>
          Effect.gen(function* () {
            if (threadId === undefined) return decision;
            const waiting = yield* readModel.inbox(threadId).pipe(Effect.orDie);
            const failed: Array<FailedMessage> = waiting.map((message) => ({
              messageId: message.message_id,
              sender: message.sender,
              body: message.body,
            }));
            const deliveries = yield* readModel.unfinishedDeliveries(threadId).pipe(Effect.orDie);
            return {
              ...decision,
              events: [
                ...(decision.events ?? []),
                ...deliveries.map((delivery) => ({
                  type: DELIVERY_CANCELLED,
                  payload: { deliveryId: delivery.delivery_id, requeue: [] },
                })),
                ...(failed.length === 0
                  ? []
                  : [
                      {
                        type: MESSAGE_FAILED,
                        payload: {
                          messageIds: failed.map((message) => message.messageId),
                          reason: "The Thread was archived before the Message was delivered.",
                        },
                      },
                    ]),
              ],
              effects: [
                ...(decision.effects ?? []),
                { id: `effect:stop:${commandId}`, type: HEADLESS_STOP_EFFECT, payload: {} },
              ],
              result: { ...(decision.result as object), failedMessages: failed },
            };
          }),
      },
      projectors: {
        [MESSAGE_QUEUED]: (event) => {
          const p = event.payload as {
            messageId: string;
            sender: string;
            body: string;
            deliveryMode: string;
            outcome: string;
          };
          return sql`
            INSERT INTO messages (
              message_id, thread_id, sender, body, requested_mode, outcome, status, created_at
            ) VALUES (
              ${p.messageId}, ${event.threadId!}, ${p.sender}, ${p.body}, ${p.deliveryMode}, ${p.outcome},
              'pending', ${event.occurredAt}
            )
          `.pipe(Effect.asVoid);
        },
        [DELIVERY_SCHEDULED]: (event) =>
          Effect.gen(function* () {
            const p = event.payload as { deliveryId: string; messageIds: Array<string> };
            yield* sql`
              INSERT INTO deliveries (delivery_id, thread_id, status, created_at, updated_at)
              VALUES (${p.deliveryId}, ${event.threadId!}, 'scheduled', ${event.occurredAt}, ${event.occurredAt})
            `;
            yield* sql`
              UPDATE messages SET status = 'delivering', delivery_id = ${p.deliveryId}
              WHERE ${sql.in("message_id", p.messageIds)}
            `;
          }),
        [DELIVERY_SENT_EVENT]: (event) =>
          Effect.gen(function* () {
            const p = event.payload as {
              deliveryId: string;
              messageIds: Array<string>;
              done: boolean;
            };
            yield* sql`
              UPDATE deliveries SET status = ${p.done ? "done" : "sent"}, updated_at = ${event.occurredAt}
              WHERE delivery_id = ${p.deliveryId} AND status IN ('scheduled', 'sent')
            `;
            if (p.messageIds.length > 0) {
              yield* sql`
                UPDATE messages SET status = 'delivered', delivered_at = ${event.occurredAt}
                WHERE ${sql.in("message_id", p.messageIds)}
              `;
            }
          }),
        [DELIVERY_FAILED_EVENT]: (event) =>
          Effect.gen(function* () {
            const p = event.payload as {
              deliveryId: string;
              messageIds: Array<string>;
              error: string;
            };
            yield* sql`
              UPDATE deliveries SET status = 'failed', updated_at = ${event.occurredAt}
              WHERE delivery_id = ${p.deliveryId}
            `;
            if (p.messageIds.length > 0) {
              yield* sql`
                UPDATE messages SET status = 'failed', failure = ${p.error}
                WHERE ${sql.in("message_id", p.messageIds)}
              `;
            }
          }),
        [DELIVERY_CANCELLED]: (event) =>
          Effect.gen(function* () {
            const p = event.payload as { deliveryId: string; requeue: Array<string> };
            yield* sql`
              UPDATE deliveries SET status = 'cancelled', updated_at = ${event.occurredAt}
              WHERE delivery_id = ${p.deliveryId}
            `;
            if (p.requeue.length > 0) {
              yield* sql`
                UPDATE messages SET status = 'pending', delivery_id = NULL
                WHERE ${sql.in("message_id", p.requeue)}
              `;
            }
          }),
        [MESSAGE_FAILED]: (event) =>
          Effect.gen(function* () {
            const p = event.payload as { messageIds: Array<string>; reason: string };
            yield* sql`
              UPDATE messages SET status = 'failed', failure = ${p.reason}
              WHERE ${sql.in("message_id", p.messageIds)}
            `;
          }),
        [LEASE_ACQUIRED]: (event) => {
          const p = event.payload as {
            holderKind: string;
            generation: string;
            pid: number;
            processStart: string;
          };
          return sql`
            INSERT INTO leases (thread_id, holder_kind, generation, pid, process_start, acquired_at)
            VALUES (${event.threadId!}, ${p.holderKind}, ${p.generation}, ${p.pid}, ${p.processStart}, ${event.occurredAt})
            ON CONFLICT (thread_id) DO UPDATE SET
              holder_kind = excluded.holder_kind, generation = excluded.generation, pid = excluded.pid,
              process_start = excluded.process_start, acquired_at = excluded.acquired_at
          `.pipe(Effect.asVoid);
        },
        [LEASE_RELEASED]: (event) => {
          const p = event.payload as { generation: string };
          return sql`
            DELETE FROM leases WHERE thread_id = ${event.threadId!} AND generation = ${p.generation}
          `.pipe(Effect.asVoid);
        },
        [SESSION_CHANGED]: (event) =>
          Effect.gen(function* () {
            const p = event.payload as { sessionRef: string; previous: string | null };
            if (p.previous !== null) {
              yield* sql`
                INSERT INTO superseded_sessions (thread_id, session_ref, superseded_at)
                VALUES (${event.threadId!}, ${p.previous}, ${event.occurredAt})
              `;
            }
            yield* sql`UPDATE threads SET session_ref = ${p.sessionRef} WHERE thread_id = ${event.threadId!}`;
          }),
        [TURN_STARTED_EVENT]: (event) =>
          Effect.gen(function* () {
            const p = event.payload as {
              turnId: string;
              origin: string;
              deliveryId: string | null;
            };
            yield* sql`
              INSERT INTO turns (turn_id, thread_id, origin, delivery_id, status, started_at)
              VALUES (${p.turnId}, ${event.threadId!}, ${p.origin}, ${p.deliveryId}, 'open', ${event.occurredAt})
            `;
            if (p.deliveryId === null) return;
            yield* sql`
              UPDATE deliveries SET status = 'done', updated_at = ${event.occurredAt}
              WHERE delivery_id = ${p.deliveryId}
            `;
            yield* sql`
              UPDATE messages SET status = 'delivered', delivered_at = ${event.occurredAt}
              WHERE delivery_id = ${p.deliveryId} AND status = 'delivering'
            `;
          }),
        [TURN_ENDED_EVENT]: (event) => {
          const p = event.payload as { turnId: string; outcome: string; finalText?: string | null };
          return sql`
            UPDATE turns SET status = ${p.outcome}, ended_at = ${event.occurredAt},
              final_text = ${p.finalText ?? null}
            WHERE turn_id = ${p.turnId}
          `.pipe(Effect.asVoid);
        },
      },
      effects: {
        [HEADLESS_DELIVER_EFFECT]: effect(DeliverEffectPayload, {
          processBound: true,
          execute: ({ threadId, payload, attempt }) =>
            Effect.gen(function* () {
              if (threadId === undefined) return;
              const delivery = yield* deliveryById(payload.deliveryId);
              // Already handled by an earlier run, or cancelled: never prompt twice.
              if (delivery === undefined || delivery.status !== "scheduled") return;
              const messages = (yield* messagesOf(payload.deliveryId)).filter(
                (message) => message.status === "delivering",
              );
              if (messages.length === 0) return;
              const sent = yield* Effect.result(
                supervisor.deliver(threadId, payload.deliveryId, formatPrompt(messages)),
              );
              if (sent._tag === "Success") {
                return {
                  type: DELIVERY_CONFIRM,
                  threadId,
                  payload: {
                    deliveryId: payload.deliveryId,
                    disposition: sent.success.disposition,
                  },
                };
              }
              // Retried with backoff; the last attempt fails the Messages rather than the effect,
              // so they leave the Inbox with a reason.
              if (attempt < MAX_EFFECT_ATTEMPTS) return yield* Effect.fail(sent.failure);
              return {
                type: DELIVERY_FAIL,
                threadId,
                payload: { deliveryId: payload.deliveryId, error: sent.failure.message },
              };
            }),
        }),
        [HEADLESS_STOP_EFFECT]: effect(Schema.Struct({}), {
          processBound: true,
          execute: ({ threadId }) =>
            threadId === undefined ? Effect.void : supervisor.stop(threadId),
        }),
      },
      streams: {
        [THREAD_PEEK]: stream(Schema.Struct({ threadId: Schema.String }), ({ threadId }) =>
          Effect.gen(function* () {
            const thread = yield* threadById(threadId);
            if (thread === undefined) return yield* reject(`No Thread has id ${threadId}.`);
            // Subscribe before reading the snapshot, so nothing falls between them.
            const committed = yield* engine.subscribe;
            const activity = yield* supervisor.activity(threadId);
            const snapshot = {
              type: "snapshot",
              thread: describe(thread),
              turnState: yield* readModel.turnState(threadId),
              pid: supervisor.pid(threadId) ?? null,
              inbox: (yield* readModel.inbox(threadId)).map((message) => ({
                messageId: message.message_id,
                sender: message.sender,
                body: message.body,
              })),
            };
            const recorded = committed.pipe(
              Stream.filter((event) => event.threadId === threadId),
              Stream.map(peekEvent),
              Stream.filter((shown): shown is Record<string, unknown> => shown !== undefined),
            );
            const live = activity.pipe(
              Stream.map((item) => ({ type: "activity", ...item }) as Record<string, unknown>),
            );
            return Stream.concat(Stream.make(snapshot), Stream.merge(recorded, live));
          }),
        ),
      },
      recover: Effect.gen(function* () {
        const leases =
          yield* sql<ReadModel.LeaseRow>`SELECT * FROM leases WHERE holder_kind = 'headless'`;
        const open = yield* sql<{ readonly thread_id: string }>`
          SELECT DISTINCT thread_id FROM turns WHERE status = 'open'
          UNION SELECT DISTINCT thread_id FROM deliveries WHERE status IN ('scheduled', 'sent')
        `;
        // A Headless process from a Daemon that crashed: its watchdog stops it, but make sure.
        // The Lease is released only once the process is seen gone, so two writers never share
        // the session; one that will not die keeps its Lease and its Thread is left alone.
        const stillHeld = new Set<string>();
        for (const lease of leases) {
          if (!isSameProcess(lease.pid, lease.process_start)) continue;
          yield* Effect.logWarning("Stopping a Headless process left by the previous Daemon", {
            threadId: lease.thread_id,
            pid: lease.pid,
          });
          try {
            process.kill(-lease.pid, "SIGKILL");
          } catch {
            // Already gone.
          }
          const deadline = Date.now() + ORPHAN_EXIT_WAIT_MS;
          while (isSameProcess(lease.pid, lease.process_start) && Date.now() < deadline) {
            yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)));
          }
          if (isSameProcess(lease.pid, lease.process_start)) {
            yield* Effect.logError("A Headless process left by the previous Daemon will not exit", {
              threadId: lease.thread_id,
              pid: lease.pid,
            });
            stillHeld.add(lease.thread_id);
          }
        }
        const threads = new Set(
          [...leases.map((l) => l.thread_id), ...open.map((r) => r.thread_id)].filter(
            (threadId) => !stillHeld.has(threadId),
          ),
        );
        const bootId = NodeCrypto.randomUUID();
        for (const threadId of threads) {
          yield* engine.dispatch({
            commandId: `recover:${bootId}:${threadId}`,
            type: HEADLESS_RECOVER,
            threadId,
            payload: {},
          });
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logError("Headless recovery failed", { cause: String(cause) }),
        ),
      ),
    };
  });
