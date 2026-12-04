/**
 * The attached pi adapter's reports, translated for the Turn ledger (#95). The extension
 * (`extension.ts`) knows what started each turn (a delivery it was pushed, or input with its
 * source, where `interactive` is the user typing), who stopped one, and which pushed deliveries pi
 * dropped unread, since pi folds prompts it holds into the running turn. This file states only
 * that translation; the rules are `../../headless/TurnLedger.ts`'s. A turn about to start also
 * takes the quiet Messages waiting (`Inbox.joinPrompt`, #231), which the extension adds to it.
 *
 * A headless process's adapter only exposes tools: its driver keeps the ledger.
 */
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { CommandRejected, command, type Decision, stage, Staging } from "../../engine/Module.ts";
import type { ResultOf } from "../../engine/Operation.ts";
import type { Decisions } from "../../headless/decisions.ts";
import type { Inbox } from "../../headless/inbox.ts";
import type { TurnLedger, TurnSource, TurnTranslator } from "../../headless/TurnLedger.ts";
import { ADAPTER_EVENT, type AdapterEventPayload, AdapterEventReport } from "../adapterEvent.ts";
import { authenticateAgent } from "../agentIdentity.ts";

/** pi may still hold a pushed delivery when a turn ends, so the extension lists what it dropped. */
const ATTACHED_PI: TurnSource = {
  idleHoldsNothing: false,
  settlesApprovals: true,
  confirmsHumanAtEnd: false,
  endCheckedLater: false,
};

const decideAdapterEvent: (
  input: {
    readonly sql: SqlClient.SqlClient;
    readonly decisions: Decisions;
    readonly inbox: Inbox;
    readonly ledger: TurnLedger;
  },
  commandId: string,
  threadId: string,
  payload: typeof AdapterEventPayload.Type,
  now: number,
) => Effect.Effect<
  Decision<ResultOf<typeof AdapterEventReport>>,
  CommandRejected | SqlError,
  Staging
> = Effect.fn("attachedTurns.decide")(function* (
  { sql, decisions, inbox, ledger },
  commandId,
  threadId,
  payload,
  now,
) {
  const thread = yield* authenticateAgent(sql, payload.from);
  if (thread.thread_id !== threadId) {
    return yield* new CommandRejected({
      reason: "The adapter's credentials are for another Thread.",
    });
  }
  if ((yield* decisions.attachment(threadId)) === undefined) return {};
  const record = (event: Parameters<TurnLedger["record"]>[4]) =>
    ledger.record(commandId, threadId, now, ATTACHED_PI, event);
  const { event } = payload;
  switch (event.type) {
    case "input":
      return event.source === "interactive" ? yield* record({ type: "human-spoke" }) : {};
    case "turn-started":
      return yield* record({
        type: "turn-started",
        turnId: event.turnId,
        ...(event.deliveryId === undefined ? {} : { deliveryId: event.deliveryId }),
        byHuman: event.source === "interactive",
      });
    case "session-changed":
      return yield* record({ type: "session-changed", sessionRef: event.sessionRef });
    case "turn-ended":
      return yield* record({
        type: "turn-ended",
        turnId: event.turnId,
        outcome: event.outcome,
        ...(event.finalText === undefined ? {} : { finalText: event.finalText }),
        humanStopped: event.abortedBy === "human",
        dropped: event.dropped,
      });
    case "delivery-read":
      yield* stage(yield* inbox.read(event.deliveryId));
      return {};
    case "turn-starting": {
      const joined = yield* inbox.joinPrompt(commandId, threadId);
      yield* stage(joined.events);
      return { result: joined.text === undefined ? null : { joined: joined.text } };
    }
  }
});

export const attachedPiTurns: TurnTranslator = (context) => ({
  [ADAPTER_EVENT]: command(AdapterEventReport, ({ commandId, threadId, payload }, { now }) =>
    threadId === undefined
      ? Effect.fail(new CommandRejected({ reason: "An adapter event needs a Thread." }))
      : decideAdapterEvent(context, commandId, threadId, payload, now),
  ),
});
