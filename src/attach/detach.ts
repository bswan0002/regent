/**
 * Detach (ticket #9), as a helper the deciders that end an Attach call and commit in their own
 * transaction: the Attach module's own commands, and crash recovery (#13), which ends an Attach
 * whose TUI died or never started while the Daemon was down. This is t3code's shape for
 * cross-concern work: the owning decider calls per-concern helpers (`Orchestrator.ts:5904-6075`,
 * commit 73c1866).
 *
 * Reads read models and returns events and effects. Never writes.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { type Decision, HookPrincipal, type NewEvent } from "../engine/Module.ts";
import type { Continuations } from "../headless/continuations.ts";
import * as Decisions from "../headless/decisions.ts";
import type { Inbox } from "../headless/inbox.ts";
import { cutOpenTurn } from "../headless/TurnLedger.ts";
import type { EndedAttach, HookAttach } from "./operations.ts";

// Attach's events that more than the Attach module emits. Their projectors are the Attach
// module's.
/** The Attach is over: the Thread is Headless again. */
export const ATTACH_ENDED = "attach.ended";
/** The Thread's live Adapter changed: a connection id, or null when none is registered. */
export const ATTACH_ADAPTER = "attach.adapter";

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
  return {
    type: ATTACH_ENDED,
    payload: {
      detail,
      attach: {
        ...attachViewOf(row),
        ran: row.status === "running",
        detachedBy: row.closing_by,
        ...(hook === undefined ? {} : { hook }),
      } satisfies EndedAttach,
    },
  };
};

/**
 * How a Detach went, for the wrapper's last words and the tests. `shared`: the TUI left the
 * Headless process it shared (Codex), which runs on.
 */
export const DetachResult = Schema.Struct({
  outcome: Schema.Literals(["continued", "idle", "held", "shared"]),
});
type DetachOutcome = (typeof DetachResult.Type)["outcome"];

/**
 * Detach: the TUI is gone (or never started). A TUI that shared the Headless process (Codex)
 * only leaves it. Otherwise, releases the Lease and decides by the Turn
 * ledger (#1, "Attach / Detach"): a turn still open died mid-turn and resumes Headless with a
 * Continuation; otherwise the Thread is idle and its waiting Messages go out Headless, unless
 * Ben stopped its last turn. An idle Thread whose last turn was Ben's and that still serves a
 * Request gets one Continuation to finish it first (`servingContinuation`). `afterCrash`: the Daemon ended meanwhile, so deliveries scheduled
 * for the TUI lost their effects and go back to the Inbox too.
 */
export const detach = Effect.fn("detach")(function* (
  kit: {
    readonly decisions: Decisions.Decisions;
    readonly inbox: Inbox;
    readonly continuations: Continuations;
  },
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
  const { inbox, continuations } = kit;
  const { readModel } = kit.decisions;
  const threadId = row.thread_id;
  const events: Array<NewEvent> = [attachEnded(row, detail)];
  // The TUI was a second client of the Headless process (Codex, ADR-0012), which keeps the
  // Lease, its turn, and its deliveries: only what the TUI never answered goes back to regent.
  if (row.shared === 1) {
    return {
      events,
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
    events.push({
      type: Decisions.LEASE_RELEASED,
      payload: { generation: row.attach_id, detail },
    });
  }
  const requeued = yield* inbox.requeue({
    threadId,
    status: options.afterCrash === true ? "unfinished" : "sent",
  });
  events.push(...requeued.events);
  const open = yield* readModel.openTurn(threadId);
  if (open !== undefined && options.benStopped === true) {
    // Ben's stop holds the Inbox (amendment 11 of #1), so nothing goes out.
    return {
      events: [
        ...events,
        ...(yield* cutOpenTurn(readModel, threadId, "the human stopped it")),
        ...(yield* inbox.hold(threadId)),
      ],
      result: { outcome: "held" satisfies DetachOutcome },
    } satisfies Decision<typeof DetachResult.Type>;
  }
  const continued =
    open !== undefined
      ? yield* continuations.continuation(
          commandId,
          threadId,
          open.turn_id,
          "The TUI the human had open on this session closed while you were working, so regent resumed you Headless.",
          { attach: "headless" },
        )
      : row.cut_turn_id !== null && row.continued === 0
        ? yield* continuations.continuation(
            commandId,
            threadId,
            row.cut_turn_id,
            row.status === "running"
              ? "regent stopped your turn to hand this session to the human's TUI, which closed before your turn could continue in it, so regent resumed you Headless."
              : "regent stopped your turn to open this session in the human's TUI, but the TUI never started, so regent resumed you Headless.",
            { attach: "headless" },
          )
        : undefined;
  events.push(...(yield* cutOpenTurn(readModel, threadId, detail)));
  if (continued !== undefined) {
    return {
      events: [...events, ...continued.events],
      effects: continued.effects,
      result: { outcome: "continued" satisfies DetachOutcome },
    } satisfies Decision<typeof DetachResult.Type>;
  }
  // Ben left it idle mid-Request: one Continuation, ahead of what waits (#44, story 33), or
  // past the crash-loop cap, a stop.
  const serving = yield* continuations.servingContinuation(commandId, threadId, now);
  if (serving !== undefined) {
    return {
      events: [...events, ...serving.events],
      effects: serving.effects,
      result: { outcome: (serving.continued ? "continued" : "held") satisfies DetachOutcome },
    } satisfies Decision<typeof DetachResult.Type>;
  }
  const held = (yield* inbox.holdOf(threadId)) !== undefined;
  const next = yield* inbox.deliver(commandId, threadId, {
    finishing: "unchecked",
    requeued,
    attach: "headless",
  });
  return {
    events: [...events, ...next.events],
    effects: next.effects,
    result: { outcome: (held ? "held" : "idle") satisfies DetachOutcome },
  } satisfies Decision<typeof DetachResult.Type>;
});
