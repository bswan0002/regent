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
import type { RequestedBy } from "../attach/operations.ts";
import { eventDefinition } from "../engine/Event.ts";
import type { NewEffect } from "../engine/Module.ts";
import type { HarnessName } from "../harness/HarnessDefinition.ts";
import * as ReadModel from "./readModel.ts";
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
  }),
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

/** The sender of a continuation: regent itself, neither the user nor a Thread. */
export const REGENT_SENDER = "regent";

export interface ThreadRow {
  readonly thread_id: string;
  readonly project: string;
  readonly name: string;
  readonly harness: HarnessName;
  readonly model: string | null;
  /** Where the Thread runs: its workspace, or the directory of one outside any project. */
  readonly cwd: string;
  readonly session_ref: string | null;
  readonly archived_at: number | null;
  /** When it was settled (#511); null while it is in play. */
  readonly settled_at: number | null;
  readonly session_ending: string | null;
  readonly session_ending_generation: string | null;
  readonly session_held: string | null;
  readonly session_released: string | null;
  readonly session_seed: string | null;
  /** What the next delivered prompt opens with: who stopped the Thread, and why (#50). */
  readonly pending_note: string | null;
  /** When regent's lease on the current session was last released. */
  readonly session_left_at: number | null;
  /** The role the Thread was created from; null before roles (#47). */
  readonly role: string | null;
  readonly role_instructions: string | null;
  /** The role's layout command, a JSON argv, which attach runs instead of the project's. */
  readonly layout: string | null;
}

/** An attach in progress or in place (ticket #9). The row goes when the Thread detaches. */
export interface AttachmentRow {
  readonly thread_id: string;
  readonly attach_id: string;
  /**
   * `handoff`: the headless process is being stopped. `opening`: the layout is opening the TUI.
   * `running`: the attached-run wrapper started the TUI.
   */
  readonly status: "handoff" | "opening" | "running";
  /** The turn attach cut off, which the adapter continues once it connects. */
  readonly cut_turn_id: string | null;
  readonly continued: number;
  /** The Rex block the TUI runs in, once the wrapper reports it. */
  readonly block: string | null;
  /** The live adapter's connection id, while one is registered. */
  readonly adapter: string | null;
  readonly created_at: number;
  /**
   * 1: the TUI joins the running headless process (Codex, ADR-0012). The Thread stays headless
   * for delivery and its lease, so `attachment` leaves such a row out; `anyAttachment` has it.
   */
  readonly shared: number;
  /**
   * 1: asked while the Thread's headless start was pending, so it hands off once that start has
   * made the session (#363). Until then the Thread stays headless, so `attachment` leaves it out.
   */
  readonly awaiting_session: number;
  /** A shared attach's endpoint, once the headless process serves it. */
  readonly endpoint: string | null;
  /** A shared attach's wrapper token hash, and its TUI's pid and start time. */
  readonly token_hash: string | null;
  readonly pid: number | null;
  readonly process_start: string | null;
  readonly requested_by: RequestedBy;
  /** The Rex block the attach was asked from. */
  readonly origin: string | null;
  readonly focus: number;
  /** 1: `regent attach --here` runs the TUI, so no layout opens. */
  readonly here: number;
  /** The hook that asked for the attach, as a JSON principal, so its depth carries on. */
  readonly hook: string | null;
  /** Who asked `regent detach` to close the TUI, once one has. */
  readonly closing_by: RequestedBy | null;
  /** The hook that asked to close it, as a JSON principal. */
  readonly closing_hook: string | null;
  /**
   * Why the layout failed while the headless process was still being stopped (#501): the
   * handoff's end fails the attach with it.
   */
  readonly layout_failed: string | null;
  /** 1: the layout ran to its end, so its pane is open (#534). */
  readonly layout_opened: number;
}

export const make = (sql: SqlClient.SqlClient) => {
  const readModel = ReadModel.make(sql);

  const threadById = (threadId: string) =>
    sql<ThreadRow>`
        SELECT thread_id, project, name, harness, model, cwd, session_ref, archived_at, settled_at,
          session_ending, session_ending_generation, session_held, session_released, session_seed,
          session_left_at, role, role_instructions, layout, pending_note
        FROM threads WHERE thread_id = ${threadId}
      `.pipe(Effect.map((rows) => rows[0]));

  /**
   * The Thread's attach that took its session from headless. A shared one (Codex), or one still
   * waiting for the headless start to make the session, leaves the Thread headless, so it is not
   * here.
   */
  const attachment = (threadId: string) =>
    sql<AttachmentRow>`
      SELECT * FROM attachments
      WHERE thread_id = ${threadId} AND shared = 0 AND awaiting_session = 0
    `.pipe(Effect.map((rows) => rows[0]));

  /** The Thread's attach, shared or not. */
  const anyAttachment = (threadId: string) =>
    sql<AttachmentRow>`SELECT * FROM attachments WHERE thread_id = ${threadId}`.pipe(
      Effect.map((rows) => rows[0]),
    );

  /** Whether any Message has reached the Thread yet: until one has, its role block is still due. */
  const anyDelivered = (threadId: string) =>
    sql`
      SELECT 1 FROM messages WHERE thread_id = ${threadId} AND status = 'delivered' LIMIT 1
    `.pipe(Effect.map((rows) => rows.length > 0));

  return { readModel, threadById, attachment, anyAttachment, anyDelivered };
};

export type Decisions = ReturnType<typeof make>;
