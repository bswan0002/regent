/**
 * The inbox (#97): routing and delivery of Messages to a Thread. Callers state intent (send this
 * Message in this delivery mode, compose one, deliver what waited, the user spoke, hold) and the
 * inbox decides each Message outcome and the deliveries: steer-or-queue, which waiting Messages
 * are delivered together, the Wake budget gate, the on-hold gates, and the idle check. A prompt's text, with the 16 KB inline budget its endings share, and the
 * headline an attached Claude Thread's channel shows first (#504), are `promptFor`'s
 * (`./envelope.ts`).
 *
 * It decides what is due and what to schedule. A scheduled delivery's moves, from putting it
 * back to marking it read, are `./deliveryTransitions.ts`'s (#691).
 *
 * It reads read models and returns events and effects; it never writes. The deciders of the
 * headless, Requests, and attach modules and the Turn ledger call it and commit what it returns
 * in their own transaction, as t3code's owning decider calls per-concern helpers
 * (`Orchestrator.ts:5904-6075`, commit 73c1866).
 *
 * Prior art, t3code at commit 73c1866: `sendToThread` resolves a send mode against the running
 * turn in one place (`ThreadManagementService.ts:905-953`), and `planDelegatedCompletionDelivery`
 * is the one planner every caller asks to deliver a child's completion (`Orchestrator.ts`).
 * regent follows both: a send and a Request's ending route through the same `route`.
 * Whether what waits is due now is the inbox's to decide (`./due.ts`, #627, ADR-0008). A caller
 * stages what it decided, then reports what changed for the Thread as a cause (`DeliverReport`),
 * with, for two causes, the Messages its command put back that stay waiting. The inbox reads the
 * rest for itself from the Thread as it stands after that stage: its holds, an attach still
 * opening, the open turn, the deliveries under way, and whether its TUI takes one delivery only
 * while idle, so no caller reads the open turn or what is under way on its behalf. A send or `compose` also hands over the new Message it routes (`extra`),
 * which is not in the tables yet: its event records the outcome the routing decides, so its
 * caller stages it after.
 *
 * A quiet Message (#227) never starts a turn: no delivery carries only quiet Messages. It goes
 * with the next prompt regent delivers, or `joinPrompt` adds it to the prompt of a Claude turn,
 * and `joinOffer` to an attached pi turn, that started otherwise (#231, #846). It is never steered, since a late steer
 * runs as a prompt of its own. It spends no Wake budget. t3code has no counterpart: every queued
 * message there runs a turn.
 *
 * A delayed Message (#388) waits in the inbox, deliverable by nothing, until its release timer
 * sends it as a send at that time would. OpenRig's `--wake-after` is the prior art
 * (`docs/research/prior-art-openrig.md`, section 3); t3code has none.
 */
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { cancelApprovals, pendingApprovals } from "../approvals/approvals.ts";
import * as Phase from "../attach/phase.ts";
import { resolveAttention } from "../attention/attention.ts";
import { newEvent } from "../engine/Event.ts";
import { isHookSender, type NewEffect, type NewEvent, planners } from "../engine/Module.ts";
import type { HarnessRegistry } from "../harness/HarnessRegistry.ts";
import {
  questionConcerns,
  recipientsOf,
  type RequestPart,
  type RequestRow,
} from "../requests/requests.ts";
import {
  DeliveryScheduled,
  HEADLESS_DELIVER_EFFECT,
  HEADLESS_INTERRUPT_EFFECT,
  HEADLESS_RELEASE_EFFECT,
  HEADLESS_STEER_EFFECT,
  InboxHeld,
  InboxReleased,
  type InboxHoldReason,
  MessageOutcomeChanged,
  MessageQueued,
  MessageReleased,
  type MessageOutcome,
  REGENT_SENDER,
  RoleGiven,
  type SendOutcome,
  SessionReleased,
  ThreadSeeded,
} from "./decisions.ts";
import * as Accounts from "./accounts.ts";
import * as Decisions from "./decisions.ts";
import * as Due from "./due.ts";
import * as Transitions from "./deliveryTransitions.ts";
import { formatHeadline, formatPrompt, formatSkill, formatSkills } from "./envelope.ts";
import { realDirectory } from "../config/Config.ts";
import { seedOpening } from "../requests/reminder.ts";
import { threadRoleBlock } from "../roles/Roles.ts";
import { isLive, readThreads, type ThreadRow } from "../threads/row.ts";
import { NO_PROJECT, nameSeenFrom } from "../threads/vocabulary.ts";
import {
  type DeliveryMode,
  isDeliveryMode,
  isQuiet,
  type JoinTaken,
  QUIET_MODE,
} from "./operations.ts";
import type { Mention } from "./mentions.ts";
import * as ReadModel from "./readModel.ts";
import type { DeliveryKind } from "./readModel.ts";
import * as WakeBudget from "./wakeBudget.ts";

interface Planned {
  readonly events: Array<NewEvent>;
  readonly effects: Array<NewEffect>;
}

const NOTHING = (): Planned => ({ events: [], effects: [] });

/**
 * Queues a quiet Message: it waits in the inbox, whatever the Thread is doing, until a turn takes
 * it. It is free, so the Wake budget never holds it. The Thread must be live and this command's.
 */
export const quiet = (message: {
  readonly messageId: string;
  readonly sender: string;
  readonly senderName: string;
  readonly body: string;
}): NewEvent =>
  newEvent(MessageQueued, { ...message, deliveryMode: QUIET_MODE, outcome: "queued", free: true });

/**
 * A Message waiting in the inbox that a delivery may take: not held by the Wake budget, not an
 * ending an incomplete `all` batch holds (#147), and not delayed (#388).
 */
export const deliverable = (row: ReadModel.InboxRow): boolean =>
  row.status === "pending" && row.awaits_batch === 0 && row.not_before === null;

/**
 * `senders`, and the responders of every complete `all` batch one of their waiting endings
 * belongs to: a steer that takes one ending of such a batch takes all of it (#147).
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

/**
 * The user reset the Thread's Wake budget (`resetBudget`), or spoke to it (`humanSpoke`): the budget is
 * full, and the Messages it held (`released`) go free. Only speaking releases their stop's hold
 * on the inbox (#117).
 */
export interface Reset extends Planned {
  readonly released: ReadonlySet<string>;
}

/**
 * Messages this command put back in the inbox that stay there for now: the crash-loop guard's
 * choice, so a harness that dies on every prompt is not handed the same prompt again at once.
 */
export interface HoldsBack {
  readonly holdBack?: ReadonlySet<string>;
}

/**
 * What changed for the Thread (`./due.ts`, #627), which the caller staged before it reports. The
 * inbox reads the open turn and what is under way itself. Two causes carry the Messages the
 * command put back that stay waiting: the crash-loop guard's choice.
 */
export type DeliverReport =
  | { readonly cause: Exclude<Due.DueCause, Due.HoldsBackCause> }
  | ({ readonly cause: Due.HoldsBackCause } & HoldsBack);

/** How `continueWith` queues a continuation. */
export interface ContinueOptions {
  /** Spends no wake: a planned restart's (prior-art comment on #1, section 18). */
  readonly free?: boolean;
  /** Its Message's id, when not a continuation's own. */
  readonly messageId?: string;
}

/** What a send or a composed Message did at once, and the events and effects that do it. */
export interface Sent extends Planned {
  readonly outcome: SendOutcome;
  /** Why a `steer` or `interrupt` send was queued instead. */
  readonly fallback?: string;
}

type Hold = Due.Hold;

/** Which Messages a delivery of what waits takes. */
interface Picking extends HoldsBack {
  /** The new Message a send or `compose` routes, which its caller stages after. */
  readonly extra?: WakeBudget.Candidate;
}
const { passesHold } = Due;

const UNTIL_HUMAN = "Messages wait until the human next speaks to it";

/** Why a send waits, by the hold on the inbox. */
const HOLD_FALLBACK: Record<Hold, string> = {
  "crash-loop": `the Thread kept failing, so Regent stopped it, and ${UNTIL_HUMAN}`,
  stopped: `the Thread was stopped, so ${UNTIL_HUMAN}`,
  "directory-missing": `the Thread's directory is missing, so ${UNTIL_HUMAN}`,
  "human-stopped": `the human stopped the Thread's last turn, so ${UNTIL_HUMAN}`,
  swapping: "the Thread is changing harness, so Messages wait until it has",
  "usage-limit": "the Thread's account hit its usage limit, so Messages wait until it resets",
};

export const make = (sql: SqlClient.SqlClient, configDir: string, harnesses: HarnessRegistry) => {
  const { readModel, threadById, roleDue } = Decisions.make(sql);
  const phases = Phase.make(sql);
  const accounts = Accounts.make(sql, configDir, harnesses);
  const budgetSize = () => WakeBudget.budgetSize(configDir);
  const moves = Transitions.make(sql);

  /** The hold recorded on the Thread's inbox, which only the user's speaking releases. */
  const storedHold = (threadId: string) =>
    sql<{ readonly reason: InboxHoldReason }>`
      SELECT reason FROM inbox_holds WHERE thread_id = ${threadId}
    `.pipe(Effect.map((rows) => rows[0]?.reason));

  /**
   * Why the Thread's inbox is held, if it is: until the user next speaks to it, or until its account's
   * pause lifts. Neither a paused account (#421) nor a missing directory (#242) is recorded. A
   * missing directory holds while its attention item is open and the directory is still gone, so
   * whatever comes once it is back delivers, and the user's speaking resolves the item.
   */
  const holdOf = Effect.fn("inbox.holdOf")(function* (threadId: string) {
    const stored = yield* storedHold(threadId);
    if (stored !== undefined) return stored;
    const thread = yield* threadById(threadId);
    if ((thread?.pending_swap ?? null) !== null) return "swapping" as const;
    if ((yield* accounts.pauseOf(threadId)) !== undefined) return "usage-limit" as const;
    if (thread?.project !== NO_PROJECT || realDirectory(thread.cwd) !== undefined) return undefined;
    const open = yield* sql`
      SELECT 1 FROM attention_items
      WHERE cause_key = ${`directory-missing:${threadId}`} AND resolved_at IS NULL
    `;
    return open.length > 0 ? ("directory-missing" as const) : undefined;
  });

  const { unfinished } = moves;

  const scheduleDelivery = (
    commandId: string,
    messageIds: ReadonlyArray<string>,
    kind: DeliveryKind = "prompt",
  ): Planned => {
    if (messageIds.length === 0) return NOTHING();
    const deliveryId = `delivery:${commandId}`;
    return {
      events: [newEvent(DeliveryScheduled, { deliveryId, messageIds, kind })],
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
      : [newEvent(MessageOutcomeChanged, { messageIds: changed, outcome })];
  };

  /** A steer that went back to the queue, through no fault of the Messages in it. */
  const steerRequeued = (messages: ReadonlyArray<ReadModel.MessageRow>) =>
    outcomeChange(messages, "queued", (message) => message.outcome === "steer-requested");

  /**
   * Whether the Thread's session, in its TUI, takes one delivery at a time, and only while idle: a
   * TUI Regent can't steer, as Claude Code would take a push into its running turn, not run it as
   * the next (#553). Nothing outside the inbox reads the harness fact behind it.
   */
  const holdsOneWhileIdle = (thread: { readonly harness: string }): boolean =>
    harnesses.get(thread.harness)?.steersWhileAttached !== true;

  /** The Thread as it stands now, after its caller staged, for `Due.decide`. */
  const standing = Effect.fn("inbox.standing")(function* (threadId: string) {
    const thread = yield* threadById(threadId);
    return {
      live: isLive(thread),
      onHold: (thread?.session_held ?? null) !== null,
      unsettled: (yield* readModel.unsettledDeliveries(threadId)).length > 0,
      hold: yield* holdOf(threadId),
      attachOpening: yield* phases.is(threadId, Phase.holdsForTui),
      turnOpen: (yield* readModel.openTurn(threadId)) !== undefined,
      underWay: (yield* readModel.unfinishedDeliveries(threadId)).length > 0,
      oneWhileIdle: thread !== undefined && holdsOneWhileIdle(thread),
    } satisfies Due.Standing;
  });

  /** A Thread on hold holds what waits, with the outcome held (#14). */
  const heldOnHold = Effect.fn("inbox.heldOnHold")(function* (threadId: string, options: Picking) {
    const waiting = (yield* readModel.inbox(threadId))
      .filter((row) => deliverable(row) && options.holdBack?.has(row.message_id) !== true)
      .map((row) => row.message_id);
    if (options.extra !== undefined) waiting.push(options.extra.message_id);
    return { events: [], effects: [], held: waiting as ReadonlyArray<string> };
  });

  /**
   * Delivers what waited: one prompt of every pending Message, `extra` included. Not while a lost
   * session that may be live holds the Thread (#14), the user's stop holds its inbox, or an attach
   * waits for its TUI. A paused account delivers only the user's. The prompt is one wake, which the budget pays for when it carries
   * unsolicited Messages; with no wake left it holds them.
   */
  const deliverNow = Effect.fn("inbox.deliverNow")(function* (
    commandId: string,
    threadId: string,
    options: Picking,
  ) {
    const none = { events: [], effects: [], held: [] as ReadonlyArray<string> };
    const thread = yield* threadById(threadId);
    if (!isLive(thread)) return none;
    // Held while a gone process's deliveries are unsettled: their verdict delivers (#413).
    if ((yield* readModel.unsettledDeliveries(threadId)).length > 0) return none;
    if (thread.session_held !== null) return yield* heldOnHold(threadId, options);
    const hold = yield* holdOf(threadId);
    if (hold !== undefined && hold !== "usage-limit") return none;
    if (yield* phases.is(threadId, Phase.holdsForTui)) return none;
    return yield* pick(commandId, threadId, hold, options);
  });

  /**
   * The prompt of what waits, once nothing holds it: every deliverable Message a paused account's
   * hold lets pass, `extra` included, as far as the Wake budget pays.
   */
  const pick = Effect.fn("inbox.pick")(function* (
    commandId: string,
    threadId: string,
    hold: Hold | undefined,
    options: Picking,
  ) {
    const none = { events: [], effects: [], held: [] as ReadonlyArray<string> };
    const heldBack = (row: ReadModel.InboxRow) => options.holdBack?.has(row.message_id) === true;
    const rows = (yield* readModel.inbox(threadId)).filter(
      (row) => deliverable(row) && !heldBack(row) && passesHold(hold, row.sender),
    );
    const waiting: Array<WakeBudget.Candidate> = [...rows];
    if (options.extra !== undefined) waiting.push(options.extra);
    if (waiting.length === 0) return none;
    const size = budgetSize();
    const remaining = yield* WakeBudget.remaining(sql, threadId, size);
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
   * Delivers what waited in the Thread's inbox, if it is due now for the reported cause
   * (`Due.decide`), from the Thread as it stands after its caller staged. Returns the deliveries,
   * and the Messages the Wake budget held.
   */
  const deliver = Effect.fn("inbox.deliver")(function* (
    commandId: string,
    threadId: string,
    report: DeliverReport,
  ) {
    const holdBack = "holdBack" in report ? report.holdBack : undefined;
    const options = holdBack === undefined ? {} : { holdBack };
    const now = yield* standing(threadId);
    const answer = Due.decide(report.cause, now);
    if (answer.deliver) return yield* pick(commandId, threadId, now.hold, options);
    if (answer.why === "on-hold") return yield* heldOnHold(threadId, options);
    return { events: [], effects: [], held: [] as ReadonlyArray<string> };
  });

  /**
   * How a Message reaches a Thread (#1, "Messages, inbox, wake"), for a send and for Request
   * endings alike. An idle Thread wakes, whatever the mode. A busy one gets the requested mode
   * where it applies, else waits:
   * - `steer` and `interrupt` need a running turn regent can reach. A Thread busy only with a
   *   prompt on its way has no turn to act on yet. t3code parks a steer into a starting turn
   *   instead (`Orchestrator.ts:8149-8181`).
   * - Order is per sender, across modes (amendment 14). A steer takes its senders' earlier
   *   waiting Messages with it, in order. If one of them is already in a prompt queued behind
   *   the turn, the steer would overtake it, so it waits.
   * - `interrupt` leaves the Message in the inbox and stops the turn; the turn's end delivers
   *   the whole inbox in arrival order, so it keeps its slot.
   */
  const route = Effect.fn("inbox.route")(function* (
    commandId: string,
    thread: ThreadRow,
    input: {
      readonly mode: DeliveryMode;
      readonly senders: ReadonlySet<string>;
      /**
       * The new Message, which an interrupt is for, and a steer carries last. Its caller stages
       * it after, with the outcome this decides.
       */
      readonly extra?: WakeBudget.Candidate;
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
    // The user's own Message released the hold their stop put on the inbox: `humanSends`, staged first.
    // A paused account's hold lets their Messages through (#425).
    const hold = yield* holdOf(threadId);
    if (hold !== undefined && ![...input.senders].every((sender) => passesHold(hold, sender))) {
      return waits(HOLD_FALLBACK[hold]);
    }
    if (yield* phases.is(threadId, Phase.holdsForTui)) {
      return waits(
        "the Thread is being attached, so it gets the Message through its TUI once that is up",
      );
    }
    const open = yield* readModel.openTurn(threadId);
    const underWay = yield* readModel.unfinishedDeliveries(threadId);
    if (open === undefined && underWay.length === 0) {
      const scheduled = yield* deliverNow(
        commandId,
        threadId,
        input.extra === undefined ? {} : { extra: input.extra },
      );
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
    // Some harnesses steer and stop turns while attached (pi through its adapter: #1, 71-72).
    const reachable =
      holder === "headless" || (holder === "attached" && !holdsOneWhileIdle(thread));
    if (!reachable) {
      return waits(
        holder === "attached"
          ? `Regent cannot ${mode} an attached ${thread.harness} TUI`
          : `the Thread is not running headless, so Regent cannot ${mode} it`,
      );
    }
    if (mode === "interrupt") {
      const messageId = input.extra?.message_id ?? "";
      // Interrupting withdraws a held call, and so cancels its approval. The user and any agent
      // may (ADR-0020), as either may answer it; a hook may not.
      const waiting = (yield* pendingApprovals(sql, threadId)).length > 0;
      if (waiting && isHookSender(input.extra?.sender ?? "")) {
        return waits("the Thread waits for an approval, which a hook may not interrupt");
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
      // An unread steer is ahead in the harness's steering queue, so a later steer cannot pass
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
   * The user or `by`, an agent, reset the Thread's Wake budget, and its descendants' (#7). The
   * user's stop still holds the inbox (#117): only `humanSpoke` releases that.
   */
  const resetBudget = Effect.fn("inbox.resetBudget")(function* (
    threadId: string,
    why: string,
    by?: string,
  ) {
    const reset = yield* WakeBudget.humanSpokeTo(sql, threadId, why, by);
    return { ...reset, released: new Set(reset.released) } satisfies Reset;
  });

  /**
   * The user spoke to the Thread: a hold their stop put on its inbox is released (amendment 11), and so is
   * one a missing directory put on it, by resolving its item. If the directory is still gone, the
   * next delivery finds it so again.
   */
  const releaseHold = Effect.fn("inbox.releaseHold")(function* (threadId: string) {
    const stored = yield* storedHold(threadId);
    const missing = yield* resolveAttention(
      sql,
      { threadId, kinds: ["directory-missing"] },
      "The human spoke to the Thread, so Regent tries it again.",
    );
    return [...(stored === undefined ? [] : [newEvent(InboxReleased, {})]), ...missing];
  });

  /**
   * The user is sending the Thread a Message: its Wake budget resets, what the budget and their stop held
   * goes free, and a session held as lost is released, to be replaced (#14). The caller stages
   * these before `send` routes the Message.
   */
  const humanSends = Effect.fn("inbox.humanSends")(function* (thread: ThreadRow) {
    const spoke = yield* humanSpoke(thread.thread_id, "You sent the Thread a Message.");
    return {
      events: [
        ...spoke.events,
        ...(thread.session_held === null
          ? []
          : [newEvent(SessionReleased, { sessionRef: thread.session_held })]),
      ],
      effects: spoke.effects,
    } satisfies Planned;
  });

  /** Routes a Message sent now, which its caller records with the outcome this decides. */
  const sendNow = Effect.fn("inbox.sendNow")(function* (
    commandId: string,
    thread: ThreadRow,
    message: {
      readonly messageId: string;
      readonly sender: string;
      readonly deliveryMode: DeliveryMode;
    },
  ): Effect.fn.Return<Sent, SqlError> {
    const threadId = thread.thread_id;
    const { messageId, sender, deliveryMode } = message;
    // A spent budget holds an unsolicited Message whatever the Thread is doing (#1, "delivery
    // decision per Message").
    const size = budgetSize();
    if (sender !== "human" && (yield* WakeBudget.remaining(sql, threadId, size)) === 0) {
      const held = yield* WakeBudget.hold(sql, commandId, threadId, [messageId], size);
      return { outcome: "held" as const, ...held };
    }
    return yield* route(commandId, thread, {
      mode: deliveryMode,
      senders: new Set([sender]),
      extra: { message_id: messageId, sender, budget_spent: 0 },
    });
  });

  /**
   * A new Message to the Thread, from the user or another Thread, in its delivery mode. The user's caller
   * stages `humanSends` first. One `delayed` waits in the inbox until `release` sends it (#388).
   */
  const send = Effect.fn("inbox.send")(function* (
    commandId: string,
    thread: ThreadRow,
    message: {
      readonly messageId: string;
      readonly sender: string;
      readonly senderName: string;
      readonly body: string;
      readonly mentions?: ReadonlyArray<Mention>;
      readonly deliveryMode: DeliveryMode;
      readonly delayed?: { readonly ms: number; readonly dueAt: number };
    },
  ): Effect.fn.Return<Sent, SqlError> {
    const { messageId, sender, deliveryMode, delayed } = message;
    const routed: Sent =
      delayed === undefined
        ? yield* sendNow(commandId, thread, message)
        : {
            outcome: "delayed",
            events: [],
            effects: [
              {
                id: `effect:release:${messageId}`,
                type: HEADLESS_RELEASE_EFFECT,
                payload: { messageId },
                delayMs: delayed.ms,
              },
            ],
          };
    return {
      outcome: routed.outcome,
      ...(routed.fallback === undefined ? {} : { fallback: routed.fallback }),
      events: [
        newEvent(MessageQueued, {
          messageId,
          sender,
          senderName: message.senderName,
          body: message.body,
          ...(message.mentions === undefined || message.mentions.length === 0
            ? {}
            : { mentions: message.mentions }),
          deliveryMode,
          outcome: routed.outcome,
          ...(delayed === undefined ? {} : { notBefore: delayed.dueAt }),
        }),
        ...routed.events,
      ],
      effects: routed.effects,
    } satisfies Sent;
  });

  /** A delayed Message's time came (#388): it is sent now, as a send at this time would be. */
  const release = Effect.fn("inbox.release")(function* (
    commandId: string,
    thread: ThreadRow,
    message: ReadModel.MessageRow,
  ): Effect.fn.Return<Sent, SqlError> {
    const routed = yield* sendNow(commandId, thread, {
      messageId: message.message_id,
      sender: message.sender,
      deliveryMode: isDeliveryMode(message.requested_mode) ? message.requested_mode : "queue",
    });
    return {
      ...routed,
      events: [
        newEvent(MessageReleased, { messageId: message.message_id, outcome: routed.outcome }),
        ...routed.events,
      ],
    } satisfies Sent;
  });

  /**
   * Queues a Message regent composes, such as a Request or its ending (#48), and wakes the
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
      /** Leave it in the inbox for its caller to deliver, rather than wake an idle Thread. */
      readonly wake?: boolean;
    },
  ): Effect.fn.Return<Sent, SqlError> {
    const queued = (outcome: SendOutcome): NewEvent =>
      newEvent(MessageQueued, {
        messageId: message.messageId,
        sender: message.sender,
        senderName: message.senderName,
        body: message.body,
        deliveryMode: "queue",
        outcome,
        ...(message.free ? { free: true } : {}),
        ...(message.requestId === undefined ? {} : { requestId: message.requestId }),
        ...(message.requestPart === undefined ? {} : { requestPart: message.requestPart }),
      });
    if (message.wake === false)
      return { outcome: "queued", events: [queued("queued")], effects: [] };
    const waits =
      (yield* holdOf(threadId)) !== undefined ||
      (yield* phases.is(threadId, Phase.holdsForTui)) ||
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
    if (!isLive(thread) || senders.size === 0) return NOTHING();
    const routed = yield* route(commandId, thread, { mode: "steer", senders });
    return { events: [...routed.events], effects: [...routed.effects] } satisfies Planned;
  });

  /**
   * A steer that missed its turn runs as the next prompt: queued again, and one wake, if it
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
   * delivers the inbox; this records how, and delivers if nothing else will.
   */
  const interruptSettled = Effect.fn("inbox.interruptSettled")(function* (
    commandId: string,
    threadId: string,
    messageId: string,
    /** The turn had ended before the interrupt reached it. */
    idle: boolean,
  ) {
    const message = yield* readModel.message(messageId);
    if (message === undefined || message.status === "failed") return NOTHING();
    const events = outcomeChange([message], idle ? "queued" : "interrupted");
    if (message.status !== "pending") return { events, effects: [] };
    const next = yield* deliver(commandId, threadId, { cause: "interrupt-settled" });
    return { events: [...events, ...next.events], effects: next.effects } satisfies Planned;
  });

  /** A lost session that may be live holds the Thread (#14): what waits in its inbox with it. */
  const sessionHeld = Effect.fn("inbox.sessionHeld")(function* (threadId: string) {
    return outcomeChange((yield* readModel.inbox(threadId)).filter(deliverable), "held");
  });

  /**
   * The user spoke to the Thread: its Wake budget and its descendants' reset, and a hold on its inbox
   * is released (#7, amendment 11 of #1).
   */
  const humanSpoke = Effect.fn("inbox.humanSpoke")(function* (
    threadId: string,
    why = "You spoke to the Thread.",
  ) {
    const spoke = yield* resetBudget(threadId, why);
    const released = yield* releaseHold(threadId);
    return {
      events: [...released, ...spoke.events],
      effects: spoke.effects,
      released: spoke.released,
    } satisfies Reset;
  });

  /** Holds the Thread's inbox until the user next speaks to it. */
  const hold = Effect.fn("inbox.hold")(function* (
    threadId: string,
    options: { readonly reason?: InboxHoldReason } = {},
  ) {
    if ((yield* storedHold(threadId)) !== undefined) return [];
    const { reason } = options;
    return [newEvent(InboxHeld, reason === undefined ? {} : { reason })] satisfies Array<NewEvent>;
  });

  /**
   * A Message from regent, delivered alone so it runs before anything else waiting: a
   * continuation. Its turn's start spends a wake (#7), so with none left it waits, held, for the user;
   * a `free` one spends none. An attach handing the session to its TUI holds it for the TUI, a
   * paused account until its pause lifts, and a Thread on hold until the user's Message releases
   * it (#634), as `deliver` holds what waits.
   */
  const continueWith = Effect.fn("inbox.continueWith")(function* (
    commandId: string,
    threadId: string,
    body: string,
    options: ContinueOptions,
  ) {
    const free = options.free === true;
    const messageId = options.messageId ?? `continuation:${commandId}`;
    const queued = (outcome: "woke" | "held" | "queued"): NewEvent =>
      newEvent(MessageQueued, {
        messageId,
        sender: REGENT_SENDER,
        senderName: REGENT_SENDER,
        body,
        deliveryMode: "queue",
        outcome,
        ...(free ? { free: true } : {}),
      });
    // Only the user's Message ends a Thread's hold (#14), and delivers this with what it releases.
    if (((yield* threadById(threadId))?.session_held ?? null) !== null) {
      return { events: [queued("held")], effects: [] } satisfies Planned;
    }
    // A paused account's continuation waits for the pause to lift, as anything else does (#421),
    // and one planned while a gone process's deliveries are unsettled for their verdict (#413).
    if (
      (yield* phases.is(threadId, Phase.holdsForTui)) ||
      (yield* accounts.pauseOf(threadId)) !== undefined ||
      (yield* readModel.unsettledDeliveries(threadId)).length > 0
    ) {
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
   * The role block a turn the hook joins must carry, while the Thread has not had it (#842). The
   * first turn to start takes it, even with a delivery under way (#847).
   */
  const joiningRole = Effect.fn("inbox.joiningRole")(function* (threadId: string) {
    const thread = yield* threadById(threadId);
    if (thread === undefined || !(yield* roleDue(threadId))) return undefined;
    return threadRoleBlock({ configDir, harnesses }, thread);
  });

  /**
   * What a harness hook adds to the prompt that starts a turn (Claude's `UserPromptSubmit`, #227;
   * the pi extension's `before_agent_start`, #231), as text: the role's instructions, when still
   * due (#842), a replacement session's seed (#851), then the quiet Messages waiting. One behind a
   * waiting Message from its sender stays. Stages nothing: `take` (the `JoinTaken` receipt)
   * records what the text gave, once the harness holds it (#846).
   */
  const joinOffer = Effect.fn("inbox.joinOffer")(function* (
    threadId: string,
    /**
     * The delivery whose prompt starts the turn, if one does: a headless one carries the role and
     * seed itself; one pushed to an attached TUI carries neither (#847).
     */
    startedBy: string | undefined,
  ) {
    const blockedSenders = new Set<string>();
    const joining: Array<ReadModel.InboxRow> = [];
    // During a harness swap they wait for the incoming agent (#851).
    const swapping = ((yield* threadById(threadId))?.pending_swap ?? null) !== null;
    const waiting = swapping ? [] : (yield* readModel.inbox(threadId)).filter(deliverable);
    for (const row of waiting) {
      if (!isQuiet(row)) blockedSenders.add(row.sender);
      else if (!blockedSenders.has(row.sender)) joining.push(row);
    }
    const joins = startedBy === undefined || (yield* phases.is(threadId, Phase.takenFromHeadless));
    const seed = joins ? yield* seedOpening(sql, { configDir, harnesses }, threadId) : undefined;
    const givesRole = seed?.givesRole === true;
    const role = joins && !givesRole ? yield* joiningRole(threadId) : undefined;
    const parts = [role, seed?.text].filter((part) => part !== undefined);
    if (joining.length > 0) parts.push((yield* promptFor(threadId, joining)).prompt);
    return {
      text: parts.length === 0 ? undefined : parts.join("\n\n"),
      take: {
        role: role !== undefined || givesRole,
        seed: seed !== undefined,
        messageIds: joining.map((row) => row.message_id),
      } satisfies JoinTaken,
    };
  });

  /**
   * Records what an offered text gave, once the harness holds it: the role block given, the seed
   * spent, and the quiet Messages delivered, of those still waiting. A Message another delivery
   * took meanwhile is not moved again, though the harness may then hold it twice.
   */
  const joinTake = Effect.fn("inbox.joinTake")(function* (
    commandId: string,
    threadId: string,
    take: JoinTaken,
  ) {
    const events: Array<NewEvent> = [];
    if (take.role) events.push(newEvent(RoleGiven, {}));
    if (take.seed && ((yield* threadById(threadId))?.session_seed ?? null) !== null) {
      events.push(newEvent(ThreadSeeded, { text: null, reminds: false }));
    }
    const offered = new Set(take.messageIds);
    const joining =
      offered.size === 0
        ? []
        : (yield* readModel.inbox(threadId)).filter(
            (row) => offered.has(row.message_id) && deliverable(row),
          );
    if (joining.length > 0) {
      events.push(...Transitions.joined(`delivery:${commandId}:joined`, joining));
    }
    return { events, effects: [] as Array<NewEffect> };
  });

  /**
   * `joinOffer` taken at once, for a hook whose answer the harness always gets (Claude's) or an
   * adapter that does not confirm: should the hook give up before the daemon answers, it is lost.
   */
  const joinPrompt = Effect.fn("inbox.joinPrompt")(function* (
    commandId: string,
    threadId: string,
    startedBy: string | undefined,
  ) {
    const offer = yield* joinOffer(threadId, startedBy);
    const taken = yield* joinTake(commandId, threadId, offer.take);
    return { ...taken, text: offer.text };
  });

  /** The prompt for a delivery's Messages, with each sender's envelope, and its headline. */
  const promptFor = Effect.fn("inbox.promptFor")(function* (
    threadId: string,
    messages: ReadonlyArray<ReadModel.MessageRow>,
  ) {
    const recipient = yield* threadById(threadId);
    const senderIds = [...new Set(messages.map((message) => message.sender))].filter(
      (sender) => sender !== "human" && sender !== REGENT_SENDER,
    );
    const rows = yield* readThreads(sql, senderIds);
    const senders = new Map(
      rows.map(
        (row) =>
          [
            row.thread_id,
            { project: row.project, name: row.name, self: row.thread_id === threadId },
          ] as const,
      ),
    );
    const requestIds = [...new Set(messages.flatMap((message) => message.request_id ?? []))];
    const requests =
      requestIds.length === 0
        ? []
        : yield* sql<RequestRow>`
            SELECT * FROM requests WHERE ${sql.in("request_id", requestIds)}
          `;
    // An ending of an `all` batch names its batch, which is complete once it is delivered (#147).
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
    const project = recipient?.project ?? "";
    // A Request whose Reply goes elsewhere than its requester names where (#771).
    const elsewhere = requests.filter((request) => {
      const recipients = recipientsOf(request);
      return !(recipients.length === 1 && recipients[0] === request.requester);
    });
    const recipientRows = yield* readThreads(
      sql,
      elsewhere.flatMap((request) => recipientsOf(request).filter((id) => id !== "human")),
    );
    const recipientName = (id: string) => {
      const row = recipientRows.find((candidate) => candidate.thread_id === id);
      return id === "human"
        ? "the human"
        : `"${row === undefined ? id : nameSeenFrom(row, project)}"`;
    };
    // A question names the Request its asker serves, which it is about (#51).
    const described = yield* Effect.forEach(requests, (request) => {
      const batch = request.batch_id === null ? undefined : batchOf.get(request.batch_id);
      const withBatch = batch === undefined ? request : { ...request, batch };
      const named = elsewhere.includes(request)
        ? { ...withBatch, replyTo: recipientsOf(request).map(recipientName) }
        : withBatch;
      return request.kind !== "question"
        ? Effect.succeed(named)
        : questionConcerns(sql, request).pipe(
            Effect.map((concerns) => (concerns === undefined ? named : { ...named, concerns })),
          );
    });
    const byId = new Map(described.map((request) => [request.request_id, request] as const));
    return {
      prompt: formatPrompt(messages, senders, project, byId),
      headline: formatHeadline(messages, senders, project, byId),
      skill: formatSkill(messages, senders, project, byId),
      skills: formatSkills(messages, senders, project, byId),
    };
  });

  return planners({
    humanSends,
    send,
    release,
    compose,
    offer,
    deliver,
    holdsOneWhileIdle,
    late,
    interruptSettled,
    sessionHeld,
    humanSpoke,
    resetBudget,
    hold,
    holdOf,
    continueWith,
    promptFor,
    joinOffer,
    joinTake,
    joinPrompt,
  });
};

export type Inbox = ReturnType<typeof make>;
