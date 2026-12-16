/**
 * The headless module's operations that clients call (`engine/Operation.ts`): sending a Message,
 * resetting a Wake budget, peek, an attached adapter's reports, and `regent doctor`'s check and
 * fix of stuck deliveries. The send payload is built
 * here once (`messagePayload`), so the CLI and the agent tools cannot drift.
 */
import * as Schema from "effect/Schema";
import { AgentCredentials } from "../adapters/agentIdentity.ts";
import { Dropped } from "../engine/boundedFeed.ts";
import { commandOperation, queryOperation, streamOperation } from "../engine/Operation.ts";
import { type Mention, Mentions } from "./mentions.ts";
import { FailureView } from "./turnFailure.ts";

export const MESSAGE_SEND = "message.send";
/** `regent budget --reset`: the user resets a Thread's Wake budget (ticket #7). */
export const WAKE_BUDGET_RESET = "wake.budget.reset";
export const THREAD_PEEK = "thread.peek";

export const DeliveryMode = Schema.Literals(["queue", "steer", "interrupt"]);
export type DeliveryMode = typeof DeliveryMode.Type;
export const isDeliveryMode = Schema.is(DeliveryMode);

/**
 * The delivery mode of a quiet Message, which only regent composes (#227): it never starts a
 * turn, and goes with the Thread's next one. No sender asks for it, so it is no `DeliveryMode`.
 */
export const QUIET_MODE = "quiet";

export const isQuiet = (message: { readonly requested_mode?: string | null }) =>
  message.requested_mode === QUIET_MODE;

/**
 * What a text joined to a turn gives (`Inbox.joinOffer`): the role block, a replacement
 * session's seed, and the quiet Messages it carries. An adapter that confirms hands it back once
 * its harness holds the text, and only then does it count as given (#846).
 */
export const JoinTaken = Schema.Struct({
  role: Schema.Boolean,
  seed: Schema.Boolean,
  messageIds: Schema.Array(Schema.String),
});
export type JoinTaken = typeof JoinTaken.Type;

/** `waiting`: idle with open outgoing Requests (tasks or questions), whose Replies wake it. */
export const TurnState = Schema.Literals([
  "idle",
  "waiting",
  "working",
  "cut-off",
  "blocked-on-approval",
]);

/** `delayed`: sent with `after`, it waits in the inbox until its time (#388). */
const SendOutcome = Schema.Literals([
  "woke",
  "queued",
  "held",
  "steer-requested",
  "interrupt-requested",
  "delayed",
]);

const AFTER_PATTERN = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/u;
const AFTER_UNIT_MS = [86_400_000, 3_600_000, 60_000, 1_000];

/**
 * A send's `--after` (#388) in milliseconds: whole days, hours, minutes and seconds, largest
 * first, such as `30m`, `2h` or `1h30m`. Undefined for anything else, or no time at all.
 */
export const parseAfter = (text: string): number | undefined => {
  const parts = AFTER_PATTERN.exec(text)?.slice(1);
  const ms = (parts ?? []).reduce(
    (total, amount, unit) => total + Number(amount ?? 0) * AFTER_UNIT_MS[unit]!,
    0,
  );
  return ms > 0 ? ms : undefined;
};

const SendPayload = Schema.Struct({
  body: Schema.String.check(Schema.isNonEmpty()),
  /** What the author selected in `body`. Text alone never makes one. */
  mentions: Schema.optionalKey(Mentions),
  deliveryMode: Schema.optionalKey(DeliveryMode),
  afterMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  /** An agent sender's credentials. Absent, the sender is `human`. */
  from: Schema.optionalKey(AgentCredentials),
});

/** A send's payload, as the CLI and the agent tools build it. */
export const messagePayload = (input: {
  readonly body: string;
  readonly mentions?: ReadonlyArray<Mention> | undefined;
  readonly mode?: DeliveryMode | undefined;
  readonly afterMs?: number | undefined;
  readonly from?: AgentCredentials | undefined;
}): typeof SendPayload.Encoded => ({
  body: input.body,
  ...(input.mentions === undefined || input.mentions.length === 0
    ? {}
    : { mentions: input.mentions }),
  ...(input.mode === undefined ? {} : { deliveryMode: input.mode }),
  ...(input.afterMs === undefined ? {} : { afterMs: input.afterMs }),
  ...(input.from === undefined ? {} : { from: input.from }),
});

export const SendResult = Schema.Struct({
  messageId: Schema.String,
  outcome: SendOutcome,
  /** Why the requested delivery mode fell back to `queue`, when it did (story 73 of #1). */
  fallback: Schema.optionalKey(Schema.String),
  /** A `delayed` Message's time, as ISO 8601. */
  dueAt: Schema.optionalKey(Schema.String),
});
export type SendResult = typeof SendResult.Type;

export const MessageSend = commandOperation(MESSAGE_SEND, {
  payload: SendPayload,
  result: SendResult,
});

const BudgetResetResult = Schema.Struct({
  /** Wakes left now: the full budget. */
  left: Schema.Number,
  /** How many held Messages the reset released. */
  released: Schema.Number,
});
export type BudgetResetResult = typeof BudgetResetResult.Type;

/** Resets a Thread's Wake budget: the user's or any agent's (ADR-0020). A hook may not lift it. */
export const WakeBudgetReset = commandOperation(WAKE_BUDGET_RESET, {
  payload: Schema.Struct({
    /** An agent's credentials, when an agent resets it: the reset records its Thread (#765). */
    from: Schema.optionalKey(AgentCredentials),
  }),
  result: BudgetResetResult,
  hookForbidden: true,
});

/** `regent doctor` (#560): the attached Threads with a delivery stuck as sent. */
export const DELIVERIES_STUCK = "deliveries.stuck";
/** `regent doctor --fix` (#560): settles a Thread's stuck deliveries from its transcript. */
export const DELIVERIES_SETTLE_STUCK = "deliveries.settle-stuck";

/**
 * How long a delivery handed to an idle attached TUI may stay sent, and its turn's end be past,
 * before doctor calls it stuck: a TUI starts a turn for a push within a second or two.
 */
export const STUCK_AFTER_MS = 60_000;

export const StuckThread = Schema.Struct({
  threadId: Schema.String,
  /** `project:name`. */
  thread: Schema.String,
  /** The stuck deliveries, oldest first. */
  deliveryIds: Schema.Array(Schema.String),
  /** The Messages they hold. */
  messages: Schema.Number,
  /** When the oldest was sent, as ISO 8601. */
  sentAt: Schema.String,
});
export type StuckThread = typeof StuckThread.Type;

/**
 * Attached Threads with no open turn, and a delivery their TUI was handed that is still sent,
 * past the end of the turn it should have started or joined (`STUCK_AFTER_MS`). Each holds every
 * later Message to its Thread.
 */
export const DeliveriesStuck = queryOperation(DELIVERIES_STUCK, {
  input: Schema.Struct({}),
  result: Schema.Array(StuckThread),
});

/**
 * Settles the Thread's stuck deliveries from its TUI's transcript, as a detach does, and leaves
 * the TUI open: read ones are done, the rest go back to the inbox and out again. An attached
 * agent may unstick itself (#560).
 */
export const DeliveriesSettleStuck = commandOperation(DELIVERIES_SETTLE_STUCK, {
  payload: Schema.Struct({}),
  result: Schema.Struct({ settling: Schema.Array(Schema.String) }),
});

/** The pause on a Thread's account (#421), while one holds its inbox. */
export const AccountPause = Schema.Struct({
  /** The account's key: its harness and config directory, and for pi its model provider. */
  account: Schema.String,
  /** When the pause lifts, as an ISO time. */
  until: Schema.String,
  /**
   * Why `until` is not simply the reset the harness reported (#425): `fallback`, an estimate, as
   * the harness gave none; `far`, a reset more than 8 days away, which no timer waits for.
   */
  basis: Schema.optionalKey(Schema.Literals(["fallback", "far"])),
});
export type AccountPause = typeof AccountPause.Type;

const at = { at: Schema.String };
const ids = { ...at, messageIds: Schema.optionalKey(Schema.Array(Schema.String)) };

/**
 * One peek event: the Thread's snapshot first, then what is recorded for it and its live tool
 * and text activity. Every field but `type` and `at` is optional, from when recorded events were
 * built from untyped payloads; it stays so, so that clients of other builds still agree.
 */
export const PeekEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    /** The Thread as `project:name`. */
    thread: Schema.String,
    turnState: TurnState,
    pid: Schema.NullOr(Schema.Number),
    inbox: Schema.Array(
      Schema.Struct({
        messageId: Schema.String,
        sender: Schema.String,
        body: Schema.String,
        /** A delayed Message's time, as ISO 8601, until it is released (#388). */
        dueAt: Schema.optionalKey(Schema.String),
      }),
    ),
    /** The inbox waits for the Thread's paused account (#421). Absent otherwise. */
    paused: Schema.optionalKey(AccountPause),
    /**
     * The tool call under way in the headless turn, the latest started, with when it started
     * (epoch ms), as an attach's waiting pane shows it (#501). Absent when none is.
     */
    tool: Schema.optionalKey(
      Schema.Struct({ tool: Schema.String, summary: Schema.String, startedAt: Schema.Number }),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("message"),
    ...at,
    messageId: Schema.optionalKey(Schema.String),
    sender: Schema.optionalKey(Schema.String),
    body: Schema.optionalKey(Schema.String),
    outcome: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("outcome"),
    ...ids,
    outcome: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literals(["delivering", "steering", "delivered", "held"]),
    ...ids,
  }),
  /** The delivery's send was recorded: its prompt is being written to the harness (#412). */
  Schema.Struct({
    type: Schema.Literal("sent"),
    ...ids,
    deliveryId: Schema.optionalKey(Schema.String),
    /** It carries a Message settling could not account for (#413). */
    possibleRepeat: Schema.optionalKey(Schema.Boolean),
  }),
  /** A delivery whose process was gone was settled on the harness's record (#413). */
  Schema.Struct({
    type: Schema.Literal("settled"),
    ...ids,
    verdict: Schema.optionalKey(Schema.Literals(["read", "unread", "unknown", "lost"])),
  }),
  /** The harness showed that it loaded the skill a Message asked for (#900). */
  Schema.Struct({
    type: Schema.Literal("skill-loaded"),
    ...at,
    deliveryId: Schema.String,
    skill: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("accepted"),
    ...at,
    deliveryId: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("messages-failed"),
    ...ids,
    reason: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("turn-started"),
    ...at,
    turnId: Schema.optionalKey(Schema.String),
    origin: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("turn-ended"),
    ...at,
    turnId: Schema.optionalKey(Schema.String),
    outcome: Schema.optionalKey(Schema.String),
    finalText: Schema.optionalKey(Schema.NullOr(Schema.String)),
    /** Why a failed turn failed. */
    failure: Schema.optionalKey(FailureView),
  }),
  Schema.Struct({
    type: Schema.Literal("process-started"),
    ...at,
    pid: Schema.optionalKey(Schema.Number),
  }),
  Schema.Struct({
    type: Schema.Literal("process-exited"),
    ...at,
    detail: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literals(["session-changed", "session-held"]),
    ...at,
    sessionRef: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("session-replaced"),
    ...at,
    previous: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("subagent-started"),
    ...at,
    agentId: Schema.optionalKey(Schema.String),
    agentType: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("subagent-ended"),
    ...at,
    agentId: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("wake-spent"),
    ...at,
    count: Schema.optionalKey(Schema.Number),
  }),
  Schema.Struct({
    type: Schema.Literal("wake-reset"),
    ...at,
    /** Who ran `regent budget --reset`: `human` or an agent's Thread id (#765). */
    by: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("approval-requested"),
    ...at,
    approvalId: Schema.optionalKey(Schema.String),
    tool: Schema.optionalKey(Schema.String),
    input: Schema.optionalKey(Schema.Unknown),
  }),
  Schema.Struct({
    type: Schema.Literal("approval-answered"),
    ...at,
    approvalId: Schema.optionalKey(Schema.String),
    decision: Schema.optionalKey(Schema.Literals(["allow", "deny"])),
    /** Who answered: `human` or an agent's Thread id (#765). */
    by: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("approval-expired"),
    ...at,
    approvalId: Schema.optionalKey(Schema.String),
    reason: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("activity"),
    kind: Schema.Literal("tool-started"),
    tool: Schema.String,
    summary: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("activity"),
    kind: Schema.Literal("tool-ended"),
    tool: Schema.String,
    isError: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("activity"),
    kind: Schema.Literal("text"),
    text: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("activity"),
    kind: Schema.Literal("awaiting-tool-boundary"),
  }),
  Dropped,
]);
export type PeekEvent = typeof PeekEvent.Type;

/** `regent peek`: a Thread's live events. */
export const ThreadPeek = streamOperation(THREAD_PEEK, {
  input: Schema.Struct({ threadId: Schema.String }),
  event: PeekEvent,
});
