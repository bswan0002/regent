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
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { CommandRejected, type Decision } from "../../engine/Module.ts";
import { type Decisions, DELIVERY_SENT_EVENT } from "../../headless/decisions.ts";
import type { TurnLedger, TurnSource } from "../../headless/TurnLedger.ts";
import { AgentCredentials, authenticateAgent } from "../agentIdentity.ts";

/** An Attached Thread's Adapter reports what its Harness does (#9). */
export const ADAPTER_EVENT = "adapter.event";

const TurnOutcome = Schema.Literals(["completed", "interrupted", "failed"]);

export const AdapterEventPayload = Schema.Struct({
  from: AgentCredentials,
  event: Schema.Union([
    Schema.Struct({ type: Schema.Literal("input"), source: Schema.String }),
    Schema.Struct({
      type: Schema.Literal("turn-started"),
      turnId: Schema.String,
      /** The delivery whose prompt started it. */
      deliveryId: Schema.optionalKey(Schema.String),
      /** The input's source, when input started it: `interactive` is Ben typing. */
      source: Schema.optionalKey(Schema.String),
    }),
    /** The Harness read a pushed delivery into its context. */
    Schema.Struct({ type: Schema.Literal("delivery-read"), deliveryId: Schema.String }),
    /**
     * The TUI moved to another session (pi `/new`, `/resume`, `/fork`). Sent with the previous
     * session's credentials, which the Thread still knows.
     */
    Schema.Struct({ type: Schema.Literal("session-changed"), sessionRef: Schema.String }),
    Schema.Struct({
      type: Schema.Literal("turn-ended"),
      turnId: Schema.String,
      outcome: TurnOutcome,
      /** Who stopped an interrupted turn: Ben (Esc), or regent for an interrupt-mode Message. */
      abortedBy: Schema.optionalKey(Schema.Literals(["ben", "regent"])),
      finalText: Schema.optionalKey(Schema.String),
      /** Deliveries pushed for the turn that the Harness never read and no longer holds. */
      dropped: Schema.Array(Schema.String),
    }),
  ]),
});
export type AdapterEvent = typeof AdapterEventPayload.Type.event;

/** pi may still hold a pushed delivery when a turn ends, so the extension lists what it dropped. */
const ATTACHED_PI: TurnSource = { idleHoldsNothing: false, settlesApprovals: true };

export const decideAdapterEvent: (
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
