/**
 * What the headless module's events and read rows look like to the other deciders that commit
 * headless's part of their work: Attach and detach (ticket #9), the Requests module, and the
 * Turn ledger's translators. Routing and delivery of Messages is the inbox's (`./inbox.ts`);
 * continuations are `./continuations.ts`.
 *
 * Every helper reads read models. None writes.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { eventDefinition } from "../engine/Event.ts";
import type { NewEffect } from "../engine/Module.ts";
import * as Row from "../threads/row.ts";
import { PermissionMode } from "../threads/vocabulary.ts";
import { Mentions } from "./mentions.ts";
import * as ReadModel from "./readModel.ts";
import { DeliveryEvidencePayload } from "./reports.ts";
import { TurnFailure } from "./turnFailure.ts";

/**
 * Why a Thread's inbox is held until the user next speaks to it: the user stopped its turn, it hit the
 * crash-loop cap, or `regent stop` or `regent_stop` stopped it (#50), as `inbox_holds` records. A
 * missing directory outside any project (#242) also holds it, unrecorded (`inbox.ts`).
 */
export const InboxHoldReason = Schema.Literals(["human-stopped", "crash-loop", "stopped"]);
export type InboxHoldReason = typeof InboxHoldReason.Type;

/** Why regent continues a Thread by itself. Only `daemon-stop` is planned, and free. */
export const ResumeCause = Schema.Literals(["daemon-crash", "process-exit", "daemon-stop"]);
export type ResumeCause = typeof ResumeCause.Type;

/**
 * What a send did at once (amendment 3 of #1). `steer-requested` and `interrupt-requested` are
 * asks the harness has not answered yet. `held`: the recipient's Wake budget is spent, so the
 * Message waits in its inbox until the user speaks to it (ticket #7). `delayed`: sent with `after`, it
 * waits in the inbox until its time (#388). Changes after that are recorded on the Message as a
 * `MessageOutcome`.
 */
export const SendOutcome = Schema.Literals([
  "woke",
  "queued",
  "held",
  "steer-requested",
  "interrupt-requested",
  "delayed",
]);
export type SendOutcome = typeof SendOutcome.Type;

/**
 * A Message's outcome as it stands. `steered`: the harness read it into the running turn.
 * `interrupted`: the running turn was stopped for it, and it goes out next. A steer that is
 * declined, unread, or late becomes `queued` (amendment 3).
 */
export const MessageOutcome = Schema.Literals([...SendOutcome.literals, "steered", "interrupted"]);
export type MessageOutcome = typeof MessageOutcome.Type;

export const DeliveryKind = Schema.Literals(["prompt", "steer"]);
export type DeliveryKind = typeof DeliveryKind.Type;
export const TurnOrigin = Schema.Literals([
  "human",
  "regent",
  "continuation",
  "subagent",
  "harness",
]);
export type TurnOrigin = typeof TurnOrigin.Type;
const MessageIds = Schema.Array(Schema.String);

// Events. Each carries what its projector (in the headless module) writes.
export const MessageQueued = eventDefinition("message.queued", {
  payload: Schema.Struct({
    messageId: Schema.String,
    sender: Schema.String,
    /** How peek names the sender. */
    senderName: Schema.String,
    body: Schema.String,
    /** What its author selected in `body` (#900). Absent: nothing. */
    mentions: Schema.optionalKey(Mentions),
    /** A send's `DeliveryMode`, or `quiet`. */
    deliveryMode: Schema.String,
    outcome: SendOutcome,
    /** Spends no wake: a planned restart's continuation, a Request's ending, or a quiet one. */
    free: Schema.optionalKey(Schema.Boolean),
    /** The Request it carries (#48). */
    requestId: Schema.optionalKey(Schema.String),
    requestPart: Schema.optionalKey(Schema.Literals(["request", "ending"])),
    /** A delayed Message's time, in epoch milliseconds: it waits until `MessageReleased` (#388). */
    notBefore: Schema.optionalKey(Schema.Number),
  }),
});
/** A delayed Message's time came: it was sent then, with `outcome` (#388). */
export const MessageReleased = eventDefinition("message.released", {
  payload: Schema.Struct({ messageId: Schema.String, outcome: SendOutcome }),
});
/** The Messages will never be delivered (the Requests module fails a Request's waiting ones). */
export const MessageFailed = eventDefinition("message.failed", {
  payload: Schema.Struct({ messageIds: MessageIds, reason: Schema.String }),
});
export const MessageOutcomeChanged = eventDefinition("message.outcome", {
  payload: Schema.Struct({ messageIds: MessageIds, outcome: MessageOutcome }),
});
export const DeliveryScheduled = eventDefinition("delivery.scheduled", {
  payload: Schema.Struct({ deliveryId: Schema.String, messageIds: MessageIds, kind: DeliveryKind }),
});
/**
 * The send (#412): the delivery's prompt is about to be written to the process that holds the
 * lease as `generation`, and from now on it may have been read. Stores the exact text.
 */
export const DeliverySendRecorded = eventDefinition("delivery.send-recorded", {
  payload: Schema.Struct({
    deliveryId: Schema.String,
    messageIds: MessageIds,
    text: Schema.String,
    generation: Schema.String,
    /** It carries a Message settling could not account for (#413). */
    possibleRepeat: Schema.optionalKey(Schema.Boolean),
    /** Where the harness's record stood just before the send (#909). */
    checkpoint: Schema.optionalKey(Schema.String),
  }),
});
/** What the harness showed about a delivery's prompt (#900), which moves no status. */
export const DeliveryEvidenceRecorded = eventDefinition("delivery.evidence-recorded", {
  payload: DeliveryEvidencePayload,
});
/** What a harness's record says of a sent delivery (`HarnessDefinition.DeliveryVerdict`). */
export const DeliveryVerdict = Schema.Literals(["read", "unread", "unknown", "lost"]);
/**
 * A delivery sent to a process that is gone was settled on the harness's record (#413,
 * ADR-0017). An `unknown` one's Messages go again marked as a possible repeat.
 */
export const DeliverySettled = eventDefinition("delivery.settled", {
  payload: Schema.Struct({
    deliveryId: Schema.String,
    messageIds: MessageIds,
    verdict: DeliveryVerdict,
  }),
});
/**
 * The harness answered a sent delivery. `done`: it read it, so its Messages are delivered.
 * Otherwise it accepted it, which changes no status and records when.
 */
export const DeliverySent = eventDefinition("delivery.sent", {
  payload: Schema.Struct({
    deliveryId: Schema.String,
    messageIds: MessageIds,
    done: Schema.Boolean,
  }),
});
export const DeliveryFailed = eventDefinition("delivery.failed", {
  payload: Schema.Struct({
    deliveryId: Schema.String,
    messageIds: MessageIds,
    error: Schema.String,
  }),
});
/** `requeue`: the Messages that go back to the inbox. */
export const DeliveryCancelled = eventDefinition("delivery.cancelled", {
  payload: Schema.Struct({
    deliveryId: Schema.String,
    requeue: MessageIds,
    /** A stop's (#50): only if its effect is still unclaimed, checked in the transaction. */
    unclaimedOnly: Schema.optionalKey(Schema.Boolean),
    /** Its requeued Messages go as a possible repeat (#705). */
    possibleRepeat: Schema.optionalKey(Schema.Boolean),
  }),
});
/** A process holds the Thread's lease: a headless one, or an attach's TUI. */
export const LeaseAcquired = eventDefinition("lease.acquired", {
  payload: Schema.Struct({
    holderKind: Schema.Literals(["headless", "attached"]),
    generation: Schema.String,
    pid: Schema.Number,
    processStart: Schema.String,
    tokenHash: Schema.NullOr(Schema.String),
    /** The `<regent-role>` block the process put in its session's instructions (#849). */
    sessionRole: Schema.optionalKey(Schema.String),
  }),
});
/** The holder of `generation`'s lease is gone. `leftAt`: when it was last seen, if not now. */
export const LeaseReleased = eventDefinition("lease.released", {
  payload: Schema.Struct({
    generation: Schema.String,
    detail: Schema.String,
    leftAt: Schema.optionalKey(Schema.Number),
  }),
});
/** The Thread's session is now `sessionRef`; `previous`, if any, is superseded. */
export const SessionChanged = eventDefinition("session.changed", {
  payload: Schema.Struct({ sessionRef: Schema.String, previous: Schema.NullOr(Schema.String) }),
});
/** The user's word, or a process that opened it, ends the hold on a lost session (#14). */
export const SessionReleased = eventDefinition("session.released", {
  payload: Schema.Struct({ sessionRef: Schema.String }),
});
/** The Thread's Claude session ended for `/clear`: the next `SessionStart` is its new one. */
export const SessionEnding = eventDefinition("session.ending", {
  payload: Schema.Struct({ sessionRef: Schema.String, generation: Schema.String }),
});
/** The SDK's result checked the turn the hooks recorded (`../claude/turns.ts`). */
export const TurnChecked = eventDefinition("turn.checked", {
  payload: Schema.Struct({ turnId: Schema.String }),
});
export const SubagentStarted = eventDefinition("subagent.started", {
  payload: Schema.Struct({ agentId: Schema.String, agentType: Schema.String }),
});
export const SubagentEnded = eventDefinition("subagent.ended", {
  payload: Schema.Struct({ agentId: Schema.String }),
});
/** A turn started. */
export const TurnStartedEvent = eventDefinition("turn.started", {
  payload: Schema.Struct({
    turnId: Schema.String,
    origin: TurnOrigin,
    deliveryId: Schema.NullOr(Schema.String),
    /** Claude's prompt_id. */
    promptId: Schema.optionalKey(Schema.String),
    /**
     * When the turn started, epoch milliseconds, if not when this was recorded: a turn read while
     * its process was gone started at its delivery's send (#693).
     */
    startedAt: Schema.optionalKey(Schema.Number),
  }),
});
/**
 * A turn ended, whatever its outcome. A later end (the result marking a completed turn failed)
 * keeps the first end time and final text.
 */
export const TurnEndedEvent = eventDefinition("turn.ended", {
  payload: Schema.Struct({
    turnId: Schema.String,
    outcome: Schema.Literals(["completed", "interrupted", "failed"]),
    finalText: Schema.optionalKey(Schema.NullOr(Schema.String)),
    finalItemId: Schema.optionalKey(Schema.String),
    detail: Schema.optionalKey(Schema.String),
    /** Why a failed turn failed. A failed turn without one is recorded `unknown`. */
    failure: Schema.optionalKey(TurnFailure),
    /** A Claude Stop hook listed background work that holds a Reply (#48). */
    backgroundPending: Schema.optionalKey(Schema.Boolean),
  }),
});
/**
 * A turn the source read as the user's was not theirs, by the source's later account (a scheduled
 * wakeup or Monitor event in an attached Claude TUI, #10): it becomes the harness's.
 */
export const TurnOriginCorrected = eventDefinition("turn.origin-corrected", {
  payload: Schema.Struct({ turnId: Schema.String, origin: TurnOrigin }),
});
/**
 * A turn the harness's hook joined took the role's instructions (`Inbox.joinPrompt`, #842, #847).
 * `roleDue` reads it; nothing projects it.
 */
export const RoleGiven = eventDefinition("role.given", { payload: Schema.Struct({}) });
/** The user stopped the Thread's turn: its inbox waits until they next speak to it (amendment 11). */
export const InboxHeld = eventDefinition("inbox.held", {
  /** Absent: the user stopped it. */
  payload: Schema.Struct({ reason: Schema.optionalKey(InboxHoldReason) }),
});
export const InboxReleased = eventDefinition("inbox.released", { payload: Schema.Struct({}) });
/**
 * An automatic continuation regent sent. The crash-loop cap counts all but `usage-limit`: a
 * paused account's resume (#421) is free.
 */
export const ContinuationCounted = eventDefinition("continuation.counted", {
  payload: Schema.Struct({
    cause: Schema.Literals([...ResumeCause.literals, "detach", "usage-limit"]),
  }),
});
/**
 * A turn failed at its account's usage limit (#418): the account is paused until `pausedUntil`,
 * epoch milliseconds, and its Threads' inboxes wait. A pause already running is extended, never
 * shortened. Recorded on the Thread whose failure paused it.
 */
export const AccountPaused = eventDefinition("account.paused", {
  payload: Schema.Struct({
    account: Schema.String,
    harness: Schema.String,
    pausedUntil: Schema.Number,
    /** The harness reported the reset time; false for a fallback period. */
    reported: Schema.Boolean,
    /**
     * A fallback pause's place in the account's run of them (#425), counting this one. A
     * reported pause leaves the run as it was.
     */
    fallbackStreak: Schema.optionalKey(Schema.Number),
  }),
});
/** The account's pause lifted: its Threads' inboxes deliver again. */
export const AccountLifted = eventDefinition("account.lifted", {
  payload: Schema.Struct({ account: Schema.String }),
});
/**
 * A turn on the account completed (#425): a pause still running lifts, as its timer would, and
 * the next fallback pause starts again from `usage_limit_fallback_seconds`. Recorded on the
 * Thread whose turn completed.
 */
export const AccountTurnCompleted = eventDefinition("account.turn-completed", {
  payload: Schema.Struct({ account: Schema.String }),
});
/** `regent daemon stop` cut the Thread's turn: the next start continues it, free. */
export const ResumePlanned = eventDefinition("resume.planned", {
  payload: Schema.Struct({ turnId: Schema.NullOr(Schema.String) }),
});
/** The next start took the planned resume. */
export const ResumeTaken = eventDefinition("resume.taken", { payload: Schema.Struct({}) });

const swapTargetFields = {
  harness: Schema.String,
  model: Schema.NullOr(Schema.String),
  effort: Schema.NullOr(Schema.String),
  permissionMode: PermissionMode,
};
/** The harness a Thread changes to, and its settings there (#851). */
const SwapTarget = Schema.Struct(swapTargetFields);
export type SwapTarget = typeof SwapTarget.Type;
/** A swap asked for and not yet made, as `threads.pending_swap` keeps it. */
export const PendingSwap = Schema.Struct({
  to: SwapTarget,
  by: Schema.String,
  /** The Message that asks the outgoing agent for its brief. */
  brief: Schema.optionalKey(Schema.String),
  /** The last turn known to have completed since: Claude's later check may fail one (ADR-0007). */
  completedTurn: Schema.optionalKey(Schema.String),
  /** Why the harness it changed to could not start: this swap returns it. */
  failure: Schema.optionalKey(Schema.String),
});
export type PendingSwap = typeof PendingSwap.Type;
/** What a Thread left, as `threads.swapped_from` keeps it until its new harness completes a turn. */
export const SwapOrigin = Schema.Struct({
  ...swapTargetFields,
  sessionRef: Schema.NullOr(Schema.String),
  leftAt: Schema.NullOr(Schema.Number),
  seed: Schema.NullOr(Schema.String),
  seedReminds: Schema.Boolean,
  /** The brief the new harness's first prompt carries. */
  brief: Schema.optionalKey(Schema.String),
});
export type SwapOrigin = typeof SwapOrigin.Type;
/** The Thread will change harness; its inbox is held until it has. */
export const HarnessSwapAsked = eventDefinition("harness-swap.asked", { payload: PendingSwap });
export const HarnessSwapTurnCompleted = eventDefinition("harness-swap.turn-completed", {
  payload: Schema.Struct({ turnId: Schema.String }),
});
export const HarnessSwapCancelled = eventDefinition("harness-swap.cancelled", {
  payload: Schema.Struct({ reason: Schema.String }),
});
/** The Thread changed harness. `sessionRef`: the session it returns to, if any. */
export const HarnessSwapped = eventDefinition("harness-swap.swapped", {
  payload: Schema.Struct({
    from: Schema.Struct({
      harness: Schema.String,
      model: Schema.NullOr(Schema.String),
      sessionRef: Schema.NullOr(Schema.String),
    }),
    to: SwapTarget,
    by: Schema.String,
    sessionRef: Schema.NullOr(Schema.String),
    leftAt: Schema.NullOr(Schema.Number),
    /** What it can return to; null once it has returned. */
    origin: Schema.NullOr(SwapOrigin),
    failure: Schema.optionalKey(Schema.String),
  }),
});
/** The new harness completed a turn, so the Thread no longer remembers what it left. */
export const HarnessSwapProven = eventDefinition("harness-swap.proven", {
  payload: Schema.Struct({}),
});
/**
 * What the Thread's next prompt opens with, replacing any seed; null clears it. `reminds`: the
 * context reminder of that moment follows it.
 */
export const ThreadSeeded = eventDefinition("thread.seeded", {
  payload: Schema.Struct({ text: Schema.NullOr(Schema.String), reminds: Schema.Boolean }),
});

/** The headless process has exited for an attach: the yield reports it to the attach module. */
export const ATTACH_HANDED_OFF = "attach.handed-off";
/**
 * A shared attach (Codex, ADR-0012): the headless process runs, and serves the TUI at its
 * endpoint. The serve effect reports it to the attach module.
 */
export const ATTACH_SERVED = "attach.served";
/** An attach is given up before its TUI ran, or after it was seen gone: it detaches. */
export const ATTACH_ABORT = "attach.abort";
/** Starts the Thread's headless process if none runs, for a TUI to join (Codex, #60). */
export const HEADLESS_SERVE_EFFECT = "headless.serve";
/** The TUI that shared the Thread's headless process left it (Codex, #60). */
export const HEADLESS_TUI_LEFT_EFFECT = "headless.tui-left";

/**
 * Settles what a gone process was sent (#413, ADR-0017). Replay-safe: a settle a crash cut runs
 * again after the restart.
 */
export const SETTLE_EFFECT = "headless.settle";
/**
 * What a settle's verdict does next, as the exit, recovery, or detach that started it planned
 * (#413, #414).
 */
export const SettlePlan = Schema.Union([
  Schema.Struct({
    after: Schema.Literal("exit"),
    /** Regent stopped the process, so nothing is continued. */
    stoppedBy: Schema.optionalKey(Schema.Literal("regent")),
    /** The turn the exit cut. */
    turnId: Schema.optionalKey(Schema.String),
    why: Schema.String,
    detail: Schema.String,
  }),
  Schema.Struct({
    after: Schema.Literal("recovery"),
    /** A planned stop's: its continuation is free. */
    planned: Schema.Boolean,
    turnId: Schema.optionalKey(Schema.String),
    why: Schema.String,
    detail: Schema.String,
    /** Messages recovery put back, which go again with the settled ones. */
    resend: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    after: Schema.Literal("detach"),
    /** The TUI's lease generation: only what it was handed is settled, as attached. */
    generation: Schema.String,
    /** The turn open when the TUI closed, which the detach cut. */
    turnId: Schema.optionalKey(Schema.String),
    /** The turn the attach cut to hand the session over, not yet continued. */
    handoffTurnId: Schema.optionalKey(Schema.String),
    /** The TUI ran, as opposed to an attach that never opened it. */
    ran: Schema.Boolean,
    /** The user stopped the open turn: their stop holds the inbox. */
    humanStopped: Schema.Boolean,
    /** Messages the detach put back, which a continuation it plans does not wait behind. */
    putBack: Schema.Array(Schema.String),
    detail: Schema.String,
  }),
  Schema.Struct({
    /**
     * The TUI still runs, and was handed these deliveries, which no turn of its took (#560): a
     * crash cut their push, or no report of the turn that read them reached regent. The Thread
     * stays attached, and its verdict sends what waits through the TUI's adapter.
     */
    after: Schema.Literal("attached"),
    /** The TUI's lease generation. */
    generation: Schema.String,
    deliveryIds: Schema.Array(Schema.String),
    detail: Schema.String,
  }),
]);
export type SettlePlan = typeof SettlePlan.Type;
/**
 * Whether a TUI whose lease was `generation` was handed `delivery`, or may have been: one sent
 * before regent recorded generations settles as unknown with it.
 */
export const handedTo = (
  generation: string,
  delivery: Pick<ReadModel.DeliveryRow, "sent_generation">,
): boolean => delivery.sent_generation === null || delivery.sent_generation === generation;
export const settleEffect = (commandId: string, plan: SettlePlan): NewEffect => ({
  id: `effect:settle:${commandId}`,
  type: SETTLE_EFFECT,
  payload: { plan },
});

export const HEADLESS_DELIVER_EFFECT = "headless.deliver";
export const HEADLESS_STEER_EFFECT = "headless.steer";
export const HEADLESS_INTERRUPT_EFFECT = "headless.interrupt";
/** A delayed Message's timer (#388): due at its time, it sends the Message. */
export const HEADLESS_RELEASE_EFFECT = "headless.release";

/**
 * Changes a Thread's harness to the one its pending swap names (`./harnessSwap.ts`, #851).
 * Replay-safe: it reads the pending swap again, and does nothing without one.
 */
export const HEADLESS_SWAP_EFFECT = "headless.swap";
export const swapEffect = (key: string | number): NewEffect => ({
  id: `effect:swap:${key}`,
  type: HEADLESS_SWAP_EFFECT,
  payload: {},
});
/** How the id of the Message that asks an outgoing agent for its brief starts. */
export const BRIEF_MESSAGE = "swap-brief:";

/** The sender of a continuation: regent itself, neither the user nor a Thread. */
export const REGENT_SENDER = "regent";

export const make = (sql: SqlClient.SqlClient) => {
  const readModel = ReadModel.make(sql);

  const threadById = (threadId: string) => Row.readThread(sql, threadId);

  /**
   * Whether the Thread's role block is still due: until a delivery that carried it reached the
   * Thread, or a turn the hook joined took it (#842). A push to an attached TUI carries none, so
   * its turn's lost hook answer leaves the block due (#847). A send that predates `sent_text`
   * counts as carrying it.
   */
  const roleDue = (threadId: string) =>
    sql`
      SELECT 1 FROM messages m LEFT JOIN deliveries d ON d.delivery_id = m.delivery_id
      WHERE m.thread_id = ${threadId} AND m.status = 'delivered'
        AND (d.sent_text IS NULL OR instr(d.sent_text, '<regent-role ') > 0)
      UNION ALL
      SELECT 1 FROM events WHERE thread_id = ${threadId} AND event_type = ${RoleGiven.name}
      LIMIT 1
    `.pipe(Effect.map((rows) => rows.length === 0));

  return { readModel, threadById, roleDue };
};

export type Decisions = ReturnType<typeof make>;
