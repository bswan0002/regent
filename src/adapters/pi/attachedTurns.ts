/**
 * The Attached pi Adapter's reports, translated for the Turn ledger (#95). The extension
 * (`extension.ts`) knows what started each turn (a delivery it was pushed, or input with its
 * source, where `interactive` is Ben typing), who stopped one, and which pushed deliveries pi
 * dropped unread, since pi folds prompts it holds into the running turn. This file states only
 * that translation; the rules are `../../headless/TurnLedger.ts`'s.
 *
 * A Headless process's Adapter only exposes tools: its Driver keeps the ledger.
 */
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { CommandRejected, command, type Decision } from "../../engine/Module.ts";
import { type Decisions, DELIVERY_SENT_EVENT } from "../../headless/decisions.ts";
import type { TurnLedger, TurnSource, TurnTranslator } from "../../headless/TurnLedger.ts";
import { ADAPTER_EVENT, type AdapterEventPayload, AdapterEventReport } from "../adapterEvent.ts";
import { authenticateAgent } from "../agentIdentity.ts";

/** pi may still hold a pushed delivery when a turn ends, so the extension lists what it dropped. */
const ATTACHED_PI: TurnSource = {
  idleHoldsNothing: false,
  settlesApprovals: true,
  confirmsBenAtEnd: false,
  endCheckedLater: false,
};

const decideAdapterEvent: (
  input: {
    readonly sql: SqlClient.SqlClient;
    readonly decisions: Decisions;
    readonly ledger: TurnLedger;
  },
  commandId: string,
  threadId: string,
  payload: typeof AdapterEventPayload.Type,
  now: number,
) => Effect.Effect<Decision, CommandRejected | SqlError> = Effect.fn("attachedTurns.decide")(
  function* ({ sql, decisions, ledger }, commandId, threadId, payload, now) {
    const thread = yield* authenticateAgent(sql, payload.from);
    if (thread.thread_id !== threadId) {
      return yield* new CommandRejected({
        reason: "The Adapter's credentials are for another Thread.",
      });
    }
    if ((yield* decisions.attachment(threadId)) === undefined) return {};
    const record = (event: Parameters<TurnLedger["record"]>[4]) =>
      ledger.record(commandId, threadId, now, ATTACHED_PI, event);
    const { event } = payload;
    switch (event.type) {
      case "input":
        return event.source === "interactive" ? yield* record({ type: "ben-spoke" }) : {};
      case "turn-started":
        return yield* record({
          type: "turn-started",
          turnId: event.turnId,
          ...(event.deliveryId === undefined ? {} : { deliveryId: event.deliveryId }),
          byBen: event.source === "interactive",
        });
      case "session-changed":
        return yield* record({ type: "session-changed", sessionRef: event.sessionRef });
      case "turn-ended":
        return yield* record({
          type: "turn-ended",
          turnId: event.turnId,
          outcome: event.outcome,
          ...(event.finalText === undefined ? {} : { finalText: event.finalText }),
          benStopped: event.abortedBy === "ben",
          dropped: event.dropped,
        });
      case "delivery-read": {
        const delivery = yield* decisions.deliveryById(event.deliveryId);
        if (delivery === undefined || !decisions.isUnfinished(delivery)) return {};
        const delivering = yield* decisions.deliveringOf(event.deliveryId);
        return {
          events: [
            ...(delivery.kind === "steer" ? decisions.outcomeChange(delivering, "steered") : []),
            {
              type: DELIVERY_SENT_EVENT,
              payload: {
                deliveryId: event.deliveryId,
                messageIds: delivering.map((message) => message.message_id),
                done: true,
              },
            },
          ],
        };
      }
    }
  },
);

export const attachedPiTurns: TurnTranslator = (context) => ({
  [ADAPTER_EVENT]: command(AdapterEventReport, ({ commandId, threadId, payload }, { now }) =>
    threadId === undefined
      ? Effect.fail(new CommandRejected({ reason: "An Adapter event needs a Thread." }))
      : decideAdapterEvent(context, commandId, threadId, payload, now),
  ),
});
