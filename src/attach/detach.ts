/**
 * Detach (ticket #9), as a function that decides for the commands that end an Attach, and stages
 * its events in their transaction: the Attach module's own commands, and crash recovery (#13),
 * which ends an Attach whose TUI died or never started while the Daemon was down. This is
 * t3code's shape for cross-concern work: the owning decider calls per-concern helpers
 * (`Orchestrator.ts:5904-6075`, commit 73c1866).
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { eventDefinition, newEvent } from "../engine/Event.ts";
import { type Decision, HookPrincipal, type NewEvent, stage } from "../engine/Module.ts";
import type { Continuations } from "../headless/continuations.ts";
import * as Decisions from "../headless/decisions.ts";
import type { Inbox } from "../headless/inbox.ts";
import { cutOpenTurn } from "../headless/TurnLedger.ts";
import { DetachResult, EndedAttach, type HookAttach } from "./operations.ts";

// Attach's events that more than the Attach module emits. Their projectors are the Attach
// module's.
/** The Attach is over: the Thread is Headless again. */
export const AttachEnded = eventDefinition("attach.ended", {
  payload: Schema.Struct({ detail: Schema.String, attach: EndedAttach }),
});
/** The Thread's live Adapter changed: a connection id, or null when none is registered. */
export const AttachAdapter = eventDefinition("attach.adapter", {
  payload: Schema.Struct({ connection: Schema.NullOr(Schema.String) }),
});

const PrincipalJson = Schema.fromJsonString(HookPrincipal);
/** A Hook principal as an attachment row stores it. */
export const encodePrincipal = Schema.encodeSync(PrincipalJson);
const decodePrincipal = Schema.decodeUnknownSync(PrincipalJson);
export const principalOf = (stored: string | null): HookPrincipal | undefined =>
  stored === null ? undefined : decodePrincipal(stored);

/** The Attach as a Mode Hook is told of it. */
export const attachViewOf = (row: Decisions.AttachmentRow): HookAttach => ({
  id: row.attach_id,
  requestedBy: row.requested_by,
  origin: row.origin,
  block: row.block,
});

/** The event that ends `row`'s Attach, saying which Attach it was and who closed it. */
export const attachEnded = (row: Decisions.AttachmentRow, detail: string): NewEvent => {
  const hook = principalOf(row.closing_hook);
  return newEvent(AttachEnded, {
    detail,
    attach: {
      ...attachViewOf(row),
      ran: row.status === "running",
      detachedBy: row.closing_by,
      ...(hook === undefined ? {} : { hook }),
    },
  });
};

type DetachOutcome = (typeof DetachResult.Type)["outcome"];

interface DetachKit {
  readonly decisions: Decisions.Decisions;
  readonly inbox: Inbox;
  readonly continuations: Continuations;
}

type DetachPlan = Extract<Decisions.SettlePlan, { readonly after: "detach" }>;

/**
 * Detach: the TUI is gone (or never started). A TUI that shared the Headless process (Codex)
 * only leaves it, and its deliveries carry on there. Otherwise, releases the Lease, cuts a turn
 * still open, and settles what the TUI's Adapter was handed on the Harness's record (#414,
 * ADR-0017): a Message the TUI never showed goes out again Headless, and one it read does not.
 * The Thread then resumes as `resumeDetached` decides, at once if the TUI was handed nothing,
 * else at the settle's verdict. `afterCrash`: the Daemon ended meanwhile, so deliveries
 * scheduled for the TUI lost their effects and go back to the Inbox too.
 */
export const detach = Effect.fn("detach")(function* (
  kit: DetachKit,
  commandId: string,
  now: number,
  row: Decisions.AttachmentRow,
  detail: string,
  options: {
    readonly afterCrash?: boolean;
    /**
     * Ben stopped the open turn before the TUI closed, as its transcript shows: a `SessionEnd`
     * lost while the Daemon was down would have ended it so (`../claude/turns.ts`).
     */
    readonly benStopped?: boolean;
  } = {},
) {
  const { inbox } = kit;
  const { readModel } = kit.decisions;
  const threadId = row.thread_id;
  // The Attach ends first, so the Inbox and Continuations read the Thread as Headless again,
  // where t3code would fold the pending event over its projection in memory (`Engine.ts`).
  yield* stage([attachEnded(row, detail)]);
  // The TUI was a second client of the Headless process (Codex, ADR-0012), which keeps the
  // Lease, its turn, and its deliveries: only what the TUI never answered goes back to regent.
  if (row.shared === 1) {
    return {
      effects: [
        {
          id: `effect:tui-left:${commandId}`,
          type: Decisions.HEADLESS_TUI_LEFT_EFFECT,
          payload: {},
        },
      ],
      result: { outcome: "shared" satisfies DetachOutcome },
    } satisfies Decision<typeof DetachResult.Type>;
  }
  const lease = yield* readModel.lease(threadId);
  if (lease?.generation === row.attach_id) {
    yield* stage([newEvent(Decisions.LeaseReleased, { generation: row.attach_id, detail })]);
  }
  const requeued =
    options.afterCrash === true
      ? yield* inbox.requeue("recovery", { threadId })
      : { events: [], messageIds: new Set<string>() };
  const open = yield* readModel.openTurn(threadId);
  const benStopped = open !== undefined && options.benStopped === true;
  const plan: DetachPlan = {
    after: "detach",
    generation: row.attach_id,
    ...(open === undefined ? {} : { turnId: open.turn_id }),
    ...(row.cut_turn_id !== null && row.continued === 0
      ? { handoffTurnId: row.cut_turn_id }
      : {}),
    ran: row.status === "running",
    benStopped,
    putBack: [...requeued.messageIds],
    detail,
  };
  const cut = yield* cutOpenTurn(readModel, threadId, benStopped ? "the human stopped it" : detail);
  yield* stage([...requeued.events, ...cut]);
  const handed = (yield* readModel.unsettledDeliveries(threadId)).filter(
    (delivery) => delivery.sent_generation === row.attach_id,
  );
  if (handed.length === 0) {
    return yield* resumeDetached(kit, commandId, now, threadId, plan, {
      requeued: new Set(),
      cutTurnId: undefined,
    });
  }
  // A delivery scheduled behind them waits for the verdict too, so it keeps its order.
  const waiting = yield* inbox.holdScheduled(threadId);
  yield* stage(waiting);
  return {
    effects: [Decisions.settleEffect(commandId, plan)],
    ...(waiting.length === 0
      ? {}
      : {
          cancelUnsettledEffects: {
            effectTypes: [Decisions.HEADLESS_DELIVER_EFFECT, Decisions.HEADLESS_STEER_EFFECT],
            pendingOnly: true,
            reason: "Its Thread's TUI closed, and what the TUI was handed is being settled.",
          },
        }),
    result: { outcome: "settling" satisfies DetachOutcome },
  } satisfies Decision<typeof DetachResult.Type>;
});

/**
 * Resumes a Detached Thread, once what its TUI was handed is settled. By the Turn ledger (#1,
 * "Attach / Detach"): a turn the Detach cut died mid-turn and resumes Headless with a
 * Continuation, unless Ben stopped it, which holds the Inbox (amendment 11 of #1). So does a
 * turn the settle found read but never saw start. Otherwise the Thread is idle and its waiting
 * Messages go out Headless. An idle Thread whose last turn was Ben's and that still serves a
 * Request gets one Continuation to finish it first (`servingContinuation`).
 */
export const resumeDetached = Effect.fn("resumeDetached")(function* (
  kit: DetachKit,
  commandId: string,
  now: number,
  threadId: string,
  plan: DetachPlan,
  settled: {
    readonly requeued: ReadonlySet<string>;
    /** The turn a read delivery started, recorded cut. */
    readonly cutTurnId: string | undefined;
  },
) {
  const { inbox, continuations } = kit;
  if (plan.benStopped) {
    yield* stage(yield* inbox.hold(threadId));
    return {
      result: { outcome: "held" satisfies DetachOutcome },
    } satisfies Decision<typeof DetachResult.Type>;
  }
  // A Continuation this Detach puts back stops no other (#289).
  const holdBack = new Set([...plan.putBack, ...settled.requeued]);
  const cutTurnId = settled.cutTurnId ?? plan.turnId;
  const continued =
    cutTurnId !== undefined
      ? yield* continuations.continuation(
          commandId,
          threadId,
          cutTurnId,
          "The TUI the human had open on this session closed while you were working, so regent resumed you Headless.",
          { holdBack },
        )
      : plan.handoffTurnId !== undefined
        ? yield* continuations.continuation(
            commandId,
            threadId,
            plan.handoffTurnId,
            plan.ran
              ? "regent stopped your turn to hand this session to the human's TUI, which closed before your turn could continue in it, so regent resumed you Headless."
              : "regent stopped your turn to open this session in the human's TUI, but the TUI never started, so regent resumed you Headless.",
            { holdBack },
          )
        : undefined;
  if (continued !== undefined) {
    yield* stage(continued.events);
    return {
      effects: continued.effects,
      result: { outcome: "continued" satisfies DetachOutcome },
    } satisfies Decision<typeof DetachResult.Type>;
  }
  // Ben left it idle mid-Request: one Continuation, ahead of what waits (#44, story 33), or
  // past the crash-loop cap, a stop. A turn the Detach cut was not left idle.
  const serving =
    cutTurnId === undefined
      ? yield* continuations.servingContinuation(commandId, threadId, now)
      : undefined;
  if (serving !== undefined) {
    yield* stage(serving.events);
    return {
      effects: serving.effects,
      result: { outcome: (serving.continued ? "continued" : "held") satisfies DetachOutcome },
    } satisfies Decision<typeof DetachResult.Type>;
  }
  const held = (yield* inbox.holdOf(threadId)) !== undefined;
  // A delivery the TUI never took is still scheduled, and what waited does not wait for it.
  const next = yield* inbox.deliver(commandId, threadId, { despiteUnderWay: true });
  yield* stage(next.events);
  return {
    effects: next.effects,
    result: { outcome: (held ? "held" : "idle") satisfies DetachOutcome },
  } satisfies Decision<typeof DetachResult.Type>;
});
