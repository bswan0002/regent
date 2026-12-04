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
import { type Decision, HookPrincipal, type NewEvent, stage } from "../engine/Module.ts";
import type { Continuations } from "../headless/continuations.ts";
import * as Decisions from "../headless/decisions.ts";
import type { Inbox } from "../headless/inbox.ts";
import { cutOpenTurn } from "../headless/TurnLedger.ts";
import { DetachResult, EndedAttach, type HookAttach, RequestedBy } from "./operations.ts";

// Attach's events that more than the attach module emits. Their projectors are the attach
// module's.
/** The attach is over: the Thread is headless again. */
export const AttachEnded = eventDefinition("attach.ended", {
  payload: Schema.Struct({ detail: Schema.String, attach: EndedAttach }),
});
/** `regent detach`, or an archive (#513), asked the wrapper to close the TUI. */
export const AttachClosing = eventDefinition("attach.closing", {
  payload: Schema.Struct({ requestedBy: RequestedBy, hook: Schema.optionalKey(HookPrincipal) }),
});
/**
 * Asks the wrapper to close the TUI, for `regent detach` and an archive (#513). An attach already
 * closing is left be, so asking again changes nothing (ADR-0015).
 */
export const closeTui = (
  row: { readonly closing_by: RequestedBy | null },
  requestedBy: RequestedBy,
  hook: HookPrincipal | undefined,
): ReadonlyArray<NewEvent> =>
  row.closing_by !== null
    ? []
    : [newEvent(AttachClosing, { requestedBy, ...(hook === undefined ? {} : { hook }) })];
/** The Thread's live adapter changed: a connection id, or null when none is registered. */
export const AttachAdapter = eventDefinition("attach.adapter", {
  payload: Schema.Struct({ connection: Schema.NullOr(Schema.String) }),
});

const PrincipalJson = Schema.fromJsonString(HookPrincipal);
/** A hook principal as an attachment row stores it. */
export const encodePrincipal = Schema.encodeSync(PrincipalJson);
const decodePrincipal = Schema.decodeUnknownSync(PrincipalJson);
export const principalOf = (stored: string | null): HookPrincipal | undefined =>
  stored === null ? undefined : decodePrincipal(stored);

/** The attach as a mode hook is told of it. */
export const attachViewOf = (row: Decisions.AttachmentRow): HookAttach => ({
  id: row.attach_id,
  requestedBy: row.requested_by,
  origin: row.origin,
  block: row.block,
});

/** The event that ends `row`'s attach, saying which attach it was and who closed it. */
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

/**
 * Ends an attach still waiting for its Thread's workspace (#581), for a detach or an archive: it
 * has no TUI to close yet. It reads as closed by `requestedBy`, as a closed TUI's end does.
 */
export const endWaiting = (
  row: Decisions.AttachmentRow,
  requestedBy: RequestedBy,
  hook: HookPrincipal | undefined,
  detail: string,
): NewEvent =>
  attachEnded(
    {
      ...row,
      closing_by: row.closing_by ?? requestedBy,
      closing_hook: row.closing_hook ?? (hook === undefined ? null : encodePrincipal(hook)),
    },
    detail,
  );

type DetachOutcome = (typeof DetachResult.Type)["outcome"];

interface DetachKit {
  readonly decisions: Decisions.Decisions;
  readonly inbox: Inbox;
  readonly continuations: Continuations;
}

type DetachPlan = Extract<Decisions.SettlePlan, { readonly after: "detach" }>;

/**
 * Detach: the TUI is gone (or never started). A Codex TUI only leaves the headless process it
 * shared, which keeps its deliveries. Otherwise releases the lease, cuts an open turn, and settles
 * what the TUI's adapter was handed (#414, ADR-0017); `resumeDetached` runs at the verdict, or at
 * once if it was handed nothing. `afterCrash`: deliveries scheduled for the TUI lost their effects.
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
     * The user stopped the open turn before the TUI closed, as its transcript shows: a `SessionEnd`
     * lost while the daemon was down would have ended it so (`../claude/turns.ts`).
     */
    readonly humanStopped?: boolean;
  } = {},
) {
  const { inbox } = kit;
  const { readModel } = kit.decisions;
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
      ? yield* inbox.requeue("recovery", { threadId })
      : { events: [], messageIds: new Set<string>() };
  const open = yield* readModel.openTurn(threadId);
  const humanStopped = open !== undefined && options.humanStopped === true;
  const plan: DetachPlan = {
    after: "detach",
    generation: row.attach_id,
    ...(open === undefined ? {} : { turnId: open.turn_id }),
    ...(row.cut_turn_id !== null && row.continued === 0 ? { handoffTurnId: row.cut_turn_id } : {}),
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
  if ((yield* kit.decisions.anyAttachment(threadId)) !== undefined) return {};
  if (plan.humanStopped) {
    yield* stage(yield* inbox.hold(threadId));
    return {
      result: { outcome: "held" satisfies DetachOutcome },
    } satisfies Decision<typeof DetachResult.Type>;
  }
  // A continuation this detach puts back stops no other (#289).
  const holdBack = new Set([...plan.putBack, ...settled.requeued]);
  const cutTurnId = settled.cutTurnId ?? plan.turnId;
  const continued =
    cutTurnId !== undefined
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
