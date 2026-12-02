/**
 * The Inbox (#97): routing and delivery of Messages to a Thread. Callers state intent (send this
 * Message in this Delivery mode, compose one, deliver what waited, put a delivery back, Ben
 * spoke, hold) and the Inbox decides each Message outcome and the deliveries: steer-or-queue,
 * which waiting Messages are delivered together, the Wake budget gate, the on-hold gates, and
 * the idle check. A prompt's text, with the 16 KB inline budget its endings share, is
 * `promptFor`'s (`./envelope.ts`).
 *
 * It reads read models and returns events and effects; it never writes. The deciders of the
 * Headless, Requests, and Attach modules and the Turn ledger call it and commit what it returns
 * in their own transaction, as t3code's owning decider calls per-concern helpers
 * (`Orchestrator.ts:5904-6075`, commit 73c1866).
 *
 * Prior art, t3code at commit 73c1866: `sendToThread` resolves a send mode against the running
 * turn in one place (`ThreadManagementService.ts:905-953`), and `planDelegatedCompletionDelivery`
 * is the one planner every caller asks to deliver a child's completion (`Orchestrator.ts`).
 * regent follows both: a send and a Request's ending route through the same `route`.
 * Deviation: a decider cannot read events staged earlier in its own command, so a caller that
 * also finishes or requeues deliveries says so (`Staged`). Each staged value is the one the
 * staging call returned, never one the caller works out (#98, #119).
 *
 * A quiet Message (#227) never starts a turn: no delivery carries only quiet Messages. It goes
 * with the next prompt regent delivers, or `joinPrompt` adds it to the prompt of a Claude turn
 * or an Attached pi turn that started otherwise (#231). It is never steered, since a late steer
 * runs as a prompt of its own. It spends no Wake budget. t3code has no counterpart: every queued
 * message there runs a turn.
 */
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { cancelApprovals, pendingApprovals } from "../approvals/approvals.ts";
import type { NewEffect, NewEvent } from "../engine/Module.ts";
import type { HarnessRegistry } from "../harness/HarnessRegistry.ts";
import { questionConcerns, type RequestPart, type RequestRow } from "../requests/requests.ts";
import {
  DELIVERY_CANCELLED,
  DELIVERY_SCHEDULED,
  DELIVERY_SENT_EVENT,
  HEADLESS_DELIVER_EFFECT,
  HEADLESS_INTERRUPT_EFFECT,
  HEADLESS_STEER_EFFECT,
  INBOX_HELD,
  INBOX_RELEASED,
  type InboxHoldReason,
  MESSAGE_OUTCOME,
  MESSAGE_QUEUED,
  type MessageOutcome,
  REGENT_SENDER,
  type SendOutcome,
  SESSION_RELEASED,
  type ThreadRow,
} from "./decisions.ts";
import * as Decisions from "./decisions.ts";
import { formatPrompt, type SenderLabel } from "./envelope.ts";
import { type DeliveryMode, isQuiet, QUIET_MODE } from "./operations.ts";
import * as ReadModel from "./readModel.ts";
import type { DeliveryKind } from "./readModel.ts";
import * as WakeBudget from "./wakeBudget.ts";

interface Planned {
  readonly events: Array<NewEvent>;
  readonly effects: Array<NewEffect>;
}

const NOTHING = (): Planned => ({ events: [], effects: [] });

/**
 * Queues a quiet Message: it waits in the Inbox, whatever the Thread is doing, until a turn takes
 * it. It is free, so the Wake budget never holds it. The Thread must be live and this command's.
 */
export const quiet = (message: {
  readonly messageId: string;
  readonly sender: string;
  readonly senderName: string;
  readonly body: string;
}): NewEvent => ({
  type: MESSAGE_QUEUED,
  payload: { ...message, deliveryMode: QUIET_MODE, outcome: "queued", free: true },
});

/**
 * A Message waiting in the Inbox that a delivery may take: not held by the Wake budget, and not
 * an ending an incomplete `all` Batch holds (#147).
 */
export const deliverable = (row: ReadModel.InboxRow): boolean =>
  row.status === "pending" && row.awaits_batch === 0;

/**
 * `senders`, and the responders of every complete `all` Batch one of their waiting endings
 * belongs to: a steer that takes one ending of such a Batch takes all of it (#147).
 */
const withBatchSenders = (
  waiting: ReadonlyArray<ReadModel.InboxRow>,
  senders: ReadonlySet<string>,
): ReadonlySet<string> => {
  const batches = new Set(
    waiting.flatMap((row) => (senders.has(row.sender) ? (row.all_batch_id ?? []) : [])),
  );
  if (batches.size === 0) return senders;
  const widened = new Set(senders);
  for (const row of waiting) {
    if (row.all_batch_id !== null && batches.has(row.all_batch_id)) widened.add(row.sender);
  }
  return widened;
};

/** Messages a `requeue` put back in the Inbox, and the deliveries it cancelled. */
export interface Requeued extends Planned {
  readonly messageIds: ReadonlySet<string>;
  readonly deliveryIds: ReadonlySet<string>;
}

/**
 * Ben reset the Thread's Wake budget (`resetBudget`), or spoke to it (`benSpoke`): the budget is
 * full, and the Messages it held (`released`) go free. Only speaking releases his stop's hold
 * on the Inbox (#117).
 */
export interface Reset extends Planned {
  readonly released: ReadonlySet<string>;
  readonly holdReleased: boolean;
}

/**
 * What the deciding command itself also commits, which the Inbox cannot read: each value is the
 * one the call that staged it returned.
 */
export interface Staged {
  /**
   * Deliveries this command finishes, besides those `requeued` cancelled: delivery waits while
   * any other is under way. `"unchecked"` delivers whatever is under way.
   */
  readonly finishing: ReadonlyArray<string> | "unchecked";
  readonly requeued?: Requeued;
  readonly reset?: Reset;
  /** The Attach state this command commits: Headless again, or a live Adapter. */
  readonly attach?: "headless" | "live";
}

/**
 * SPIKE (#251): what a caller that stages its events wants of a delivery. Nothing here stands in
 * for table state: each states the caller's wish, which the tables cannot show.
 */
export interface DeliverIntent {
  /**
   * Deliver while other deliveries are under way: after a lost process and at Detach, where
   * scheduled deliveries remain and must not hold what waited.
   */
  readonly despiteUnderWay?: boolean;
  /**
   * Messages this command put back in the Inbox that stay there for now: the crash-loop guard,
   * so a Harness that dies on every prompt is not handed the same prompt again at once.
   */
  readonly holdBack?: ReadonlySet<string>;
}

/** How `continueWith` queues a Continuation. */
export interface ContinueOptions {
  /** Spends no Wake: a planned restart's (prior-art comment on #1, section 18). */
  readonly free?: boolean;
  readonly attach?: Staged["attach"];
}

/** What a send or a composed Message did at once, and the events and effects that do it. */
export interface Sent extends Planned {
  readonly outcome: SendOutcome;
  /** Why a `steer` or `interrupt` send was queued instead. */
  readonly fallback?: string;
}

/** A delivery still on its way, and its Messages that are. */
export interface Unfinished {
  readonly delivery: ReadModel.DeliveryRow;
  readonly messages: ReadonlyArray<ReadModel.MessageRow>;
}

const holdFallback = (hold: InboxHoldReason) =>
  hold === "crash-loop"
    ? "the Thread kept losing its process, so regent stopped it, and Messages wait until the human next speaks to it"
    : hold === "stopped"
      ? "the Thread was stopped, so Messages wait until the human next speaks to it"
      : "the human stopped the Thread's last turn, so Messages wait until the human next speaks to it";

export const make = (sql: SqlClient.SqlClient, configDir: string, harnesses: HarnessRegistry) => {
  const { readModel, threadById, attachment } = Decisions.make(sql);
  const budgetSize = () => WakeBudget.budgetSize(configDir);

  /** Why the Thread's Inbox is held until Ben next speaks to it, if it is. */
  const holdOf = (threadId: string) =>
    sql<{ readonly reason: InboxHoldReason }>`
      SELECT reason FROM inbox_holds WHERE thread_id = ${threadId}
    `.pipe(Effect.map((rows) => rows[0]?.reason));

  /**
   * An Attach that took the session from Headless and has no live Adapter yet: a handoff in
   * progress holds Messages for the TUI. A shared one (Codex) leaves the Thread Headless.
   */
  const awaitingTui = (threadId: string) =>
    attachment(threadId).pipe(
      Effect.map(
        (attached) =>
          attached !== undefined && (attached.status !== "running" || attached.adapter === null),
      ),
    );

  const messagesOf = (deliveryId: string) =>
    sql<ReadModel.MessageRow>`
      SELECT * FROM messages WHERE delivery_id = ${deliveryId} ORDER BY rowid
    `;

  const unfinished = Effect.fn("inbox.unfinished")(function* (deliveryId: string) {
    const delivery = (yield* sql<ReadModel.DeliveryRow>`
      SELECT * FROM deliveries WHERE delivery_id = ${deliveryId}
    `)[0];
    if (delivery?.status !== "scheduled" && delivery?.status !== "sent") return undefined;
    const messages = (yield* messagesOf(deliveryId)).filter(
      (message) => message.status === "delivering",
    );
    return { delivery, messages } satisfies Unfinished;
  });

  const scheduleDelivery = (
    commandId: string,
    messageIds: ReadonlyArray<string>,
    kind: DeliveryKind = "prompt",
  ): Planned => {
    if (messageIds.length === 0) return NOTHING();
    const deliveryId = `delivery:${commandId}`;
    return {
      events: [{ type: DELIVERY_SCHEDULED, payload: { deliveryId, messageIds, kind } }],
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
   * Delivers what waited: one prompt of every pending Message, `requeued` ones and `extra`
   * included. Not while a lost session that may be live holds the Thread (#14), Ben's stop holds
   * its Inbox, or an Attach waits for its TUI. The prompt is one Wake, which the budget pays for
   * when it carries unsolicited Messages; with no Wake left it holds them.
   */
  const deliverNow = Effect.fn("inbox.deliverNow")(function* (
    commandId: string,
    threadId: string,
    staged: Omit<Staged, "finishing"> & {
      /** A Message this same command adds. */
      readonly extra?: WakeBudget.Candidate;
      /** Ben released the Thread's held session in this same command. */
      readonly sessionReleased?: boolean;
      /** SPIKE (#251): Messages the caller wants left waiting (`DeliverIntent.holdBack`). */
      readonly holdBack?: ReadonlySet<string>;
    },
  ) {
    const none = { events: [], effects: [], held: [] as ReadonlyArray<string> };
    const requeued = staged.requeued?.messageIds ?? new Set<string>();
    const thread = yield* threadById(threadId);
    if (thread === undefined || thread.archived_at !== null) return none;
    if (thread.session_held !== null && staged.sessionReleased !== true) {
      const waiting = (yield* readModel.inbox(threadId))
        .filter(
          (row) =>
            (deliverable(row) || requeued.has(row.message_id)) &&
            staged.holdBack?.has(row.message_id) !== true,
        )
        .map((row) => row.message_id);
      if (staged.extra !== undefined) waiting.push(staged.extra.message_id);
      return { events: [], effects: [], held: waiting };
    }
    if (staged.reset?.holdReleased !== true && (yield* holdOf(threadId)) !== undefined) {
      return none;
    }
    if (staged.attach === undefined && (yield* awaitingTui(threadId))) return none;
    const released = staged.reset?.released ?? new Set<string>();
    // A Message Ben released goes free, as the reset's projector records.
    const rows = (yield* readModel.inbox(threadId)).filter(
      (row) =>
        (deliverable(row) || requeued.has(row.message_id) || released.has(row.message_id)) &&
        staged.holdBack?.has(row.message_id) !== true,
    );
    const waiting: Array<WakeBudget.Candidate> = rows.map((row) =>
      released.has(row.message_id) ? { ...row, budget_spent: 1 } : row,
    );
    if (staged.extra !== undefined) waiting.push(staged.extra);
    if (waiting.length === 0) return none;
    const size = budgetSize();
    const remaining =
      staged.reset !== undefined ? size : yield* WakeBudget.remaining(sql, threadId, size);
    const allotted = WakeBudget.allot(waiting, remaining);
    const held = yield* WakeBudget.hold(sql, commandId, threadId, allotted.hold, size);
    // Quiet Messages go with a prompt, but are never one by themselves.
    const quietIds = new Set(rows.filter(isQuiet).map((row) => row.message_id));
    const delivery = allotted.deliver.some((id) => !quietIds.has(id))
      ? scheduleDelivery(commandId, allotted.deliver)
      : NOTHING();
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

  /**
   * Delivers what waited in the Thread's Inbox, once nothing else is under way unless
   * `finishing` is `"unchecked"`. Returns the deliveries, and the Messages the Wake budget held.
   */
  const deliver = Effect.fn("inbox.deliver")(function* (
    commandId: string,
    threadId: string,
    staged: Staged,
  ) {
    const { finishing } = staged;
    if (finishing !== "unchecked") {
      const done = new Set([...finishing, ...(staged.requeued?.deliveryIds ?? [])]);
      const underWay = yield* readModel.unfinishedDeliveries(threadId);
      if (underWay.some((delivery) => !done.has(delivery.delivery_id))) {
        return { events: [], effects: [], held: [] as ReadonlyArray<string> };
      }
    }
    return yield* deliverNow(commandId, threadId, staged);
  });

  /**
   * SPIKE (#251): `deliver` for a caller that stages its events, so the Inbox reads what the
   * command did and needs only what the caller wants (`DeliverIntent`).
   */
  const deliverStaged = Effect.fn("inbox.deliverStaged")(function* (
    commandId: string,
    threadId: string,
    intent: DeliverIntent = {},
  ) {
    if (intent.despiteUnderWay !== true) {
      if ((yield* readModel.unfinishedDeliveries(threadId)).length > 0) {
        return { events: [], effects: [], held: [] as ReadonlyArray<string> };
      }
    }
    return yield* deliverNow(
      commandId,
      threadId,
      intent.holdBack === undefined ? {} : { holdBack: intent.holdBack },
    );
  });

  /**
   * How a Message reaches a Thread (#1, "Messages, Inbox, Wake"), for a send and for Request
   * endings alike. An idle Thread Wakes, whatever the mode. A busy one gets the requested mode
   * where it applies, else waits:
   * - `steer` and `interrupt` need a running turn regent can reach. A Thread busy only with a
   *   prompt on its way has no turn to act on yet. t3code parks a steer into a starting turn
   *   instead (`Orchestrator.ts:8149-8181`).
   * - Order is per sender, across modes (amendment 14). A steer takes its senders' earlier
   *   waiting Messages with it, in order. If one of them is already in a prompt queued behind
   *   the turn, the steer would overtake it, so it waits.
   * - `interrupt` leaves the Message in the Inbox and stops the turn; the turn's end delivers
   *   the whole Inbox in arrival order, so it keeps its slot.
   */
  const route = Effect.fn("inbox.route")(function* (
    commandId: string,
    thread: ThreadRow,
    input: {
      readonly mode: DeliveryMode;
      readonly senders: ReadonlySet<string>;
      /** The new Message, which an interrupt is for, and a steer carries last. */
      readonly extra?: WakeBudget.Candidate;
      readonly reset?: Reset;
      readonly sessionReleased?: boolean;
    },
  ): Effect.fn.Return<Sent, SqlError> {
    const threadId = thread.thread_id;
    const { mode } = input;
    const waiting = (yield* readModel.inbox(threadId)).filter(deliverable);
    const senders = withBatchSenders(waiting, input.senders);
    const waits = (fallback?: string): Sent => ({
      outcome: "queued",
      events: [],
      effects: [],
      ...(fallback === undefined ? {} : { fallback }),
    });
    // Ben's own Message releases the hold his stop put on the Inbox, in this same command.
    const hold = input.reset?.holdReleased === true ? undefined : yield* holdOf(threadId);
    if (hold !== undefined) return waits(holdFallback(hold));
    if (yield* awaitingTui(threadId)) {
      return waits(
        "the Thread is being Attached, so it gets the Message through its TUI once that is up",
      );
    }
    const open = yield* readModel.openTurn(threadId);
    const underWay = yield* readModel.unfinishedDeliveries(threadId);
    if (open === undefined && underWay.length === 0) {
      const scheduled = yield* deliverNow(commandId, threadId, {
        ...(input.reset === undefined ? {} : { reset: input.reset }),
        ...(input.extra === undefined ? {} : { extra: input.extra }),
        sessionReleased: input.sessionReleased === true,
      });
      const outcome =
        input.extra !== undefined && scheduled.held.includes(input.extra.message_id)
          ? "held"
          : "woke";
      return { outcome, events: scheduled.events, effects: scheduled.effects } satisfies Sent;
    }
    if (mode === "queue") return waits();
    if (open === undefined) {
      return waits(`no turn is running yet to ${mode}, so it waits for the next one`);
    }
    const holder = (yield* readModel.lease(threadId))?.holder_kind;
    // Some Harnesses steer and stop turns while Attached (pi through its Adapter: #1, 71-72).
    const reachable =
      holder === "headless" ||
      (holder === "attached" && harnesses.get(thread.harness)?.steersWhileAttached === true);
    if (!reachable) {
      return waits(
        holder === "attached"
          ? `regent cannot ${mode} an Attached ${thread.harness} TUI`
          : `the Thread is not running Headless, so regent cannot ${mode} it`,
      );
    }
    if (mode === "interrupt") {
      const messageId = input.extra?.message_id ?? "";
      // Interrupting withdraws a held call, which would answer Ben's Approval for him. Only Ben
      // may: his interrupt cancels the Approval, as his acting on it.
      const waiting = (yield* pendingApprovals(sql, threadId)).length > 0;
      if (waiting && input.reset === undefined) {
        return waits(
          "the Thread waits for the human's Approval, which only the human may interrupt",
        );
      }
      return {
        outcome: "interrupt-requested",
        events: waiting
          ? yield* cancelApprovals(sql, threadId, "The turn that asked was interrupted.")
          : [],
        effects: [
          {
            id: `effect:interrupt:${commandId}`,
            type: HEADLESS_INTERRUPT_EFFECT,
            payload: { messageId },
          },
        ],
      } satisfies Sent;
    }
    for (const delivery of underWay) {
      const inFlight = (yield* unfinished(delivery.delivery_id))?.messages ?? [];
      // An unread steer is ahead in the Harness's steering queue, so a later steer cannot pass
      // it. A late one now waits behind the turn like any prompt, so it could.
      const unreadSteer =
        delivery.kind === "steer" &&
        inFlight.every((message) => message.outcome === "steer-requested");
      const overtaken = inFlight.find((message) => senders.has(message.sender));
      if (!unreadSteer && overtaken !== undefined) {
        return waits(
          `an earlier Message from ${overtaken.sender} is queued behind the turn and would be overtaken`,
        );
      }
    }
    const earlier = waiting.filter((message) => senders.has(message.sender));
    // A late steer runs as a prompt of its own, so quiet Messages are never steered alone.
    if (input.extra === undefined && earlier.every(isQuiet)) return waits();
    const delivery = scheduleDelivery(
      commandId,
      [
        ...earlier.map((message) => message.message_id),
        ...(input.extra === undefined ? [] : [input.extra.message_id]),
      ],
      "steer",
    );
    return {
      outcome: "steer-requested",
      events: [...outcomeChange(earlier, "steer-requested"), ...delivery.events],
      effects: delivery.effects,
    } satisfies Sent;
  });

  /**
   * Ben reset the Thread's Wake budget, and its descendants' (#7). His stop still holds the
   * Inbox (#117): only `benSpoke` releases that.
   */
  const resetBudget = Effect.fn("inbox.resetBudget")(function* (threadId: string, why: string) {
    const reset = yield* WakeBudget.benSpokeTo(sql, threadId, why);
    return { ...reset, released: new Set(reset.released), holdReleased: false } satisfies Reset;
  });

  /** Ben spoke to the Thread: a hold his stop put on its Inbox is released (amendment 11). */
  const releaseHold = (threadId: string) =>
    holdOf(threadId).pipe(
      Effect.map((hold): Array<NewEvent> =>
        hold === undefined ? [] : [{ type: INBOX_RELEASED, payload: {} }],
      ),
    );

  /**
   * A new Message to the Thread, from Ben or another Thread, in its Delivery mode. Ben's resets
   * the Wake budget, releases what it and his stop held, and replaces a held session (#14).
   */
  const send = Effect.fn("inbox.send")(function* (
    commandId: string,
    thread: ThreadRow,
    message: {
      readonly messageId: string;
      readonly sender: string;
      readonly senderName: string;
      readonly body: string;
      readonly deliveryMode: DeliveryMode;
    },
  ): Effect.fn.Return<Sent, SqlError> {
    const threadId = thread.thread_id;
    const { messageId, sender, deliveryMode } = message;
    const fromBen = sender === "ben";
    const spoke = fromBen ? yield* benSpoke(threadId, "You sent the Thread a Message.") : undefined;
    const sessionReleased = fromBen && thread.session_held !== null;
    const routed: Sent = yield* Effect.gen(function* () {
      // A spent budget holds an unsolicited Message whatever the Thread is doing (#1, "Delivery
      // decision per Message").
      const size = budgetSize();
      if (!fromBen && (yield* WakeBudget.remaining(sql, threadId, size)) === 0) {
        const held = yield* WakeBudget.hold(sql, commandId, threadId, [messageId], size);
        return { outcome: "held" as const, ...held };
      }
      return yield* route(commandId, thread, {
        mode: deliveryMode,
        senders: new Set([sender]),
        extra: { message_id: messageId, sender, budget_spent: 0 },
        ...(spoke === undefined ? {} : { reset: spoke }),
        sessionReleased,
      });
    });
    return {
      outcome: routed.outcome,
      ...(routed.fallback === undefined ? {} : { fallback: routed.fallback }),
      events: [
        ...(spoke?.events ?? []),
        ...(sessionReleased
          ? [{ type: SESSION_RELEASED, payload: { sessionRef: thread.session_held } }]
          : []),
        {
          type: MESSAGE_QUEUED,
          payload: {
            messageId,
            sender,
            senderName: message.senderName,
            body: message.body,
            deliveryMode,
            outcome: routed.outcome,
          },
        },
        ...routed.events,
      ],
      effects: [...routed.effects, ...(spoke?.effects ?? [])],
    } satisfies Sent;
  });

  /**
   * Queues a Message regent composes, such as a Request or its ending (#48), and Wakes the
   * Thread when nothing is under way, as a `queue`-mode send does. A `free` Message never spends
   * the Wake budget, so the budget never holds it. Callers check the Thread is live.
   */
  const compose = Effect.fn("inbox.compose")(function* (
    commandId: string,
    threadId: string,
    message: {
      readonly messageId: string;
      readonly sender: string;
      readonly senderName: string;
      readonly body: string;
      readonly requestId?: string;
      readonly requestPart?: RequestPart;
      readonly free: boolean;
      /** Leave it in the Inbox for its caller to deliver, rather than Wake an idle Thread. */
      readonly wake?: boolean;
    },
  ): Effect.fn.Return<Sent, SqlError> {
    const queued = (outcome: SendOutcome): NewEvent => ({
      type: MESSAGE_QUEUED,
      payload: {
        messageId: message.messageId,
        sender: message.sender,
        senderName: message.senderName,
        body: message.body,
        deliveryMode: "queue",
        outcome,
        ...(message.free ? { free: true } : {}),
        ...(message.requestId === undefined ? {} : { requestId: message.requestId }),
        ...(message.requestPart === undefined ? {} : { requestPart: message.requestPart }),
      },
    });
    if (message.wake === false)
      return { outcome: "queued", events: [queued("queued")], effects: [] };
    const waits =
      (yield* holdOf(threadId)) !== undefined ||
      (yield* awaitingTui(threadId)) ||
      (yield* readModel.openTurn(threadId)) !== undefined ||
      (yield* readModel.unfinishedDeliveries(threadId)).length > 0;
    if (waits) {
      // A busy Thread with its budget spent holds an unsolicited Message at once, as a send does.
      const size = budgetSize();
      if (!message.free && (yield* WakeBudget.remaining(sql, threadId, size)) === 0) {
        const held = yield* WakeBudget.hold(sql, commandId, threadId, [message.messageId], size);
        return {
          outcome: "held",
          events: [queued("held"), ...held.events],
          effects: [...held.effects],
        };
      }
      return { outcome: "queued", events: [queued("queued")], effects: [] };
    }
    const scheduled = yield* deliverNow(commandId, threadId, {
      extra: {
        message_id: message.messageId,
        sender: message.sender,
        budget_spent: message.free ? 1 : 0,
      },
    });
    const outcome: SendOutcome = scheduled.held.includes(message.messageId) ? "held" : "woke";
    return {
      outcome,
      events: [queued(outcome), ...scheduled.events],
      effects: [...scheduled.effects],
    };
  });

  /**
   * Offers the Messages waiting from `senders` now, as a `steer` send of them would go: a prompt
   * to an idle Thread, steered into a running turn regent can reach, or else nothing, for the
   * turn's end to deliver.
   */
  const offer = Effect.fn("inbox.offer")(function* (
    commandId: string,
    threadId: string,
    senders: ReadonlySet<string>,
  ) {
    const thread = yield* threadById(threadId);
    if (thread === undefined || thread.archived_at !== null || senders.size === 0) return NOTHING();
    const routed = yield* route(commandId, thread, { mode: "steer", senders });
    return { events: [...routed.events], effects: [...routed.effects] } satisfies Planned;
  });

  /**
   * Cancels unfinished deliveries and puts their Messages back in the Inbox, in their arrival
   * slots: the listed ones, or a Thread's accepted (`sent`), `scheduled`, or `unfinished` ones.
   * Deliveries already finished are skipped.
   */
  const requeue = Effect.fn("inbox.requeue")(function* (
    which:
      | ReadonlyArray<string>
      | { readonly threadId: string; readonly status: "sent" | "scheduled" | "unfinished" },
  ) {
    const deliveryIds =
      "threadId" in which
        ? (yield* readModel.unfinishedDeliveries(which.threadId))
            .filter((delivery) => which.status === "unfinished" || delivery.status === which.status)
            .map((delivery) => delivery.delivery_id)
        : which;
    const events: Array<NewEvent> = [];
    const messageIds = new Set<string>();
    const cancelled = new Set<string>();
    for (const deliveryId of deliveryIds) {
      const found = yield* unfinished(deliveryId);
      if (found === undefined) continue;
      cancelled.add(deliveryId);
      for (const message of found.messages) messageIds.add(message.message_id);
      events.push(
        {
          type: DELIVERY_CANCELLED,
          payload: { deliveryId, requeue: found.messages.map((message) => message.message_id) },
        },
        ...steerRequeued(found.messages),
      );
    }
    return { events, effects: [], messageIds, deliveryIds: cancelled } satisfies Requeued;
  });

  /** The Harness read a delivery: its Messages are delivered, and a steer's are steered. */
  const read = Effect.fn("inbox.read")(function* (deliveryId: string) {
    const found = yield* unfinished(deliveryId);
    if (found === undefined) return [];
    return [
      ...(found.delivery.kind === "steer" ? outcomeChange(found.messages, "steered") : []),
      {
        type: DELIVERY_SENT_EVENT,
        payload: {
          deliveryId,
          messageIds: found.messages.map((message) => message.message_id),
          done: true,
        },
      },
    ] satisfies Array<NewEvent>;
  });

  /**
   * A steer that missed its turn runs as the next prompt: queued again, and one Wake, if it
   * carries unsolicited Messages.
   */
  const late = (messages: ReadonlyArray<ReadModel.MessageRow>): Array<NewEvent> => [
    ...steerRequeued(messages),
    ...WakeBudget.spend({
      messageIds: messages.filter(WakeBudget.paysForWake).map((message) => message.message_id),
    }),
  ];

  /**
   * The running turn stopped for an interrupt-mode Message, or ended first. The turn's end
   * delivers the Inbox; this records how, and delivers if nothing else will.
   */
  const interruptSettled = Effect.fn("inbox.interruptSettled")(function* (
    commandId: string,
    threadId: string,
    messageId: string,
    /** The turn had ended before the interrupt reached it. */
    idle: boolean,
  ) {
    const message = (yield* sql<ReadModel.MessageRow>`
      SELECT * FROM messages WHERE message_id = ${messageId}
    `)[0];
    if (message === undefined || message.status === "failed") return NOTHING();
    const events = outcomeChange([message], idle ? "queued" : "interrupted");
    if (message.status !== "pending" || (yield* readModel.openTurn(threadId)) !== undefined) {
      return { events, effects: [] };
    }
    const next = yield* deliver(commandId, threadId, { finishing: [] });
    return { events: [...events, ...next.events], effects: next.effects } satisfies Planned;
  });

  /**
   * A lost session that may be live holds the Thread (#14): what waits in its Inbox, `requeued`
   * included, is held with it.
   */
  const sessionHeld = Effect.fn("inbox.sessionHeld")(function* (
    threadId: string,
    requeued?: Requeued,
  ) {
    const waiting = (yield* readModel.inbox(threadId)).filter(
      (row) => deliverable(row) || requeued?.messageIds.has(row.message_id) === true,
    );
    return outcomeChange(waiting, "held");
  });

  /**
   * Ben spoke to the Thread: its Wake budget and its descendants' reset, and a hold on its Inbox
   * is released (#7, amendment 11 of #1).
   */
  const benSpoke = Effect.fn("inbox.benSpoke")(function* (
    threadId: string,
    why = "You spoke to the Thread.",
  ) {
    const spoke = yield* resetBudget(threadId, why);
    const released = yield* releaseHold(threadId);
    return {
      events: [...released, ...spoke.events],
      effects: spoke.effects,
      released: spoke.released,
      holdReleased: true,
    } satisfies Reset;
  });

  /**
   * Holds the Thread's Inbox until Ben next speaks to it. `again`: Ben spoke earlier in this same
   * command, which released a hold the read model still shows.
   */
  const hold = Effect.fn("inbox.hold")(function* (
    threadId: string,
    options: { readonly reason?: InboxHoldReason; readonly again?: boolean } = {},
  ) {
    if (options.again !== true && (yield* holdOf(threadId)) !== undefined) return [];
    const { reason } = options;
    return [
      { type: INBOX_HELD, payload: reason === undefined ? {} : { reason } },
    ] satisfies Array<NewEvent>;
  });

  /**
   * A Message from regent, delivered alone so it runs before anything else waiting: a
   * Continuation. Its turn's start spends a Wake (#7), so with none left it waits, held, for Ben;
   * a `free` one spends none. An Attach handing the session to its TUI holds it for the TUI, as
   * `deliver` holds what waits, unless this command stages the Attach state (`attach`).
   */
  const continueWith = Effect.fn("inbox.continueWith")(function* (
    commandId: string,
    threadId: string,
    body: string,
    options: ContinueOptions,
  ) {
    const free = options.free === true;
    const messageId = `continuation:${commandId}`;
    const queued = (outcome: "woke" | "held" | "queued"): NewEvent => ({
      type: MESSAGE_QUEUED,
      payload: {
        messageId,
        sender: REGENT_SENDER,
        senderName: REGENT_SENDER,
        body,
        deliveryMode: "queue",
        outcome,
        ...(free ? { free: true } : {}),
      },
    });
    if (options.attach === undefined && (yield* awaitingTui(threadId))) {
      return { events: [queued("queued")], effects: [] } satisfies Planned;
    }
    const size = budgetSize();
    const spent = !free && (yield* WakeBudget.left(sql, threadId, size)) === 0;
    const delivery = spent
      ? yield* WakeBudget.hold(sql, commandId, threadId, [messageId], size)
      : scheduleDelivery(commandId, [messageId]);
    return {
      events: [queued(spent ? "held" : "woke"), ...delivery.events],
      effects: [...delivery.effects],
    } satisfies Planned;
  });

  /**
   * The quiet Messages waiting, as text a Harness hook adds to the prompt that starts a turn
   * (Claude's `UserPromptSubmit`, #227; the pi extension's `before_agent_start`, #231), and
   * delivered with it. One behind a waiting Message from its sender stays. Should the hook give
   * up before the Daemon answers, they are lost.
   */
  const joinPrompt = Effect.fn("inbox.joinPrompt")(function* (commandId: string, threadId: string) {
    const blockedSenders = new Set<string>();
    const joining: Array<ReadModel.InboxRow> = [];
    for (const row of (yield* readModel.inbox(threadId)).filter(deliverable)) {
      if (!isQuiet(row)) blockedSenders.add(row.sender);
      else if (!blockedSenders.has(row.sender)) joining.push(row);
    }
    if (joining.length === 0) return { ...NOTHING(), text: undefined };
    const deliveryId = `delivery:${commandId}:joined`;
    const messageIds = joining.map((row) => row.message_id);
    return {
      events: [
        { type: DELIVERY_SCHEDULED, payload: { deliveryId, messageIds, kind: "prompt" } },
        { type: DELIVERY_SENT_EVENT, payload: { deliveryId, messageIds, done: true } },
      ] satisfies Array<NewEvent>,
      effects: [],
      text: yield* promptFor(threadId, joining),
    };
  });

  /** The prompt for a delivery's Messages, with each sender's envelope. */
  const promptFor = Effect.fn("inbox.promptFor")(function* (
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
    const requestIds = [...new Set(messages.flatMap((message) => message.request_id ?? []))];
    const requests =
      requestIds.length === 0
        ? []
        : yield* sql<RequestRow>`
            SELECT * FROM requests WHERE ${sql.in("request_id", requestIds)}
          `;
    // An ending of an `all` Batch names its Batch, which is complete once it is delivered (#147).
    const batchIds = [...new Set(requests.flatMap((request) => request.batch_id ?? []))];
    const batches =
      batchIds.length === 0
        ? []
        : yield* sql<{ readonly batch_id: string; readonly size: number }>`
            SELECT b.batch_id, COUNT(r.request_id) AS size
            FROM batches b JOIN requests r ON r.batch_id = b.batch_id
            WHERE b.wake_policy = 'all' AND ${sql.in("b.batch_id", batchIds)}
            GROUP BY b.batch_id
          `;
    const batchOf = new Map(batches.map((batch) => [batch.batch_id, batch] as const));
    // A Question names the Request its asker serves, which it is about (#51).
    const described = yield* Effect.forEach(requests, (request) => {
      const batch = request.batch_id === null ? undefined : batchOf.get(request.batch_id);
      const named = batch === undefined ? request : { ...request, batch };
      return request.kind !== "question"
        ? Effect.succeed(named)
        : questionConcerns(sql, request).pipe(
            Effect.map((concerns) => (concerns === undefined ? named : { ...named, concerns })),
          );
    });
    return formatPrompt(
      messages,
      senders,
      recipient?.project ?? "",
      new Map(described.map((request) => [request.request_id, request] as const)),
    );
  });

  return {
    send,
    compose,
    offer,
    deliver,
    deliverStaged,
    requeue,
    read,
    late,
    interruptSettled,
    sessionHeld,
    benSpoke,
    resetBudget,
    hold,
    holdOf,
    continueWith,
    unfinished,
    promptFor,
    joinPrompt,
  };
};

export type Inbox = ReturnType<typeof make>;
