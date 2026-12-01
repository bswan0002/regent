/**
 * The Turn ledger (#95, ADR-0012): every consequence of a turn starting, a turn ending, or the
 * session changing, decided from a small normalised vocabulary (`TurnInput`). Each source of
 * turns is a translator that turns what its Harness reports into that vocabulary and hands it
 * here: the Driver events of a Headless process (pi, Codex) in `HeadlessModule.ts`, and the
 * Attached pi Adapter's events in `../adapters/pi/attachedTurns.ts`. What a source's Harness does
 * differently enters as a named fact on its `TurnSource`, never as a branch on a Harness name.
 *
 * The Claude hooks and the Claude SDK result still decide in `HeadlessModule.ts` until #96 moves
 * them here; they share this module's Turn origin and Continuation Wake rules.
 *
 * Prior art, t3code at commit 73c1866: each provider Adapter (`O2/Adapters/*AdapterV2.ts`)
 * translates its native stream into one runtime event vocabulary, and one place decides what an
 * event means (`O2/Orchestrator.ts`), which `O2/EventSink.ts` then commits and projects. regent
 * follows the split: translators, then one decider, then the existing projectors.
 */
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { expireApprovals } from "../approvals/approvals.ts";
import { combine } from "../attention/attention.ts";
import type { Decision, NewEvent } from "../engine/Module.ts";
import * as Requests from "../requests/requests.ts";
import {
  type Decisions,
  DELIVERY_CANCELLED,
  DELIVERY_SENT_EVENT,
  INBOX_HELD,
  INBOX_RELEASED,
  REGENT_SENDER,
  SESSION_CHANGED,
} from "./decisions.ts";
import * as ReadModel from "./readModel.ts";
import { TURN_ENDED_EVENT, TURN_STARTED_EVENT, type TurnRow } from "./readModel.ts";
import * as WakeBudget from "./wakeBudget.ts";

/** What a source's Harness does that the ledger cannot see, as facts about the source. */
export interface TurnSource {
  /**
   * Once a turn ends, the Harness holds no prompt it accepted: one it accepted but started no
   * turn for folded into the ending turn, which read it (a Headless pi). A source that cannot
   * say this lists what its Harness dropped instead (`turn-ended.dropped`).
   */
  readonly idleHoldsNothing: boolean;
  /**
   * The Harness settles every Approval still pending at a turn's end itself, or raises none, so
   * the ledger leaves them be: Codex withdraws them and its Driver reports each one, and pi
   * raises none. Otherwise a pending Approval expires with its turn (amendment 9 of #1).
   */
  readonly settlesApprovals: boolean;
}

export type TurnOutcome = "completed" | "interrupted" | "failed";

export type TurnInput =
  | {
      readonly type: "turn-started";
      readonly turnId: string;
      /** The delivery whose prompt started it, by the source's account. */
      readonly deliveryId?: string;
      /** Ben typed it, in a TUI. */
      readonly byBen: boolean;
    }
  | {
      readonly type: "turn-ended";
      readonly turnId: string;
      readonly outcome: TurnOutcome;
      readonly finalText?: string;
      /** Ben stopped it, in a TUI. */
      readonly benStopped: boolean;
      /** Deliveries the Harness accepted for the turn and dropped unread. */
      readonly dropped: ReadonlyArray<string>;
    }
  | { readonly type: "session-changed"; readonly sessionRef: string }
  /** Ben typed into the Harness's TUI, before any turn it starts. */
  | { readonly type: "ben-spoke" };

/**
 * Cuts the open turn: it ends as interrupted, for a process that went away mid-turn, a turn that
 * started before it finished, or Ben's stop.
 */
const cutTurn = (open: Pick<TurnRow, "turn_id"> | undefined, detail: string): Array<NewEvent> =>
  open === undefined
    ? []
    : [
        {
          type: TURN_ENDED_EVENT,
          payload: { turnId: open.turn_id, outcome: "interrupted", detail },
        },
      ];

/** Cuts the Thread's open turn, if it has one (`cutTurn`). */
export const cutOpenTurn = (readModel: ReadModel.ReadModel, threadId: string, detail: string) =>
  readModel.openTurn(threadId).pipe(Effect.map((open) => cutTurn(open, detail)));

export const make = (sql: SqlClient.SqlClient, decisions: Decisions) => {
  const { readModel, deliveringOf, deliveryById, isUnfinished } = decisions;

  /** Who a turn a delivery started counts as: a Continuation, or regent delivering Messages. */
  const deliveryOrigin = (deliveryId: string) =>
    deliveringOf(deliveryId).pipe(
      Effect.map((messages) =>
        messages.length > 0 && messages.every((message) => message.sender === REGENT_SENDER)
          ? ("continuation" as const)
          : ("regent" as const),
      ),
    );

  /**
   * A Continuation's turn spends a Wake (#7), unless its delivery is free: a planned restart's
   * Continuation, or one Ben released, or one the Wake that sent it already paid for.
   */
  const wakeSpendForContinuation = Effect.fn("TurnLedger.wakeSpendForContinuation")(function* (
    turnId: string,
    deliveryId: string | undefined,
  ) {
    const messages = deliveryId === undefined ? [] : yield* deliveringOf(deliveryId);
    if (messages.length > 0 && messages.every((message) => message.budget_spent === 1)) return [];
    return WakeBudget.spend({ continuation: turnId });
  });

  /**
   * Ben spoke to the Thread: its Wake budget and its descendants' reset, and a hold on its Inbox
   * is released (#7, amendment 11 of #1).
   */
  const benSpoke = Effect.fn("TurnLedger.benSpoke")(function* (threadId: string) {
    const spoke = yield* WakeBudget.benSpokeTo(sql, threadId, "Ben spoke to the Thread.");
    const released: Array<NewEvent> = (yield* decisions.inboxHeld(threadId))
      ? [{ type: INBOX_RELEASED, payload: {} }]
      : [];
    return { events: [...released, ...spoke.events], effects: spoke.effects };
  });

  const turnStarted = Effect.fn("TurnLedger.turnStarted")(function* (
    threadId: string,
    input: Extract<TurnInput, { readonly type: "turn-started" }>,
  ) {
    const open = yield* readModel.openTurn(threadId);
    if (open?.turn_id === input.turnId) return {};
    const delivery =
      input.deliveryId === undefined ? undefined : yield* deliveryById(input.deliveryId);
    const fromDelivery = delivery !== undefined && isUnfinished(delivery);
    const origin = fromDelivery
      ? yield* deliveryOrigin(delivery.delivery_id)
      : input.byBen
        ? "ben"
        : "harness";
    return combine(
      {
        events: [
          ...cutTurn(open, "another turn started before it finished"),
          {
            type: TURN_STARTED_EVENT,
            payload: {
              turnId: input.turnId,
              origin,
              deliveryId: fromDelivery ? delivery.delivery_id : null,
            },
          },
          ...(yield* Requests.responderStarted(sql, threadId)),
        ],
      },
      origin === "ben" ? yield* benSpoke(threadId) : {},
      {
        events:
          origin === "continuation"
            ? yield* wakeSpendForContinuation(input.turnId, delivery?.delivery_id)
            : [],
      },
    );
  });

  const turnEnded = Effect.fn("TurnLedger.turnEnded")(function* (
    commandId: string,
    threadId: string,
    now: number,
    source: TurnSource,
    input: Extract<TurnInput, { readonly type: "turn-ended" }>,
  ) {
    const open = yield* readModel.openTurn(threadId);
    const held = yield* decisions.inboxHeld(threadId);
    const events: Array<NewEvent> = [];
    let reply: Requests.Planned = { events: [], effects: [] };
    let read = 0;
    if (open?.turn_id === input.turnId) {
      events.push({
        type: TURN_ENDED_EVENT,
        payload: {
          turnId: input.turnId,
          outcome: input.outcome,
          finalText: input.finalText ?? null,
        },
      });
      // A prompt the Harness accepted that folded into this turn was read in it, so this turn
      // serves its Request too.
      const folded = source.idleHoldsNothing
        ? (yield* readModel.unfinishedDeliveries(threadId)).filter(
            (delivery) => delivery.status === "sent",
          )
        : [];
      for (const delivery of folded) {
        const messageIds = (yield* deliveringOf(delivery.delivery_id)).map(
          (message) => message.message_id,
        );
        events.push({
          type: DELIVERY_SENT_EVENT,
          payload: { deliveryId: delivery.delivery_id, messageIds, done: true },
        });
      }
      read = folded.length;
      reply = yield* Requests.implicitReply(sql, commandId, now, threadId, {
        turnId: open.turn_id,
        outcome: input.outcome,
        origin: open.origin,
        deliveryIds: [
          ...(open.delivery_id === null ? [] : [open.delivery_id]),
          ...folded.map((delivery) => delivery.delivery_id),
        ],
        finalText: input.finalText ?? null,
        backgroundPending: false,
      });
    }
    const expired = source.settlesApprovals
      ? {}
      : yield* expireApprovals(sql, commandId, now, { threadId, reason: "its turn ended" });
    // Dropped unread, and the Harness holds nothing: back to the Inbox.
    const dropped = yield* decisions.requeue(input.dropped);
    events.push(...dropped.events);
    // Ben's stop holds the Inbox until he next speaks (amendment 11 of #1).
    if (input.benStopped) {
      if (!held) events.push({ type: INBOX_HELD, payload: {} });
      return combine({ events }, expired, reply);
    }
    const closing = read + dropped.events.filter((e) => e.type === DELIVERY_CANCELLED).length;
    const next = yield* decisions.deliverWhenIdle(commandId, threadId, closing, dropped.requeued);
    return combine({ events }, expired, reply, next);
  });

  const sessionChanged = Effect.fn("TurnLedger.sessionChanged")(function* (
    threadId: string,
    sessionRef: string,
  ) {
    const thread = yield* decisions.threadById(threadId);
    if (thread === undefined || thread.session_ref === sessionRef) return {};
    return {
      events: [{ type: SESSION_CHANGED, payload: { sessionRef, previous: thread.session_ref } }],
    };
  });

  /** Records one translated report from a source in the Thread's ledger. */
  const record: (
    commandId: string,
    threadId: string,
    now: number,
    source: TurnSource,
    input: TurnInput,
  ) => Effect.Effect<Decision, SqlError> = Effect.fn("TurnLedger.record")(
    function* (commandId, threadId, now, source, input) {
      switch (input.type) {
        case "turn-started":
          return yield* turnStarted(threadId, input);
        case "turn-ended":
          return yield* turnEnded(commandId, threadId, now, source, input);
        case "session-changed":
          return yield* sessionChanged(threadId, input.sessionRef);
        case "ben-spoke":
          return yield* benSpoke(threadId);
      }
    },
  );

  return { record, wakeSpendForContinuation };
};

export type TurnLedger = ReturnType<typeof make>;
