/**
 * Detach (ticket #9), as a function that decides for the commands that end an attach, and stages
 * its events in their transaction: the attach module's own commands, and crash recovery (#13),
 * which ends an attach whose TUI died or never started while the daemon was down. This is
 * t3code's shape for cross-concern work: the owning decider calls per-concern helpers
 * (`Orchestrator.ts:5904-6075`, commit 73c1866).
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { eventDefinition, newEvent } from "../engine/Event.ts";
import { type Decision, stage } from "../engine/Module.ts";
import type { Continuations } from "../headless/continuations.ts";
import * as Decisions from "../headless/decisions.ts";
import type { DeliveryMoves } from "../headless/deliveryTransitions.ts";
import type { Inbox } from "../headless/inbox.ts";
import { cutOpenTurn } from "../headless/TurnLedger.ts";
import { isLive } from "../threads/row.ts";
import { attachEnded } from "./events.ts";
import type { DetachResult } from "./operations.ts";
import type * as Phase from "./phase.ts";

/** The Thread's live adapter changed: a connection id, or null when none is registered. */
export const AttachAdapter = eventDefinition("attach.adapter", {
  payload: Schema.Struct({ connection: Schema.NullOr(Schema.String) }),
});

type DetachOutcome = (typeof DetachResult.Type)["outcome"];

interface DetachKit {
  readonly decisions: Decisions.Decisions;
  readonly inbox: Inbox;
  readonly continuations: Continuations;
  readonly phases: Phase.AttachPhases;
}

type DetachPlan = Extract<Decisions.SettlePlan, { readonly after: "detach" }>;

/**
 * Detach: the TUI is gone (or never started). A Codex TUI only leaves the headless process it
 * shared, which keeps its deliveries. Otherwise releases the lease, cuts an open turn, and settles
 * what the TUI's adapter was handed (#414, ADR-0017); `resumeDetached` runs at the verdict, or at
 * once if it was handed nothing. `afterCrash`: deliveries scheduled for the TUI lost their effects.
 */
export const detach = Effect.fn("detach")(function* (
  kit: DetachKit & { readonly moves: DeliveryMoves },
  commandId: string,
  now: number,
  attach: Phase.AttachSnapshot,
  detail: string,
  options: {
    readonly afterCrash?: boolean;
    /**
     * The user stopped the open turn before the TUI closed, as its transcript shows: a `SessionEnd`
     * lost while the daemon was down would have ended it so (`../claude/turns.ts`).
     */
    readonly humanStopped?: boolean;
    /** The turn the handoff cut, when it ends before its row records the cut (`attach.opening`). */
    readonly cutTurnId?: string | null;
  } = {},
) {
  const { moves } = kit;
  const { readModel } = kit.decisions;
  const row = attach.attachRow;
  const threadId = row.thread_id;
  // The attach ends first, so the inbox and continuations read the Thread as headless again,
  // where t3code would fold the pending event over its projection in memory (`Engine.ts`).
  yield* stage([attachEnded(row, detail)]);
  // The TUI was a second client of the headless process (Codex, ADR-0012), which keeps the
  // lease, its turn, and its deliveries: only what the TUI never answered goes back to regent.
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
      ? yield* moves.move("recovery", { threadId })
      : { events: [], messageIds: new Set<string>() };
  const open = yield* readModel.openTurn(threadId);
  const humanStopped = open !== undefined && options.humanStopped === true;
  const handoffTurnId = options.cutTurnId === undefined ? row.cut_turn_id : options.cutTurnId;
  const plan: DetachPlan = {
    after: "detach",
    generation: row.attach_id,
    ...(open === undefined ? {} : { turnId: open.turn_id }),
    ...(handoffTurnId !== null && row.continued === 0 ? { handoffTurnId } : {}),
    ran: row.status === "running",
    humanStopped,
    putBack: [...requeued.messageIds],
    detail,
  };
  const cut = yield* cutOpenTurn(
    readModel,
    threadId,
    humanStopped ? "the human stopped it" : detail,
  );
  yield* stage([...requeued.events, ...cut]);
  const handed = (yield* readModel.unsettledDeliveries(threadId)).filter((delivery) =>
    Decisions.handedTo(row.attach_id, delivery),
  );
  if (handed.length === 0) {
    return yield* resumeDetached(kit, commandId, now, threadId, plan, {
      requeued: new Set(),
      cutTurnId: undefined,
    });
  }
  // A delivery scheduled behind them waits for the verdict too, so it keeps its order.
  const waiting = (yield* moves.move("settling", { threadId }, { unclaimedOnly: true })).events;
  yield* stage(waiting);
  return {
    effects: [Decisions.settleEffect(commandId, plan)],
    ...(waiting.length === 0
      ? {}
      : {
          cancelPendingEffects: {
            effectTypes: [Decisions.HEADLESS_DELIVER_EFFECT, Decisions.HEADLESS_STEER_EFFECT],
            pendingOnly: true,
            reason: "Its Thread's TUI closed, and what the TUI was handed is being settled.",
          },
        }),
    result: { outcome: "settling" satisfies DetachOutcome },
  } satisfies Decision<typeof DetachResult.Type>;
});

/**
 * Resumes a detached Thread by the Turn ledger (#1, "attach / detach"): a cut turn gets a
 * continuation unless the user stopped it (amendment 11 of #1), an idle Thread still serving a Request
 * gets one to finish it (`servingContinuation`), and otherwise what waits goes out headless.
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
  // Attached again before the verdict: the new attach's TUI has the session.
  if ((yield* kit.phases.snapshot(threadId)) !== undefined) return {};
  // Archived while its TUI was open: a failed workspace closed it (#651). Nothing goes back to
  // headless, as the archive ended its Requests and Messages.
  const thread = yield* kit.decisions.threadById(threadId);
  if (!isLive(thread)) {
    return {
      result: { outcome: "idle" satisfies DetachOutcome },
    } satisfies Decision<typeof DetachResult.Type>;
  }
  if (plan.humanStopped) {
    yield* stage(yield* inbox.hold(threadId));
    return {
      result: { outcome: "held" satisfies DetachOutcome },
    } satisfies Decision<typeof DetachResult.Type>;
  }
  // A continuation this detach puts back stops no other (#289).
  const holdBack = new Set([...plan.putBack, ...settled.requeued]);
  // A turn opened since the cut takes its place (#693): only a late verdict finds one, as the
  // detach cut its own first. No turn is continued, and what waits goes at that turn's end (#635).
  const turnOpen = (yield* kit.decisions.readModel.openTurn(threadId)) !== undefined;
  const cutTurnId = settled.cutTurnId ?? plan.turnId;
  const continued = turnOpen
    ? undefined
    : cutTurnId !== undefined
      ? yield* continuations.continuation(
          commandId,
          threadId,
          cutTurnId,
          "The TUI the human had open on this session closed while you were working, so Regent resumed you headless.",
          { holdBack },
        )
      : plan.handoffTurnId !== undefined
        ? yield* continuations.continuation(
            commandId,
            threadId,
            plan.handoffTurnId,
            plan.ran
              ? "Regent stopped your turn to hand this session to the human's TUI, which closed before your turn could continue in it, so Regent resumed you headless."
              : "Regent stopped your turn to open this session in the human's TUI, but the TUI never started, so Regent resumed you headless.",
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
  // The user left it idle mid-Request: one continuation, ahead of what waits (#44, story 33), or
  // past the crash-loop cap, a stop. A turn the detach cut was not left idle.
  const serving =
    !turnOpen && cutTurnId === undefined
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
  const next = yield* inbox.deliver(commandId, threadId, { cause: "detached" });
  yield* stage(next.events);
  return {
    effects: next.effects,
    result: { outcome: (held ? "held" : "idle") satisfies DetachOutcome },
  } satisfies Decision<typeof DetachResult.Type>;
});
