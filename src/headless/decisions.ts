/**
 * The Inbox and Turn ledger decisions that more than one module's deciders make: the Headless
 * module's own commands, and Attach and Detach (ticket #9), which commit Headless's part of a
 * handoff in their own transaction. This is t3code's shape for cross-concern work: the owning
 * decider calls per-concern helpers (`Orchestrator.ts:5904-6075`, commit 73c1866), as
 * `thread.archive` calls `archiveContribution`.
 *
 * Every helper reads read models and returns events and effects. None writes.
 */
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { continuationBlocked } from "../approvals/approvals.ts";
import { openAttention } from "../attention/attention.ts";
import type { NewEffect, NewEvent } from "../engine/Module.ts";
import type { Born } from "../threads/vocabulary.ts";
import type { HarnessName } from "../harness/HarnessDefinition.ts";
import {
  failServedRequests,
  questionConcerns,
  type RequestPart,
  type RequestRow,
  servedRequests,
} from "../requests/requests.ts";
import { formatPrompt, type SenderLabel } from "./envelope.ts";
import * as ReadModel from "./readModel.ts";
import { type DeliveryKind, TURN_ENDED_EVENT } from "./readModel.ts";
import * as WakeBudget from "./wakeBudget.ts";

// Events. Each carries what its projector (in the Headless module) writes.
export const MESSAGE_QUEUED = "message.queued";
export const MESSAGE_FAILED = "message.failed";
export const MESSAGE_OUTCOME = "message.outcome";
export const DELIVERY_SCHEDULED = "delivery.scheduled";
export const DELIVERY_SENT_EVENT = "delivery.sent";
export const DELIVERY_FAILED_EVENT = "delivery.failed";
export const DELIVERY_CANCELLED = "delivery.cancelled";
export const LEASE_ACQUIRED = "lease.acquired";
export const LEASE_RELEASED = "lease.released";
export const SESSION_CHANGED = "session.changed";
export const TURN_CHECKED = "turn.checked";
export const SUBAGENT_STARTED = "subagent.started";
export const SUBAGENT_ENDED = "subagent.ended";
/** Ben stopped the Thread's turn: its Inbox waits until he next speaks to it (amendment 11). */
export const INBOX_HELD = "inbox.held";
export const INBOX_RELEASED = "inbox.released";
/** An automatic Continuation after a lost process, which the crash-loop cap counts. */
export const CONTINUATION_COUNTED = "continuation.counted";
/** `regent daemon stop` cut the Thread's turn: the next start continues it, free. */
export const RESUME_PLANNED = "resume.planned";
/** The next start took the planned resume. */
export const RESUME_TAKEN = "resume.taken";

/**
 * The crash-loop cap (amendment 10 of #1; t3code `MAX_CONTINUATION_CHAIN = 3` within 5 minutes,
 * `O2/RestartContinuation.ts:42-43,292-315`): a Thread that loses its process this many times
 * within the window stops, and Ben hears of it.
 */
const CONTINUATION_CAP = 3;
const CONTINUATION_WINDOW_MS = 5 * 60_000;

/**
 * Why a Thread's Inbox is held until Ben next speaks to it: Ben stopped its turn, it hit the
 * crash-loop cap, or `regent stop` or `regent_stop` stopped it (#50).
 */
export type InboxHoldReason = "ben-stopped" | "crash-loop" | "stopped";

/** Why regent continues a Thread by itself. Only `daemon-stop` is planned, and free. */
export type ResumeCause = "daemon-crash" | "process-exit" | "daemon-stop";

/** The Headless process has exited for an Attach: the yield reports it to the Attach module. */
export const ATTACH_HANDED_OFF = "attach.handed-off";
/**
 * A shared Attach (Codex, ADR-0012): the Headless process runs, and serves the TUI at its
 * endpoint. The serve effect reports it to the Attach module.
 */
export const ATTACH_SERVED = "attach.served";
/** An Attach is given up before its TUI ran, or after it was seen gone: it Detaches. */
export const ATTACH_ABORT = "attach.abort";
/** Starts the Thread's Headless process if none runs, for a TUI to join (Codex, #60). */
export const HEADLESS_SERVE_EFFECT = "headless.serve";
/** The TUI that shared the Thread's Headless process left it (Codex, #60). */
export const HEADLESS_TUI_LEFT_EFFECT = "headless.tui-left";

export const HEADLESS_DELIVER_EFFECT = "headless.deliver";
export const HEADLESS_STEER_EFFECT = "headless.steer";

/** The sender of a Continuation: regent itself, neither Ben nor a Thread. */
export const REGENT_SENDER = "regent";

/**
 * What a send did at once (amendment 3 of #1). `steer-requested` and `interrupt-requested` are
 * asks the Harness has not answered yet. `held`: the recipient's Wake budget is spent, so the
 * Message waits in its Inbox until Ben speaks to it (ticket #7). Changes after that are recorded
 * on the Message as a `MessageOutcome`.
 */
export type SendOutcome = "woke" | "queued" | "held" | "steer-requested" | "interrupt-requested";

/**
 * A Message's outcome as it stands. `steered`: the Harness read it into the running turn.
 * `interrupted`: the running turn was stopped for it, and it goes out next. A steer that is
 * declined, unread, or late becomes `queued` (amendment 3).
 */
export type MessageOutcome = SendOutcome | "steered" | "interrupted";

export interface ThreadRow {
  readonly thread_id: string;
  readonly project: string;
  readonly name: string;
  readonly harness: HarnessName;
  readonly session_ref: string | null;
  readonly born: Born;
  readonly archived_at: number | null;
  readonly session_ending: string | null;
  readonly session_ending_generation: string | null;
  readonly session_held: string | null;
  readonly session_released: string | null;
  readonly session_seed: string | null;
  /** What the next delivered prompt opens with: who stopped the Thread, and why (#50). */
  readonly pending_note: string | null;
  /** When regent's Lease on the current session was last released. */
  readonly session_left_at: number | null;
  /** The Role the Thread was created from; null before Roles (#47). */
  readonly role: string | null;
  readonly role_instructions: string | null;
  /** The Role's Layout script, which Attach opens instead of the Project's. */
  readonly layout: string | null;
}

/** An Attach in progress or in place (ticket #9). The row goes when the Thread Detaches. */
export interface AttachmentRow {
  readonly thread_id: string;
  readonly attach_id: string;
  /**
   * `handoff`: the Headless process is being stopped. `opening`: the Layout is opening the TUI.
   * `running`: the attached-run wrapper started the TUI.
   */
  readonly status: "handoff" | "opening" | "running";
  /** The turn Attach cut off, which the Adapter continues once it connects. */
  readonly cut_turn_id: string | null;
  readonly continued: number;
  /** The Rex block the TUI runs in, once the wrapper reports it. */
  readonly block: string | null;
  /** The live Adapter's connection id, while one is registered. */
  readonly adapter: string | null;
  readonly created_at: number;
  /**
   * 1: the TUI joins the running Headless process (Codex, ADR-0012). The Thread stays Headless
   * for delivery and its Lease, so `attachment` leaves such a row out; `anyAttachment` has it.
   */
  readonly shared: number;
  /** A shared Attach's endpoint, once the Headless process serves it. */
  readonly endpoint: string | null;
  /** A shared Attach's wrapper token hash, and its TUI's pid and start time. */
  readonly token_hash: string | null;
  readonly pid: number | null;
  readonly process_start: string | null;
}

export interface Planned {
  readonly events: Array<NewEvent>;
  readonly effects: Array<NewEffect>;
}

const NOTHING = (): Planned => ({ events: [], effects: [] });

/**
 * The text of a Continuation, after t3code's `RestartContinuation.ts:39-40`, with where the turn
 * stopped (#1, "Attach / Detach").
 */
const continuationText = (context: {
  readonly why: string;
  readonly startedAt: string;
  readonly lastText: string | null;
}) =>
  [
    `[regent: ${context.why} Your turn that started at ${context.startedAt} was cut off.${
      context.lastText === null ? "" : ` The last thing you said in it was: "${context.lastText}"`
    }]`,
    "",
    "Continue where you left off. Your last turn was cut short, so a command or other action it started may have finished or may still be running. Before you repeat one that changes state, confirm it did not take effect and is not still running; if you cannot tell, say so instead of repeating it.",
  ].join("\n");

export const make = (sql: SqlClient.SqlClient, configDir: string) => {
  const readModel = ReadModel.make(sql);
  const budgetSize = () => WakeBudget.budgetSize(configDir);

  const threadById = (threadId: string) =>
    sql<ThreadRow>`
        SELECT thread_id, project, name, harness, session_ref, born, archived_at, session_ending,
          session_ending_generation, session_held, session_released, session_seed, session_left_at,
          role, role_instructions, layout, pending_note
        FROM threads WHERE thread_id = ${threadId}
      `.pipe(Effect.map((rows) => rows[0]));

  /**
   * The Thread's Attach that took its session from Headless. A shared one (Codex) leaves the
   * Thread Headless, so it is not here.
   */
  const attachment = (threadId: string) =>
    sql<AttachmentRow>`
      SELECT * FROM attachments WHERE thread_id = ${threadId} AND shared = 0
    `.pipe(Effect.map((rows) => rows[0]));

  /** The Thread's Attach, shared or not. */
  const anyAttachment = (threadId: string) =>
    sql<AttachmentRow>`SELECT * FROM attachments WHERE thread_id = ${threadId}`.pipe(
      Effect.map((rows) => rows[0]),
    );

  /** Why the Thread's Inbox is held: Ben stopped its turn, or it hit the crash-loop cap. */
  const inboxHold = (threadId: string) =>
    sql<{ readonly reason: InboxHoldReason }>`
      SELECT reason FROM inbox_holds WHERE thread_id = ${threadId}
    `.pipe(Effect.map((rows) => rows[0]?.reason));

  /** Whether any Message has reached the Thread yet: until one has, its Role block is still due. */
  const anyDelivered = (threadId: string) =>
    sql`
      SELECT 1 FROM messages WHERE thread_id = ${threadId} AND status = 'delivered' LIMIT 1
    `.pipe(Effect.map((rows) => rows.length > 0));

  const inboxHeld = (threadId: string) =>
    inboxHold(threadId).pipe(Effect.map((reason) => reason !== undefined));

  /** The prompt for a delivery's Messages, with each sender's envelope. */
  const promptFor = Effect.fn("decisions.promptFor")(function* (
    threadId: string,
    messages: ReadonlyArray<ReadModel.MessageRow>,
  ) {
    const recipient = yield* threadById(threadId);
    const senderIds = [...new Set(messages.map((message) => message.sender))].filter(
      (sender) => sender !== "ben" && sender !== REGENT_SENDER,
    );
    const rows =
      senderIds.length === 0
        ? []
        : yield* sql<{ readonly thread_id: string } & SenderLabel>`
            SELECT thread_id, project, name FROM threads WHERE ${sql.in("thread_id", senderIds)}
          `;
    const senders = new Map(rows.map((row) => [row.thread_id, row] as const));
    const requestIds = [...new Set(messages.flatMap((message) => message.request_id ?? []))];
    const requests =
      requestIds.length === 0
        ? []
        : yield* sql<RequestRow>`
            SELECT * FROM requests WHERE ${sql.in("request_id", requestIds)}
          `;
    // A Question names the Request its asker serves, which it is about (#51).
    const withConcerns = yield* Effect.forEach(requests, (request) =>
      request.kind !== "question"
        ? Effect.succeed(request)
        : questionConcerns(sql, request).pipe(
            Effect.map((concerns) => (concerns === undefined ? request : { ...request, concerns })),
          ),
    );
    return formatPrompt(
      messages,
      senders,
      recipient?.project ?? "",
      new Map(withConcerns.map((request) => [request.request_id, request] as const)),
    );
  });

  /** A delivery of the given Messages, when there are any. */
  const scheduleDelivery = (
    commandId: string,
    waiting: ReadonlyArray<string>,
    kind: DeliveryKind = "prompt",
  ): Planned => {
    if (waiting.length === 0) return NOTHING();
    const deliveryId = `delivery:${commandId}`;
    return {
      events: [{ type: DELIVERY_SCHEDULED, payload: { deliveryId, messageIds: waiting, kind } }],
      effects: [
        {
          id: `effect:${deliveryId}`,
          type: kind === "steer" ? HEADLESS_STEER_EFFECT : HEADLESS_DELIVER_EFFECT,
          payload: { deliveryId },
        },
      ],
    };
  };

  /** Records a later outcome on Messages, when it changes any of them. */
  const outcomeChange = (
    messages: ReadonlyArray<ReadModel.MessageRow>,
    outcome: MessageOutcome,
    only?: (message: ReadModel.MessageRow) => boolean,
  ): Array<NewEvent> => {
    const changed = messages
      .filter((message) => message.outcome !== outcome && (only?.(message) ?? true))
      .map((message) => message.message_id);
    return changed.length === 0
      ? []
      : [{ type: MESSAGE_OUTCOME, payload: { messageIds: changed, outcome } }];
  };

  /** A steer that went back to the queue, through no fault of the Messages in it. */
  const steerRequeued = (messages: ReadonlyArray<ReadModel.MessageRow>) =>
    outcomeChange(messages, "queued", (message) => message.outcome === "steer-requested");

  /**
   * Whether waiting Messages may go out now: not while Ben's stop holds the Inbox, and, for an
   * Attached Thread, only through a live Adapter. A handoff in progress holds them for the TUI.
   * `assume` is the Attach state the deciding command itself is about to commit.
   */
  const mayDeliver = Effect.fn("decisions.mayDeliver")(function* (
    threadId: string,
    assume?: "headless" | "live",
    benSpoke = false,
  ) {
    if (!benSpoke && (yield* inboxHeld(threadId))) return false;
    if (assume !== undefined) return true;
    const attached = yield* attachment(threadId);
    return attached === undefined || (attached.status === "running" && attached.adapter !== null);
  });

  /**
   * Whether regent can reach the Thread's running turn to steer or interrupt it: through its
   * Headless process, or while Attached through a Harness that steers there (pi's Adapter, the
   * Codex process the TUI shares).
   */
  const steerReachable = Effect.fn("decisions.steerReachable")(function* (
    threadId: string,
    steersWhileAttached: boolean,
  ) {
    const holder = (yield* readModel.lease(threadId))?.holder_kind;
    return holder === "headless" || (holder === "attached" && steersWhileAttached);
  });

  /**
   * After a turn or delivery finishes: deliver what waited, if nothing else is under way.
   * `requeued` are Messages this same command puts back in the Inbox, `released` held ones it
   * releases, and `extra` a Message it adds. The prompt is one Wake, which the budget pays for
   * when it carries unsolicited Messages; with no Wake left it holds them. `assume` is the Attach
   * state this same command commits.
   */
  const deliverWaiting = Effect.fn("decisions.deliverWaiting")(function* (
    commandId: string,
    threadId: string,
    requeued: ReadonlySet<string> = new Set(),
    options: {
      /** Ben spoke in this same command, so the budget is full. */
      readonly fullBudget?: boolean;
      readonly released?: ReadonlySet<string>;
      readonly extra?: WakeBudget.Candidate;
      /** Ben released the Thread's held session in this same command. */
      readonly sessionReleased?: boolean;
      readonly assume?: "headless" | "live";
    } = {},
  ) {
    const none = { events: [], effects: [], held: [] as ReadonlyArray<string> };
    const thread = yield* threadById(threadId);
    if (thread === undefined || thread.archived_at !== null) return none;
    // A Thread whose lost session may be live waits for Ben (#14); its Messages stay pending.
    if (thread.session_held !== null && options.sessionReleased !== true) {
      const waiting = (yield* readModel.inbox(threadId))
        .filter((row) => row.status === "pending" || requeued.has(row.message_id))
        .map((row) => row.message_id);
      if (options.extra !== undefined) waiting.push(options.extra.message_id);
      return { events: [], effects: [], held: waiting };
    }
    // Ben speaking in this same command releases a hold his stop put on the Inbox.
    if (!(yield* mayDeliver(threadId, options.assume, options.fullBudget === true))) return none;
    const released = options.released ?? new Set<string>();
    // A Message Ben released goes free, as the reset's projector records.
    const waiting: Array<WakeBudget.Candidate> = (yield* readModel.inbox(threadId))
      .filter(
        (row) =>
          row.status === "pending" || requeued.has(row.message_id) || released.has(row.message_id),
      )
      .map((row) => (released.has(row.message_id) ? { ...row, budget_spent: 1 } : row));
    if (options.extra !== undefined) waiting.push(options.extra);
    if (waiting.length === 0) return none;
    const size = budgetSize();
    const remaining =
      options.fullBudget === true ? size : yield* WakeBudget.remaining(sql, threadId, size);
    const allotted = WakeBudget.allot(waiting, remaining);
    const held = yield* WakeBudget.hold(sql, commandId, threadId, allotted.hold, size);
    const delivery = scheduleDelivery(commandId, allotted.deliver);
    return {
      events: [
        ...WakeBudget.spend({ messageIds: allotted.spend }),
        ...held.events,
        ...delivery.events,
      ],
      effects: [...held.effects, ...delivery.effects],
      held: allotted.hold,
    };
  });

  const messagesOf = (deliveryId: string) =>
    sql<ReadModel.MessageRow>`
        SELECT * FROM messages WHERE delivery_id = ${deliveryId} ORDER BY rowid
      `;

  const isUnfinished = (delivery: ReadModel.DeliveryRow | undefined) =>
    delivery?.status === "scheduled" || delivery?.status === "sent";

  /** A delivery's Messages still on their way: not yet delivered, failed, or put back. */
  const deliveringOf = (deliveryId: string) =>
    messagesOf(deliveryId).pipe(
      Effect.map((messages) => messages.filter((message) => message.status === "delivering")),
    );

  const deliveryById = (deliveryId: string) =>
    sql<ReadModel.DeliveryRow>`SELECT * FROM deliveries WHERE delivery_id = ${deliveryId}`.pipe(
      Effect.map((rows) => rows[0]),
    );

  /** Closes the open turn as interrupted, for a process that went away mid-turn. */
  const cutOpenTurn = (threadId: string, detail: string) =>
    readModel.openTurn(threadId).pipe(
      Effect.map((turn): Array<NewEvent> =>
        turn === undefined
          ? []
          : [
              {
                type: TURN_ENDED_EVENT,
                payload: { turnId: turn.turn_id, outcome: "interrupted", detail },
              },
            ],
      ),
    );

  /** Waiting Messages go out once no turn is open and no delivery is under way. */
  const deliverWhenIdle = Effect.fn("decisions.deliverWhenIdle")(function* (
    commandId: string,
    threadId: string,
    closingDeliveries: number,
    requeued: ReadonlySet<string> = new Set(),
    /** Ben spoke in this same command: the budget is full, and what it held is released. */
    budget: {
      readonly fullBudget?: boolean;
      readonly released?: ReadonlySet<string>;
    } = {},
  ) {
    const unfinished = (yield* readModel.unfinishedDeliveries(threadId)).length;
    if (unfinished > closingDeliveries) return NOTHING();
    return yield* deliverWaiting(commandId, threadId, requeued, budget);
  });

  /**
   * Puts the Messages of deliveries the Harness accepted but never read back in the Inbox, for
   * a process that went away. Scheduled deliveries are left to their effect.
   */
  const requeueAccepted = Effect.fn("decisions.requeueAccepted")(function* (threadId: string) {
    const accepted = (yield* readModel.unfinishedDeliveries(threadId)).filter(
      (delivery) => delivery.status === "sent",
    );
    return yield* requeue(accepted.map((delivery) => delivery.delivery_id));
  });

  /**
   * Puts the Messages of every unfinished delivery back in the Inbox, or only of the scheduled
   * ones, for deliveries whose process or effect is gone.
   */
  const requeueUnfinished = Effect.fn("decisions.requeueUnfinished")(function* (
    threadId: string,
    only?: "scheduled",
  ) {
    const unfinished = (yield* readModel.unfinishedDeliveries(threadId)).filter(
      (delivery) => only === undefined || delivery.status === only,
    );
    return yield* requeue(unfinished.map((delivery) => delivery.delivery_id));
  });

  /**
   * Cancels unfinished deliveries and puts their Messages back in the Inbox, in their arrival
   * slots. Deliveries already finished are skipped.
   */
  const requeue = Effect.fn("decisions.requeue")(function* (deliveryIds: ReadonlyArray<string>) {
    const events: Array<NewEvent> = [];
    const requeued = new Set<string>();
    for (const deliveryId of deliveryIds) {
      if (!isUnfinished(yield* deliveryById(deliveryId))) continue;
      const messages = yield* deliveringOf(deliveryId);
      for (const message of messages) requeued.add(message.message_id);
      events.push(
        {
          type: DELIVERY_CANCELLED,
          payload: { deliveryId, requeue: messages.map((message) => message.message_id) },
        },
        ...steerRequeued(messages),
      );
    }
    return { events, requeued };
  });

  /**
   * A Continuation for the cut-off turn: a Message from regent, and a delivery of it alone, so it
   * runs before anything else waiting. Undefined when the turn should not be continued: it is
   * not the Thread's latest, or it was not cut off (t3code `RestartContinuation.ts:45-139`).
   */
  const continuation = Effect.fn("decisions.continuation")(function* (
    commandId: string,
    threadId: string,
    turnId: string,
    why: string,
    /** A planned restart's Continuation spends no Wake (prior-art comment on #1, section 18). */
    options: { readonly free?: boolean } = {},
  ) {
    const latest = (yield* readModel.recentTurns(threadId, 1))[0];
    if (latest === undefined || latest.turn_id !== turnId) return undefined;
    if (latest.status !== "interrupted" && latest.status !== "open") return undefined;
    const free = options.free === true;
    const messageId = `continuation:${commandId}`;
    const body = continuationText({
      why,
      startedAt: DateTime.formatIso(DateTime.makeUnsafe(latest.started_at)),
      lastText: latest.final_text,
    });
    // Its turn's start spends a Wake (#7); when none is left it waits, held, for Ben.
    const size = budgetSize();
    const spent = !free && (yield* WakeBudget.left(sql, threadId, size)) === 0;
    const delivery = spent
      ? yield* WakeBudget.hold(sql, commandId, threadId, [messageId], size)
      : scheduleDelivery(commandId, [messageId]);
    return {
      events: [
        {
          type: MESSAGE_QUEUED,
          payload: {
            messageId,
            sender: REGENT_SENDER,
            senderName: REGENT_SENDER,
            body,
            deliveryMode: "queue",
            outcome: spent ? "held" : "woke",
            ...(free ? { free: true } : {}),
          },
        },
        ...delivery.events,
      ],
      effects: [...delivery.effects],
    } satisfies Planned;
  });

  /**
   * Queues a Message regent composes, such as a Request or its ending (#48), and Wakes the
   * Thread when nothing is under way, as a `queue`-mode send does (`routeSend`). A `free` Message
   * never spends the Wake budget, so the budget never holds it. Callers check the Thread is live.
   */
  const queueMessage = Effect.fn("decisions.queueMessage")(function* (
    commandId: string,
    threadId: string,
    message: {
      readonly messageId: string;
      readonly sender: string;
      readonly senderName: string;
      readonly body: string;
      readonly requestId?: string;
      readonly requestPart?: RequestPart;
      readonly free: boolean;
      /** Leave it in the Inbox for its caller to deliver, rather than Wake an idle Thread. */
      readonly wake?: boolean;
    },
  ) {
    const queued = (outcome: SendOutcome): NewEvent => ({
      type: MESSAGE_QUEUED,
      payload: {
        messageId: message.messageId,
        sender: message.sender,
        senderName: message.senderName,
        body: message.body,
        deliveryMode: "queue",
        outcome,
        ...(message.free ? { free: true } : {}),
        ...(message.requestId === undefined ? {} : { requestId: message.requestId }),
        ...(message.requestPart === undefined ? {} : { requestPart: message.requestPart }),
      },
    });
    if (message.wake === false) {
      return { outcome: "queued" as SendOutcome, events: [queued("queued")], effects: [] };
    }
    const waits =
      (yield* inboxHeld(threadId)) ||
      !(yield* mayDeliver(threadId)) ||
      (yield* readModel.openTurn(threadId)) !== undefined ||
      (yield* readModel.unfinishedDeliveries(threadId)).length > 0;
    if (waits) {
      // A busy Thread with its budget spent holds an unsolicited Message at once, as a send does.
      const size = budgetSize();
      if (!message.free && (yield* WakeBudget.remaining(sql, threadId, size)) === 0) {
        const held = yield* WakeBudget.hold(sql, commandId, threadId, [message.messageId], size);
        return {
          outcome: "held" as SendOutcome,
          events: [queued("held"), ...held.events],
          effects: [...held.effects],
        };
      }
      return { outcome: "queued" as SendOutcome, events: [queued("queued")], effects: [] };
    }
    const scheduled = yield* deliverWaiting(commandId, threadId, new Set(), {
      extra: {
        message_id: message.messageId,
        sender: message.sender,
        budget_spent: message.free ? 1 : 0,
      },
    });
    const outcome: SendOutcome = scheduled.held.includes(message.messageId) ? "held" : "woke";
    return {
      outcome,
      events: [queued(outcome), ...scheduled.events],
      effects: [...scheduled.effects],
    };
  });

  /** Automatic Continuations the Thread had within the cap's window. */
  const recentContinuations = (threadId: string, now: number) =>
    sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM automatic_continuations
      WHERE thread_id = ${threadId} AND created_at > ${now - CONTINUATION_WINDOW_MS}
    `.pipe(Effect.map((rows) => Number(rows[0]?.count ?? 0)));

  /**
   * The crash-loop cap stops a Thread: its Inbox is held until Ben speaks to it, and Ben hears
   * why. `what` says what happened too often.
   */
  const crashLoopStop = Effect.fn("decisions.crashLoopStop")(function* (
    commandId: string,
    now: number,
    thread: ThreadRow,
    what: string,
  ) {
    const threadId = thread.thread_id;
    const label = `${thread.project}/${thread.name}`;
    const held = yield* inboxHeld(threadId);
    const raised = yield* openAttention(sql, commandId, now, {
      kind: "crash-loop",
      threadId,
      causeKey: `crash-loop:${threadId}`,
      summary: `${label} ${what}, so regent stopped continuing it. Its cut-off turn and waiting Messages stay where they are.`,
      hint: `Check \`regent show ${label}\` and the Daemon log for why it keeps failing, then send it a Message (\`regent send ${label} "..."\`), which clears this and lets it run again.`,
    });
    // A dead responder ends the Requests it serves: their requesters hear why (#44, story 35).
    const failed = yield* failServedRequests(
      sql,
      commandId,
      now,
      threadId,
      `${label} ${what}, so regent stopped continuing it before it replied.`,
    );
    return {
      events: [
        ...(held
          ? []
          : [{ type: INBOX_HELD, payload: { reason: "crash-loop" satisfies InboxHoldReason } }]),
        ...raised.events,
        ...failed.events,
      ],
      effects: [...raised.effects, ...failed.effects],
    } satisfies Planned;
  });

  /**
   * regent resumes a Thread by itself after its process was lost (crash recovery, #13): a
   * Continuation for the turn that was cut off, or, with no turn to continue, the Messages that
   * were on their way when the process went (`requeued`, put back by this same command). Neither
   * runs while an expired Approval waits for Ben (amendment 9). A lost process (`daemon-crash`,
   * `process-exit`) counts against the crash-loop cap; past it the Thread stops, its Inbox held
   * until Ben speaks, and Ben hears of it. A planned stop (`daemon-stop`) is free: it neither
   * counts nor spends a Wake (amendment 10; t3code `ProviderRuntimeRecoveryService.ts:1015-1016`).
   *
   * Deviation: t3code holds every queued run after a crash and resends only unattended prompts
   * (`ProviderRuntimeRecoveryService.ts:446-457,580-603`). regent resends the Messages whose
   * delivery the crash cut, under the same cap, because a send already told their senders the
   * Thread woke; Messages still waiting behind a turn go out when the Continuation's turn ends.
   */
  const resumeAfterLoss = Effect.fn("decisions.resumeAfterLoss")(function* (
    commandId: string,
    threadId: string,
    now: number,
    input: {
      readonly cause: ResumeCause;
      /** The cut turn to continue, if one was cut. */
      readonly turnId: string | undefined;
      readonly why: string;
      readonly requeued: ReadonlySet<string>;
      /** This same command expired Approvals, which block Continuation as committed ones do. */
      readonly approvalsExpired: boolean;
    },
  ) {
    const planned = input.cause === "daemon-stop";
    const thread = yield* threadById(threadId);
    if (thread === undefined || thread.archived_at !== null) return NOTHING();
    if (input.approvalsExpired || (yield* continuationBlocked(sql, threadId))) return NOTHING();
    if (!(yield* mayDeliver(threadId, "headless"))) return NOTHING();
    const waiting = (yield* readModel.inbox(threadId)).filter(
      (row) => row.status === "pending" || input.requeued.has(row.message_id),
    );
    // A Continuation the last loss already queued goes out again rather than a second one.
    const queuedContinuation = waiting.some((row) => row.sender === REGENT_SENDER);
    const turnToContinue = queuedContinuation ? undefined : input.turnId;
    // After a loss, only what was on its way goes again: Messages the last process dropped
    // unread stay put, so a Harness that dies on every prompt cannot loop. A planned stop put
    // them back itself, so they go.
    const resends =
      waiting.length > 0 && (planned || queuedContinuation || input.requeued.size > 0);
    if (turnToContinue === undefined && !resends) return NOTHING();
    const counted: Array<NewEvent> = [];
    if (!planned) {
      if ((yield* recentContinuations(threadId, now)) >= CONTINUATION_CAP) {
        return yield* crashLoopStop(
          commandId,
          now,
          thread,
          `lost its process ${CONTINUATION_CAP + 1} times within ${CONTINUATION_WINDOW_MS / 60_000} minutes (${input.why})`,
        );
      }
      counted.push({ type: CONTINUATION_COUNTED, payload: { cause: input.cause } });
    }
    if (turnToContinue !== undefined) {
      const continued = yield* continuation(commandId, threadId, turnToContinue, input.why, {
        free: planned,
      });
      if (continued !== undefined) {
        return { events: [...counted, ...continued.events], effects: continued.effects };
      }
      if (!resends) return NOTHING();
    }
    const next = yield* deliverWaiting(commandId, threadId, input.requeued, { assume: "headless" });
    if (next.effects.length === 0) return NOTHING();
    return { events: [...counted, ...next.events], effects: next.effects } satisfies Planned;
  });

  /**
   * The Continuation a Detach sends a Thread that Ben left idle while it still serves a Request
   * (#44, story 33), or undefined when none is due: Ben's turn was its last, it serves exactly
   * one Request, and nothing holds it (its Inbox or an expired Approval). It counts against the
   * crash-loop cap, and past the cap stops the Thread as a lost process would. It never spends the Wake budget: Ben's visit cut
   * the work short, so it is no unsolicited Wake.
   *
   * t3code has no counterpart: its user never shares a session with a delegated child.
   */
  const servingContinuation = Effect.fn("decisions.servingContinuation")(function* (
    commandId: string,
    threadId: string,
    now: number,
  ) {
    const latest = (yield* readModel.recentTurns(threadId, 1))[0];
    if (latest === undefined || latest.origin !== "ben" || latest.status === "open") {
      return undefined;
    }
    const served = yield* servedRequests(sql, threadId, []);
    if (served.length !== 1) return undefined;
    if ((yield* inboxHeld(threadId)) || (yield* continuationBlocked(sql, threadId))) {
      return undefined;
    }
    const thread = yield* threadById(threadId);
    if (thread === undefined) return undefined;
    if ((yield* recentContinuations(threadId, now)) >= CONTINUATION_CAP) {
      const stopped = yield* crashLoopStop(
        commandId,
        now,
        thread,
        `needed ${CONTINUATION_CAP + 1} automatic Continuations within ${CONTINUATION_WINDOW_MS / 60_000} minutes, the last to finish its Request after Ben Detached`,
      );
      return { ...stopped, continued: false };
    }
    const request = served[0]!;
    const requester =
      request.requester === "ben"
        ? "Ben"
        : yield* sql<{ readonly name: string }>`
            SELECT name FROM threads WHERE thread_id = ${request.requester}
          `.pipe(Effect.map((rows) => `"${rows[0]?.name ?? request.requester}"`));
    const messageId = `continuation:${commandId}`;
    const delivery = scheduleDelivery(commandId, [messageId]);
    return {
      events: [
        { type: CONTINUATION_COUNTED, payload: { cause: "detach" } },
        {
          type: MESSAGE_QUEUED,
          payload: {
            messageId,
            sender: REGENT_SENDER,
            senderName: REGENT_SENDER,
            body: `[regent: You are still serving Request ${request.request_id} from ${requester}; finish it and end your turn. Ben's turns in his TUI were not your Reply.]`,
            deliveryMode: "queue",
            outcome: "woke",
            free: true,
          },
        },
        ...delivery.events,
      ],
      effects: [...delivery.effects],
      continued: true,
    };
  });

  return {
    readModel,
    threadById,
    attachment,
    anyAttachment,
    inboxHold,
    inboxHeld,
    anyDelivered,
    promptFor,
    scheduleDelivery,
    outcomeChange,
    steerRequeued,
    mayDeliver,
    steerReachable,
    deliverWaiting,
    messagesOf,
    isUnfinished,
    deliveringOf,
    deliveryById,
    cutOpenTurn,
    deliverWhenIdle,
    requeueAccepted,
    requeue,
    requeueUnfinished,
    continuation,
    servingContinuation,
    resumeAfterLoss,
    queueMessage,
  };
};

export type Decisions = ReturnType<typeof make>;
