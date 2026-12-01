/**
 * The Inbox and Turn ledger decisions that more than one module's deciders make: the Headless
 * module's own commands, and Attach and Detach (ticket #9), which commit Headless's part of a
 * handoff in their own transaction. This is t3code's shape for cross-concern work: the owning
 * decider calls per-concern helpers (`Orchestrator.ts:5904-6075`, commit 73c1866), as
 * `thread.archive` calls `archiveContribution`.
 *
 * Every helper reads read models and returns events and effects. None writes.
 */
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { NewEffect, NewEvent } from "../engine/Module.ts";
import type { Born } from "../threads/vocabulary.ts";
import type { HarnessName } from "../harness/HarnessDefinition.ts";
import { formatPrompt, type SenderLabel } from "./envelope.ts";
import * as ReadModel from "./readModel.ts";
import { type DeliveryKind, TURN_ENDED_EVENT } from "./readModel.ts";
import * as WakeBudget from "./wakeBudget.ts";

// Events. Each carries what its projector (in the Headless module) writes.
export const MESSAGE_QUEUED = "message.queued";
export const MESSAGE_FAILED = "message.failed";
export const MESSAGE_OUTCOME = "message.outcome";
export const DELIVERY_SCHEDULED = "delivery.scheduled";
export const DELIVERY_SENT_EVENT = "delivery.sent";
export const DELIVERY_FAILED_EVENT = "delivery.failed";
export const DELIVERY_CANCELLED = "delivery.cancelled";
export const LEASE_ACQUIRED = "lease.acquired";
export const LEASE_RELEASED = "lease.released";
export const SESSION_CHANGED = "session.changed";
export const TURN_CHECKED = "turn.checked";
export const SUBAGENT_STARTED = "subagent.started";
export const SUBAGENT_ENDED = "subagent.ended";
/** Ben stopped the Thread's turn: its Inbox waits until he next speaks to it (amendment 11). */
export const INBOX_HELD = "inbox.held";
export const INBOX_RELEASED = "inbox.released";

/** The Headless process has exited for an Attach: the yield reports it to the Attach module. */
export const ATTACH_HANDED_OFF = "attach.handed-off";

export const HEADLESS_DELIVER_EFFECT = "headless.deliver";
export const HEADLESS_STEER_EFFECT = "headless.steer";

/** The sender of a Continuation: regent itself, neither Ben nor a Thread. */
export const REGENT_SENDER = "regent";

/**
 * What a send did at once (amendment 3 of #1). `steer-requested` and `interrupt-requested` are
 * asks the Harness has not answered yet. `held`: the recipient's Wake budget is spent, so the
 * Message waits in its Inbox until Ben speaks to it (ticket #7). Changes after that are recorded
 * on the Message as a `MessageOutcome`.
 */
export type SendOutcome = "woke" | "queued" | "held" | "steer-requested" | "interrupt-requested";

/**
 * A Message's outcome as it stands. `steered`: the Harness read it into the running turn.
 * `interrupted`: the running turn was stopped for it, and it goes out next. A steer that is
 * declined, unread, or late becomes `queued` (amendment 3).
 */
export type MessageOutcome = SendOutcome | "steered" | "interrupted";

export interface ThreadRow {
  readonly thread_id: string;
  readonly project: string;
  readonly name: string;
  readonly harness: HarnessName;
  readonly session_ref: string | null;
  readonly born: Born;
  readonly archived_at: number | null;
  readonly session_ending: string | null;
  readonly session_ending_generation: string | null;
  readonly session_held: string | null;
  readonly session_released: string | null;
  readonly session_seed: string | null;
}

/** An Attach in progress or in place (ticket #9). The row goes when the Thread Detaches. */
export interface AttachmentRow {
  readonly thread_id: string;
  readonly attach_id: string;
  /**
   * `handoff`: the Headless process is being stopped. `opening`: the Layout is opening the TUI.
   * `running`: the attached-run wrapper started the TUI.
   */
  readonly status: "handoff" | "opening" | "running";
  /** The turn Attach cut off, which the Adapter continues once it connects. */
  readonly cut_turn_id: string | null;
  readonly continued: number;
  /** The Rex block the TUI runs in, once the wrapper reports it. */
  readonly block: string | null;
  /** The live Adapter's connection id, while one is registered. */
  readonly adapter: string | null;
  readonly created_at: number;
}

export interface Planned {
  readonly events: Array<NewEvent>;
  readonly effects: Array<NewEffect>;
}

const NOTHING = (): Planned => ({ events: [], effects: [] });

/**
 * The text of a Continuation, after t3code's `RestartContinuation.ts:39-40`, with where the turn
 * stopped (#1, "Attach / Detach").
 */
const continuationText = (context: {
  readonly why: string;
  readonly startedAt: string;
  readonly lastText: string | null;
}) =>
  [
    `[regent: ${context.why} Your turn that started at ${context.startedAt} was cut off.${
      context.lastText === null ? "" : ` The last thing you said in it was: "${context.lastText}"`
    }]`,
    "",
    "Continue where you left off. Your last turn was cut short, so a command or other action it started may have finished or may still be running. Before you repeat one that changes state, confirm it did not take effect and is not still running; if you cannot tell, say so instead of repeating it.",
  ].join("\n");

export const make = (sql: SqlClient.SqlClient, configDir: string) => {
  const readModel = ReadModel.make(sql);
  const budgetSize = () => WakeBudget.budgetSize(configDir);

  const threadById = (threadId: string) =>
    sql<ThreadRow>`
        SELECT thread_id, project, name, harness, session_ref, born, archived_at, session_ending,
          session_ending_generation, session_held, session_released, session_seed
        FROM threads WHERE thread_id = ${threadId}
      `.pipe(Effect.map((rows) => rows[0]));

  const attachment = (threadId: string) =>
    sql<AttachmentRow>`SELECT * FROM attachments WHERE thread_id = ${threadId}`.pipe(
      Effect.map((rows) => rows[0]),
    );

  const inboxHeld = (threadId: string) =>
    sql`SELECT 1 FROM inbox_holds WHERE thread_id = ${threadId}`.pipe(
      Effect.map((rows) => rows.length > 0),
    );

  /** The prompt for a delivery's Messages, with each sender's envelope. */
  const promptFor = Effect.fn("decisions.promptFor")(function* (
    threadId: string,
    messages: ReadonlyArray<ReadModel.MessageRow>,
  ) {
    const recipient = yield* threadById(threadId);
    const senderIds = [...new Set(messages.map((message) => message.sender))].filter(
      (sender) => sender !== "ben" && sender !== REGENT_SENDER,
    );
    const rows =
      senderIds.length === 0
        ? []
        : yield* sql<{ readonly thread_id: string } & SenderLabel>`
            SELECT thread_id, project, name FROM threads WHERE ${sql.in("thread_id", senderIds)}
          `;
    const senders = new Map(rows.map((row) => [row.thread_id, row] as const));
    return formatPrompt(messages, senders, recipient?.project ?? "");
  });

  /** A delivery of the given Messages, when there are any. */
  const scheduleDelivery = (
    commandId: string,
    waiting: ReadonlyArray<string>,
    kind: DeliveryKind = "prompt",
  ): Planned => {
    if (waiting.length === 0) return NOTHING();
    const deliveryId = `delivery:${commandId}`;
    return {
      events: [{ type: DELIVERY_SCHEDULED, payload: { deliveryId, messageIds: waiting, kind } }],
      effects: [
        {
          id: `effect:${deliveryId}`,
          type: kind === "steer" ? HEADLESS_STEER_EFFECT : HEADLESS_DELIVER_EFFECT,
          payload: { deliveryId },
        },
      ],
    };
  };

  /** Records a later outcome on Messages, when it changes any of them. */
  const outcomeChange = (
    messages: ReadonlyArray<ReadModel.MessageRow>,
    outcome: MessageOutcome,
    only?: (message: ReadModel.MessageRow) => boolean,
  ): Array<NewEvent> => {
    const changed = messages
      .filter((message) => message.outcome !== outcome && (only?.(message) ?? true))
      .map((message) => message.message_id);
    return changed.length === 0
      ? []
      : [{ type: MESSAGE_OUTCOME, payload: { messageIds: changed, outcome } }];
  };

  /** A steer that went back to the queue, through no fault of the Messages in it. */
  const steerRequeued = (messages: ReadonlyArray<ReadModel.MessageRow>) =>
    outcomeChange(messages, "queued", (message) => message.outcome === "steer-requested");

  /**
   * Whether waiting Messages may go out now: not while Ben's stop holds the Inbox, and, for an
   * Attached Thread, only through a live Adapter. A handoff in progress holds them for the TUI.
   * `assume` is the Attach state the deciding command itself is about to commit.
   */
  const mayDeliver = Effect.fn("decisions.mayDeliver")(function* (
    threadId: string,
    assume?: "headless" | "live",
    benSpoke = false,
  ) {
    if (!benSpoke && (yield* inboxHeld(threadId))) return false;
    if (assume !== undefined) return true;
    const attached = yield* attachment(threadId);
    return attached === undefined || (attached.status === "running" && attached.adapter !== null);
  });

  /**
   * After a turn or delivery finishes: deliver what waited, if nothing else is under way.
   * `requeued` are Messages this same command puts back in the Inbox, `released` held ones it
   * releases, and `extra` a Message it adds. The prompt is one Wake, which the budget pays for
   * when it carries unsolicited Messages; with no Wake left it holds them. `assume` is the Attach
   * state this same command commits.
   */
  const deliverWaiting = Effect.fn("decisions.deliverWaiting")(function* (
    commandId: string,
    threadId: string,
    requeued: ReadonlySet<string> = new Set(),
    options: {
      /** Ben spoke in this same command, so the budget is full. */
      readonly fullBudget?: boolean;
      readonly released?: ReadonlySet<string>;
      readonly extra?: WakeBudget.Candidate;
      /** Ben released the Thread's held session in this same command. */
      readonly sessionReleased?: boolean;
      readonly assume?: "headless" | "live";
    } = {},
  ) {
    const none = { events: [], effects: [], held: [] as ReadonlyArray<string> };
    const thread = yield* threadById(threadId);
    if (thread === undefined || thread.archived_at !== null) return none;
    // A Thread whose lost session may be live waits for Ben (#14); its Messages stay pending.
    if (thread.session_held !== null && options.sessionReleased !== true) {
      const waiting = (yield* readModel.inbox(threadId))
        .filter((row) => row.status === "pending" || requeued.has(row.message_id))
        .map((row) => row.message_id);
      if (options.extra !== undefined) waiting.push(options.extra.message_id);
      return { events: [], effects: [], held: waiting };
    }
    // Ben speaking in this same command releases a hold his stop put on the Inbox.
    if (!(yield* mayDeliver(threadId, options.assume, options.fullBudget === true))) return none;
    const released = options.released ?? new Set<string>();
    // A Message Ben released goes free, as the reset's projector records.
    const waiting: Array<WakeBudget.Candidate> = (yield* readModel.inbox(threadId))
      .filter(
        (row) =>
          row.status === "pending" || requeued.has(row.message_id) || released.has(row.message_id),
      )
      .map((row) => (released.has(row.message_id) ? { ...row, budget_spent: 1 } : row));
    if (options.extra !== undefined) waiting.push(options.extra);
    if (waiting.length === 0) return none;
    const size = budgetSize();
    const remaining =
      options.fullBudget === true ? size : yield* WakeBudget.remaining(sql, threadId, size);
    const allotted = WakeBudget.allot(waiting, remaining);
    const held = yield* WakeBudget.hold(sql, commandId, threadId, allotted.hold, size);
    const delivery = scheduleDelivery(commandId, allotted.deliver);
    return {
      events: [
        ...WakeBudget.spend({ messageIds: allotted.spend }),
        ...held.events,
        ...delivery.events,
      ],
      effects: [...held.effects, ...delivery.effects],
      held: allotted.hold,
    };
  });

  const messagesOf = (deliveryId: string) =>
    sql<ReadModel.MessageRow>`
        SELECT * FROM messages WHERE delivery_id = ${deliveryId} ORDER BY rowid
      `;

  const isUnfinished = (delivery: ReadModel.DeliveryRow | undefined) =>
    delivery?.status === "scheduled" || delivery?.status === "sent";

  /** A delivery's Messages still on their way: not yet delivered, failed, or put back. */
  const deliveringOf = (deliveryId: string) =>
    messagesOf(deliveryId).pipe(
      Effect.map((messages) => messages.filter((message) => message.status === "delivering")),
    );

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

  /** Waiting Messages go out once no turn is open and no delivery is under way. */
  const deliverWhenIdle = Effect.fn("decisions.deliverWhenIdle")(function* (
    commandId: string,
    threadId: string,
    closingDeliveries: number,
    requeued: ReadonlySet<string> = new Set(),
    /** Ben spoke in this same command: the budget is full, and what it held is released. */
    budget: {
      readonly fullBudget?: boolean;
      readonly released?: ReadonlySet<string>;
    } = {},
  ) {
    const unfinished = (yield* readModel.unfinishedDeliveries(threadId)).length;
    if (unfinished > closingDeliveries) return NOTHING();
    return yield* deliverWaiting(commandId, threadId, requeued, budget);
  });

  /**
   * Puts the Messages of deliveries the Harness accepted but never read back in the Inbox, for
   * a process that went away. Scheduled deliveries are left to their effect.
   */
  const requeueAccepted = Effect.fn("decisions.requeueAccepted")(function* (threadId: string) {
    const accepted = (yield* readModel.unfinishedDeliveries(threadId)).filter(
      (delivery) => delivery.status === "sent",
    );
    return yield* requeue(accepted.map((delivery) => delivery.delivery_id));
  });

  /**
   * Cancels unfinished deliveries and puts their Messages back in the Inbox, in their arrival
   * slots. Deliveries already finished are skipped.
   */
  const requeue = Effect.fn("decisions.requeue")(function* (deliveryIds: ReadonlyArray<string>) {
    const events: Array<NewEvent> = [];
    const requeued = new Set<string>();
    for (const deliveryId of deliveryIds) {
      if (!isUnfinished(yield* deliveryById(deliveryId))) continue;
      const messages = yield* deliveringOf(deliveryId);
      for (const message of messages) requeued.add(message.message_id);
      events.push(
        {
          type: DELIVERY_CANCELLED,
          payload: { deliveryId, requeue: messages.map((message) => message.message_id) },
        },
        ...steerRequeued(messages),
      );
    }
    return { events, requeued };
  });

  /**
   * A Continuation for the cut-off turn: a Message from regent, and a delivery of it alone, so it
   * runs before anything else waiting. Undefined when the turn should not be continued: it is
   * not the Thread's latest, or it was not cut off (t3code `RestartContinuation.ts:45-139`).
   */
  const continuation = Effect.fn("decisions.continuation")(function* (
    commandId: string,
    threadId: string,
    turnId: string,
    why: string,
  ) {
    const latest = (yield* readModel.recentTurns(threadId, 1))[0];
    if (latest === undefined || latest.turn_id !== turnId) return undefined;
    if (latest.status !== "interrupted" && latest.status !== "open") return undefined;
    const messageId = `continuation:${commandId}`;
    const body = continuationText({
      why,
      startedAt: DateTime.formatIso(DateTime.makeUnsafe(latest.started_at)),
      lastText: latest.final_text,
    });
    // Its turn's start spends a Wake (#7); when none is left it waits, held, for Ben.
    const size = budgetSize();
    const spent = (yield* WakeBudget.left(sql, threadId, size)) === 0;
    const delivery = spent
      ? yield* WakeBudget.hold(sql, commandId, threadId, [messageId], size)
      : scheduleDelivery(commandId, [messageId]);
    return {
      events: [
        {
          type: MESSAGE_QUEUED,
          payload: {
            messageId,
            sender: REGENT_SENDER,
            senderName: REGENT_SENDER,
            body,
            deliveryMode: "queue",
            outcome: spent ? "held" : "woke",
          },
        },
        ...delivery.events,
      ],
      effects: [...delivery.effects],
    } satisfies Planned;
  });

  return {
    readModel,
    threadById,
    attachment,
    inboxHeld,
    promptFor,
    scheduleDelivery,
    outcomeChange,
    steerRequeued,
    mayDeliver,
    deliverWaiting,
    messagesOf,
    isUnfinished,
    deliveringOf,
    deliveryById,
    cutOpenTurn,
    deliverWhenIdle,
    requeueAccepted,
    requeue,
    continuation,
  };
};

export type Decisions = ReturnType<typeof make>;
