/**
 * The Request lifecycle (#44, "Requests"; ADR-0006 and its amendment): a Request opens, its
 * responder serves it, and it ends as replied, failed, or cancelled. The owning deciders call
 * these helpers and commit what they return in their own transaction, as `attention.ts` and
 * `wakeBudget.ts` are called (t3code's explicit calls from the owning decider).
 *
 * - `openRequest` records a Request and sends it: an effect asks the responder's Thread to queue
 *   it (`REQUEST_DELIVER`, decided by `RequestsModule`).
 * - `implicitReply` is the one rule every turn end shares (pi's driver ledger, an attached pi's
 *   adapter, Claude's Stop hook, and the SDK result cross-check): a completed turn's final
 *   message is the Reply when the Thread serves exactly one open Request and nothing holds it.
 * - `endRequestsOnArchive` ends what an archived Thread leaves open: it fails the Requests it was
 *   to answer, cancels the questions it asked, and sends the user to the questions it was asked.
 * - `questionUnanswered` opens a question's `question-unanswered` attention item (#51).
 * - `questionConcerns` finds the Request a question is about, for its envelope.
 * - `failServedRequests` fails the Requests a live Thread can no longer answer: it hit the
 *   crash-loop cap, or lost a session regent cannot re-seed by itself (on hold).
 * - `cancelRequestsTo` ends a stopped Thread's open Requests as cancelled (#50, `stop.ts`).
 * - `endRequest` records an ending and delivers it to the requester: the user's inbox at once, or the
 *   requester's Thread through the same effect. The user is not told of a Reply to a Request a hook
 *   opened for them. An ending of an `all` batch always goes through the effect, even one nobody
 *   is told of, since it may complete the batch (#147).
 * - `batchAwaits` is the rule that holds an `all` batch's endings: until every Request in it has
 *   ended and every ending its requester is told of has reached its inbox.
 *
 * A Thread serves a Request from the turn that delivers it until the Request ends: here, while
 * the Request is open and its Message has been delivered, or is being delivered by the turn that
 * ends.
 *
 * Prior art, t3code at commit 73c1866: the quiescence rule follows `delegatedTaskProgress`
 * (`packages/provider-core/src/server/subagentProjection.ts:415-466`): a task's result is its
 * last terminal run once no run is active and no subagent or background task of the child holds
 * it (`backgroundWorkHoldsCompletion`, `packages/shared/src/orchestrationV2PendingBackgroundWork.ts:102-121`:
 * subagents and background tasks hold, commands and monitors do not). Deviations:
 * - t3code's child is waiting on its own delegated tasks through the subagent records of the
 *   same parent/child edge; regent reads the Thread's open outgoing Requests, questions included.
 * - A turn the user started never counts as the Reply (#44, story 32). t3code has no such origin.
 * - Delivery is a plain queued Message to the requester (#48). #49 refines it into t3code's
 *   `planDelegatedCompletionDelivery` (steer or queue, endings delivered together, the 16 KB cap).
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { humanReceives } from "../attention/AttentionModule.ts";
import { openAttention, resolveAttention } from "../attention/attention.ts";
import { isHookSender, type NewEffect, type NewEvent } from "../engine/Module.ts";
import { eventDefinition, newEvent } from "../engine/Event.ts";
import { BRIEF_MESSAGE, MessageFailed } from "../headless/decisions.ts";
import type { TurnRow } from "../headless/readModel.ts";
import { WakePolicy } from "../threads/operations.ts";
import { readThread, readThreads } from "../threads/row.ts";
import { qualifiedName } from "../threads/vocabulary.ts";
import { hasPendingWait } from "../waits/waits.ts";
import { RequestKind } from "./operations.ts";

/** Queues a Request, or its ending, as a Message to the Thread it is addressed to. */
export const REQUEST_DELIVER = "request.deliver";
/** Asks a Thread to queue a Request or its ending: dispatches `REQUEST_DELIVER` on it. */
export const REQUEST_SEND_EFFECT = "request.send";
/**
 * Watches an open Request for `request-stalled`, on its responder's Thread: first when it is
 * `request_attention_after_seconds` old, then every minute until it ends.
 */
export const REQUEST_STALL_WATCH_EFFECT = "request.stall-watch";

const EndedState = Schema.Literals(["replied", "failed", "cancelled"]);
export type RequestState = "open" | typeof EndedState.Type;

export const RequestOpened = eventDefinition("request.opened", {
  payload: Schema.Struct({
    requestId: Schema.String,
    kind: RequestKind,
    requester: Schema.String,
    responder: Schema.String,
    task: Schema.String,
    batchId: Schema.optionalKey(Schema.String),
    /**
     * Who receives its ending (#771): Thread ids and `human`, possibly none. Absent in events
     * written before, where only the requester did.
     */
    recipients: Schema.optionalKey(Schema.Array(Schema.String)),
    /**
     * Its creator attaches the Thread next, so only that attach sends it (#833): the Thread is
     * born in its TUI, even when its workspace is ready first.
     */
    awaitsAttach: Schema.optionalKey(Schema.Boolean),
    /** What it asks, in one line (#854), when its creator gave one: `summaryLine`'s. */
    summary: Schema.optionalKey(Schema.String),
  }),
});
/** A Request opened without a summary was given one (#854). */
export const RequestSummarized = eventDefinition("request.summarized", {
  payload: Schema.Struct({ requestId: Schema.String, summary: Schema.String }),
});
export const BatchOpened = eventDefinition("batch.opened", {
  payload: Schema.Struct({
    batchId: Schema.String,
    requester: Schema.String,
    wake: WakePolicy,
  }),
});
export const RequestEnded = eventDefinition("request.ended", {
  payload: Schema.Struct({
    requestId: Schema.String,
    state: EndedState,
    outcome: Schema.String,
    endedBy: Schema.String,
    turnId: Schema.NullOr(Schema.String),
    quiet: Schema.optionalKey(Schema.Boolean),
  }),
});
/** Which Message of a Request: the Request itself, to its responder, or its ending, to its requester. */
export type RequestPart = "request" | "ending";

export interface RequestRow {
  readonly request_id: string;
  readonly kind: RequestKind;
  /**
   * Who the Request is from, as its responder reads it: a Thread id, or `human`. A created Thread's is its
   * parent, else its creating agent, else the human. Who receives its ending is `recipients`.
   */
  readonly requester: string;
  /** Who receives its ending, as a JSON array of Thread ids and `human`, possibly empty (#771). */
  readonly recipients: string;
  readonly responder: string;
  readonly task: string;
  readonly state: RequestState;
  readonly outcome: string | null;
  readonly ended_by: string | null;
  readonly reply_turn_id: string | null;
  /** The batch it was sent in, if any. */
  readonly batch_id: string | null;
  /** 1 when its requester is never told of its ending (#147). */
  readonly quiet: number;
  /** 1 when only the attach its creator asks for next sends it (#833). */
  readonly awaits_attach: number;
  /** What it asks, in one line (#854), or null when nobody has said. */
  readonly summary: string | null;
  readonly created_at: number;
  readonly ended_at: number | null;
}

export interface Planned {
  readonly events: Array<NewEvent>;
  readonly effects: Array<NewEffect>;
}

const NOTHING = (): Planned => ({ events: [], effects: [] });

/** Who receives the Request's ending (#771): Thread ids and `human`, possibly none. */
export const recipientsOf = (request: Pick<RequestRow, "recipients">): ReadonlyArray<string> =>
  JSON.parse(request.recipients) as ReadonlyArray<string>;

/** The `recipients` column's value for these recipients. */
export const recipientsColumn = (recipients: ReadonlyArray<string>): string =>
  JSON.stringify(recipients);

/** SQL: whether `who` receives the ending of the Request whose `recipients` column is `column`. */
export const receives = (sql: SqlClient.SqlClient, column: string, who: string) => sql`
  EXISTS (SELECT 1 FROM json_each(${sql.literal(column)}) WHERE value = ${who})
`;

const shortened = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

/** A task's first line, shortened, for envelopes and lists. */
export const firstLine = (task: string, max = 120): string =>
  shortened(task.trim().split("\n")[0] ?? "", max);

/** The most characters of a task `excerpt` keeps: about 80 lines of the TUI's widest pane. */
const EXCERPT_MAX = 4_000;

/** A task's start, its line breaks kept, for a list that carries every Thread (#853). */
export const excerpt = (task: string): string => shortened(task.trim(), EXCERPT_MAX);

/** The most characters of a summary, as of a first line. */
const SUMMARY_MAX = 120;

/**
 * A summary as Regent keeps it (#854): one line, without control or text-direction characters,
 * and cut to a bounded length. It may be a model's output, shown in a one-line row. Empty when
 * the text says nothing.
 */
export const summaryLine = (text: string): string => {
  const line = text
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/[\p{Cc}\s]+/gu, " ")
    .trim();
  // By code point, so the cut never halves an emoji.
  const characters = [...line];
  return characters.length > SUMMARY_MAX
    ? `${characters.slice(0, SUMMARY_MAX - 1).join("")}…`
    : line;
};

export const requestById = (sql: SqlClient.SqlClient, requestId: string) =>
  sql<RequestRow>`SELECT * FROM requests WHERE request_id = ${requestId}`.pipe(
    Effect.map((rows) => rows[0]),
  );

export interface BatchRow {
  readonly batch_id: string;
  /** A Thread id, or `human`. */
  readonly requester: string;
  readonly wake_policy: WakePolicy;
  readonly created_at: number;
}

export const batchById = (sql: SqlClient.SqlClient, batchId: string) =>
  sql<BatchRow>`SELECT * FROM batches WHERE batch_id = ${batchId}`.pipe(
    Effect.map((rows) => rows[0]),
  );

/** The batches with these ids, in the order they were sent, each with how many Requests it holds. */
export const batchesWithSize = (sql: SqlClient.SqlClient, batchIds: ReadonlyArray<string>) =>
  batchIds.length === 0
    ? Effect.succeed([])
    : sql<BatchRow & { readonly size: number }>`
        SELECT b.*, COUNT(*) AS size
        FROM batches b JOIN requests r ON r.batch_id = b.batch_id
        WHERE ${sql.in("b.batch_id", batchIds)}
        GROUP BY b.batch_id
        ORDER BY MIN(r.rowid)
      `;

/** Every Request in a batch, in the order they were sent. */
export const batchRequests = (sql: SqlClient.SqlClient, batchId: string) =>
  sql<RequestRow>`SELECT * FROM requests WHERE batch_id = ${batchId} ORDER BY rowid`;

/** Whether the Request was sent in an `all` batch (#147). */
export const inAllBatch = (sql: SqlClient.SqlClient, request: RequestRow) =>
  request.batch_id === null
    ? Effect.succeed(false)
    : batchById(sql, request.batch_id).pipe(Effect.map((batch) => batch?.wake_policy === "all"));

/**
 * Whether the ending of the Request in `requestIdColumn` belongs to an `all` batch not yet
 * complete for the Thread in `threadIdColumn` (#147): a Request in it is open, or an ending that
 * Thread receives and is told of has not reached its inbox. The second keeps the batch whole when
 * something delivers the inbox between the last ending's commit and its arrival. A Thread is
 * never told of an ending it caused, such as its own cancel.
 */
export const batchAwaits = (
  sql: SqlClient.SqlClient,
  requestIdColumn: string,
  threadIdColumn: string,
) => sql`
  EXISTS (
    SELECT 1 FROM requests r
    JOIN batches b ON b.batch_id = r.batch_id AND b.wake_policy = 'all'
    JOIN requests o ON o.batch_id = r.batch_id
    WHERE r.request_id = ${sql.literal(requestIdColumn)}
      AND (o.state = 'open' OR (
        o.quiet = 0
        AND COALESCE(o.ended_by, '') <> ${sql.literal(threadIdColumn)}
        AND EXISTS (
          SELECT 1 FROM json_each(o.recipients) w WHERE w.value = ${sql.literal(threadIdColumn)}
        )
        AND NOT EXISTS (
          SELECT 1 FROM messages e
          WHERE e.request_id = o.request_id AND e.request_part = 'ending'
            AND e.thread_id = ${sql.literal(threadIdColumn)}
        )
      ))
  )
`;

/**
 * The effect that asks `to` to queue the Request's `part`. Its id makes it once per part and
 * recipient: an ending goes to each recipient (#771).
 */
const sendEffect = (requestId: string, part: RequestPart, to: string): NewEffect => ({
  id:
    part === "request"
      ? `effect:request:${part}:${requestId}`
      : `effect:request:${part}:${requestId}:${to}`,
  type: REQUEST_SEND_EFFECT,
  payload: { requestId, to },
});

/**
 * Records a new Request and sends it to its responder. With `deferSend`, it is only recorded:
 * a child whose isolated workspace is still being made gets it from `sendRequest` once the
 * workspace is ready (#53).
 */
export const openRequest = (
  input: {
    readonly requestId: string;
    readonly kind: RequestKind;
    readonly requester: string;
    readonly responder: string;
    readonly task: string;
    /** The batch it is sent in, which `openBatch` opened in the same command. */
    readonly batchId?: string;
    /** Who receives its ending (#771). Absent: its requester. */
    readonly recipients?: ReadonlyArray<string>;
    /** Only the attach its creator asks for next sends it (#833): implies `deferSend`. */
    readonly awaitsAttach?: true;
    /** What it asks, in one line (#854), as `summaryLine` gives it. */
    readonly summary?: string;
  },
  options: { readonly deferSend?: boolean } = {},
): Planned => ({
  events: [newEvent(RequestOpened, input)],
  effects:
    options.deferSend === true || input.awaitsAttach === true
      ? []
      : [sendEffect(input.requestId, "request", input.responder)],
});

/**
 * Records a batch: the Requests its sender sends in this same command, each opened with its id,
 * sharing one wake policy. No Request joins it later.
 */
export const openBatch = (input: {
  readonly batchId: string;
  readonly requester: string;
  readonly wake: "each" | "all";
}): Planned => ({ events: [newEvent(BatchOpened, input)], effects: [] });

/** Sends an open Request that `openRequest` recorded with `deferSend` to its responder. */
export const sendRequest = (request: RequestRow): Planned => ({
  events: [],
  effects: [sendEffect(request.request_id, "request", request.responder)],
});

/**
 * Sends each open Request a Thread was created to serve: one its creator held for the attach that
 * now begins (#830), so the Thread is born in its TUI. A Request already sent is not sent again:
 * its send effect's id is taken.
 */
export const releaseRequests = Effect.fn("requests.releaseRequests")(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
) {
  const open = yield* openIncoming(sql, threadId);
  return open
    .filter((request) => request.kind === "create")
    .flatMap((request) => sendRequest(request).effects);
});

/**
 * Fails the Request a Thread was born to serve when its workspace could not be made: no
 * Thread remains to serve it (#44, story 107; #149). The caller already got the failure as the
 * create's result, so it is not told again, except in an `all` batch: there the ending counts
 * toward completion and goes out with the batch's other endings, so the batch arrives whole.
 * A question asked of the Thread is the archive's to end (#620).
 */
export const failUnstartedRequests = Effect.fn("requests.failUnstartedRequests")(function* (
  sql: SqlClient.SqlClient,
  commandId: string,
  now: number,
  threadId: string,
  reason: string,
) {
  const planned: Planned = { events: [], effects: [] };
  for (const request of yield* openIncoming(sql, threadId)) {
    if (request.kind !== "create") continue;
    const ended = yield* endRequest(sql, commandId, now, {
      request,
      state: "failed",
      outcome: reason,
      endedBy: "regent",
      quiet: !(yield* inAllBatch(sql, request)),
    });
    planned.events.push(...ended.events);
    planned.effects.push(...ended.effects);
  }
  return planned;
});

/** Whether a hook opened the Request for the user: its responder is a child the hook created. */
const hookStarted = (sql: SqlClient.SqlClient, request: RequestRow) =>
  request.requester !== "human" || request.kind !== "create"
    ? Effect.succeed(false)
    : readThread(sql, request.responder).pipe(
        Effect.map((responder) => isHookSender(responder?.creator ?? "")),
      );

/**
 * Ends an open Request, and delivers the ending to each of its recipients (#771): to the user's
 * inbox in this same command, or to a recipient Thread through an effect, which never spends its
 * Wake budget. A Request with no recipients ends where it is: its outcome stays on its responder.
 */
export const endRequest = Effect.fn("requests.endRequest")(function* (
  sql: SqlClient.SqlClient,
  commandId: string,
  now: number,
  input: {
    readonly request: RequestRow;
    readonly state: Exclude<RequestState, "open">;
    /** The Reply, or why it failed or was cancelled. */
    readonly outcome: string;
    readonly endedBy: string;
    readonly turnId?: string;
    /** Tell nobody: the canceller, or a requester stopped in the same cascade (#50). */
    readonly quiet?: boolean;
    /** Tell none of these recipients: the canceller and the Threads a stop stops (#50). */
    readonly quietFor?: ReadonlySet<string>;
  },
) {
  const { request } = input;
  // Whichever ending commits first wins (#44, "Requests"): a later one, such as a Reply produced
  // after a cancel, stays on its turn and is not delivered.
  if ((yield* requestById(sql, request.request_id))?.state !== "open") return NOTHING();
  const stalledResolved = yield* resolveAttention(
    sql,
    { causeKeys: [stalledCause(request.request_id)] },
    `The Request ended: ${input.state}.`,
  );
  // An unanswered question's attention item goes when the question ends (#44, story 77).
  const resolved =
    request.kind === "question"
      ? [
          ...stalledResolved,
          ...(yield* resolveAttention(
            sql,
            { causeKeys: [questionCause(request.request_id)] },
            `The question ${input.state === "replied" ? "was answered" : `was ${input.state}`}.`,
          )),
        ]
      : stalledResolved;
  // A hook's create made with no parent asks for the user, but its Reply is the hook's business: its
  // `post-request-end` runs. A failure or cancel still reaches them (#187).
  const recipients = recipientsOf(request);
  const told =
    input.quiet === true || (input.state === "replied" && (yield* hookStarted(sql, request)))
      ? []
      : recipients.filter((recipient) => input.quietFor?.has(recipient) !== true);
  const quiet = told.length === 0;
  const ended = newEvent(RequestEnded, {
    requestId: request.request_id,
    state: input.state,
    outcome: input.outcome,
    endedBy: input.endedBy,
    turnId: input.turnId ?? null,
    ...(quiet ? { quiet: true } : {}),
  });
  // Any ending of an `all` batch may be its last, so each recipient's side always hears of it,
  // under its own lock, once this commits: the user's batch included (#147).
  const all = yield* inAllBatch(sql, request);
  // An `all` batch's ending may complete it for a recipient of another member (#771): whose
  // targets set their own `reply` may route each member elsewhere, so every recipient of the
  // batch hears of each ending.
  const batchRecipients = all
    ? [...new Set((yield* batchRequests(sql, request.batch_id!)).flatMap(recipientsOf))]
    : [];
  const effects = (all ? batchRecipients : told)
    .filter((recipient) => recipient !== "human" || all)
    .map((recipient) => sendEffect(request.request_id, "ending", recipient));
  if (all || !told.includes("human")) {
    return { events: [ended, ...resolved], effects } satisfies Planned;
  }
  const responder = yield* readThread(sql, request.responder);
  if (responder === undefined) {
    return { events: [ended, ...resolved], effects } satisfies Planned;
  }
  const received = yield* humanReceives(sql, commandId, now, {
    messageId: `reply:${request.request_id}`,
    sender: responder,
    body: endingText(request, input.state, input.outcome),
    what:
      input.state === "replied"
        ? `replied to your Request ${request.request_id}`
        : `could not finish your Request ${request.request_id}`,
  });
  return {
    events: [ended, ...resolved, ...received.events],
    effects: [...effects, ...received.effects],
  } satisfies Planned;
});

/** What the user reads for an ending in their inbox. A Thread's envelope adds the same header itself. */
export const endingText = (request: RequestRow, state: RequestState, outcome: string) =>
  state === "replied"
    ? `Reply to Request ${request.request_id} ("${firstLine(request.task)}"):\n\n${outcome}`
    : `Request ${request.request_id} ("${firstLine(request.task)}") ${state}: ${outcome}`;

/**
 * The open Requests whose ending a Thread receives, tasks and questions both. Each holds its
 * own Reply. A Request whose Reply goes elsewhere holds nothing of its creator's (#771).
 */
export const openOutgoing = (sql: SqlClient.SqlClient, threadId: string) =>
  sql<RequestRow>`
    SELECT * FROM requests
    WHERE state = 'open' AND ${receives(sql, "requests.recipients", threadId)}
    ORDER BY rowid
  `;

/**
 * The open Requests the Thread serves: those whose Message it has received. A turn's end stages
 * the deliveries the turn read before it asks, so they count. A question is never served this
 * way: only `regent_answer` or `regent answer` ends it, so a parent's final message never
 * answers one.
 */
export const servedRequests = (sql: SqlClient.SqlClient, threadId: string) =>
  sql<RequestRow>`
    SELECT r.* FROM requests r
    JOIN messages m ON m.request_id = r.request_id AND m.request_part = 'request'
    WHERE r.responder = ${threadId} AND r.state = 'open' AND r.kind = 'create'
      AND m.status = 'delivered'
    ORDER BY r.rowid
  `;

/** A turn as it ends, for the implicit Reply. */
export interface EndingTurn {
  readonly turnId: string;
  readonly outcome: "completed" | "interrupted" | "failed";
  readonly origin: TurnRow["origin"];
  readonly finalText: string | null;
  /** The harness reported background work that holds a Reply (`backgroundHolds`). */
  readonly backgroundPending: boolean;
}

/** Whether a Claude subagent the Thread started has not stopped. */
export const hasSubagentsOpen = (sql: SqlClient.SqlClient, threadId: string) =>
  sql`
    SELECT 1 FROM subagents WHERE thread_id = ${threadId} AND ended_at IS NULL LIMIT 1
  `.pipe(Effect.map((rows) => rows.length > 0));

/** Whether the turn answered a harness swap's ask for a brief (#851). */
const wroteBrief = (sql: SqlClient.SqlClient, turnId: string) =>
  sql`
    SELECT 1 FROM turns t JOIN messages m ON m.delivery_id = t.delivery_id
    WHERE t.turn_id = ${turnId} AND m.message_id LIKE ${`${BRIEF_MESSAGE}%`} LIMIT 1
  `.pipe(Effect.map((rows) => rows.length > 0));

/**
 * The implicit Reply (#44, "Requests"; ADR-0006's amendment): the ending turn's final message
 * becomes the Reply when all of these hold:
 * - the Thread serves exactly one open Request (`servedRequests`): the caller stages the
 *   deliveries the turn read first, the one that started it and on pi any prompt it accepted that
 *   folded into it, so their Requests count;
 * - the turn completed (not interrupted, failed, or cut off) with a final message;
 * - the user did not start it;
 * - the Thread has no open outgoing Requests (tasks or questions);
 * - no background subagent or background task the Thread started is pending;
 * - no wait the Thread started is pending (#714);
 * - the turn did not write a brief for a harness swap (#851).
 * Otherwise nothing: a later turn's end tries again.
 */
export const implicitReply = Effect.fn("requests.implicitReply")(function* (
  sql: SqlClient.SqlClient,
  commandId: string,
  now: number,
  threadId: string,
  turn: EndingTurn,
) {
  if (turn.outcome !== "completed" || turn.origin === "human" || turn.backgroundPending) {
    return NOTHING();
  }
  // A turn that said nothing is no answer: a `/compact` or other local command runs as a turn
  // that completes without an assistant message (#44, story 49).
  if (turn.finalText === null || turn.finalText.trim() === "") return NOTHING();
  const served = yield* servedRequests(sql, threadId);
  if (served.length !== 1) return NOTHING();
  if ((yield* openOutgoing(sql, threadId)).length > 0) return NOTHING();
  // A Claude subagent started and not yet stopped runs in the background: its hand-back starts
  // another turn, which may reply.
  if (yield* hasSubagentsOpen(sql, threadId)) return NOTHING();
  if (yield* wroteBrief(sql, turn.turnId)) return NOTHING();
  // A wait's end wakes the Thread with a Message, and the turn that acts on it may reply.
  if (yield* hasPendingWait(sql, threadId)) return NOTHING();
  return yield* endRequest(sql, commandId, now, {
    request: served[0]!,
    state: "replied",
    outcome: turn.finalText ?? "",
    endedBy: threadId,
    turnId: turn.turnId,
  });
});

/** The open Requests a Thread is the responder of, served or still on their way. */
export const openIncoming = (sql: SqlClient.SqlClient, threadId: string) =>
  sql<RequestRow>`
    SELECT * FROM requests WHERE responder = ${threadId} AND state = 'open' ORDER BY rowid
  `;

/** The Messages of these Requests still waiting in their responder's inbox, not yet handed over. */
const waitingRequestMessages = (sql: SqlClient.SqlClient, requestIds: ReadonlyArray<string>) =>
  requestIds.length === 0
    ? Effect.succeed([] as ReadonlyArray<string>)
    : sql<{ readonly message_id: string }>`
        SELECT message_id FROM messages
        WHERE request_part = 'request' AND status IN ('pending', 'held')
          AND ${sql.in("request_id", requestIds)}
      `.pipe(Effect.map((rows) => rows.map((row) => row.message_id)));

/**
 * Ends what an archived Thread leaves open (#44, stories 35 and 72):
 * - each `create` Request it was to answer fails, with the reason and its last assistant message;
 * - each question it asked is cancelled, since nobody waits for the answer any more;
 * - each question it was asked stays open for the user, who gets its `question-unanswered` item now.
 */
export const endRequestsOnArchive = Effect.fn("requests.endRequestsOnArchive")(function* (
  sql: SqlClient.SqlClient,
  commandId: string,
  now: number,
  threadId: string,
  reason: string,
) {
  const planned: Planned = { events: [], effects: [] };
  const add = (part: {
    readonly events: ReadonlyArray<NewEvent>;
    readonly effects?: ReadonlyArray<NewEffect>;
  }) => {
    planned.events.push(...part.events);
    planned.effects.push(...(part.effects ?? []));
  };
  const open = yield* sql<RequestRow>`
    SELECT * FROM requests
    WHERE (responder = ${threadId} OR (requester = ${threadId} AND kind = 'question'))
      AND state = 'open'
    ORDER BY rowid
  `;
  const failing = open.filter((request) => request.kind === "create");
  if (failing.length > 0) {
    const outcome = yield* withLastMessage(sql, threadId, reason);
    for (const request of failing) {
      add(
        yield* endRequest(sql, commandId, now, {
          request,
          state: "failed",
          outcome,
          endedBy: "regent",
        }),
      );
    }
  }
  for (const question of open.filter((request) => request.kind === "question")) {
    if (question.requester === threadId) {
      add(
        yield* endRequest(sql, commandId, now, {
          request: question,
          state: "cancelled",
          outcome: "The Thread that asked it was archived.",
          endedBy: "regent",
        }),
      );
    } else {
      add(yield* questionUnanswered(sql, commandId, now, question, "its parent was archived"));
    }
  }
  return planned;
});

/** A failure's outcome: the reason, then the Thread's last assistant message, if it has one. */
const withLastMessage = Effect.fn("requests.withLastMessage")(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  reason: string,
) {
  const last = (yield* sql<{ readonly final_text: string | null }>`
    SELECT final_text FROM turns
    WHERE thread_id = ${threadId} AND final_text IS NOT NULL AND final_text <> ''
    ORDER BY started_at DESC, rowid DESC LIMIT 1
  `)[0]?.final_text;
  return last === undefined || last === null
    ? reason
    : `${reason}\n\nIts last assistant message:\n\n${last}`;
});

/**
 * Fails the open `create` Requests a live Thread is the responder of, when it can no longer answer
 * them by itself: it hit the crash-loop cap, or lost a session regent cannot re-seed on its own
 * (on hold) (#44, story 35; #50). The failure carries the reason and its last assistant message.
 * Their Messages still waiting leave its inbox, so the user's next word does not hand it work that
 * already ended. Questions it was asked stay open: the user can still answer them.
 */
export const failServedRequests = Effect.fn("requests.failServedRequests")(function* (
  sql: SqlClient.SqlClient,
  commandId: string,
  now: number,
  threadId: string,
  reason: string,
) {
  const open = (yield* openIncoming(sql, threadId)).filter((request) => request.kind === "create");
  if (open.length === 0) return NOTHING();
  const outcome = yield* withLastMessage(sql, threadId, reason);
  const planned: Planned = { events: [], effects: [] };
  for (const request of open) {
    const ended = yield* endRequest(sql, commandId, now, {
      request,
      state: "failed",
      outcome,
      endedBy: "regent",
    });
    planned.events.push(...ended.events);
    planned.effects.push(...ended.effects);
  }
  const waiting = yield* waitingRequestMessages(
    sql,
    open.map((request) => request.request_id),
  );
  if (waiting.length > 0) {
    planned.events.push(
      newEvent(MessageFailed, { messageIds: waiting, reason: `Its Request failed: ${reason}` }),
    );
  }
  return planned;
});

/**
 * The Request a question is about: the one its asker serves, else the last it was sent before
 * asking. Undefined when it serves none.
 */
export const questionConcerns = (sql: SqlClient.SqlClient, question: RequestRow) =>
  sql<{ readonly request_id: string; readonly task: string }>`
    SELECT request_id, task FROM requests
    WHERE responder = ${question.requester} AND kind = 'create'
      AND created_at <= ${question.created_at}
    ORDER BY state = 'open' DESC, rowid DESC LIMIT 1
  `.pipe(Effect.map((rows) => rows[0]));

/** The cause key of a question's `question-unanswered` attention item. */
const questionCause = (requestId: string) => `question-unanswered:${requestId}`;

/**
 * Opens a question's `question-unanswered` attention item, once (#44, story 72): after
 * `question_attention_after_seconds`, or at once when its parent cannot be woken for it (`why`).
 */
export const questionUnanswered = Effect.fn("requests.questionUnanswered")(function* (
  sql: SqlClient.SqlClient,
  commandId: string,
  now: number,
  question: RequestRow,
  why: string,
) {
  const threads = yield* readThreads(sql, [question.requester, question.responder]);
  const label = (id: string) => {
    if (id === "human") return "you";
    const row = threads.find((candidate) => candidate.thread_id === id);
    return row === undefined ? id : qualifiedName(row);
  };
  return yield* openAttention(sql, commandId, now, {
    kind: "question-unanswered",
    threadId: question.requester,
    causeKey: questionCause(question.request_id),
    requestId: question.request_id,
    summary: `${label(question.requester)} asked ${label(question.responder)} a question (${question.request_id}) that is still unanswered, because ${why}: ${firstLine(question.task)}`,
    hint: `Read it with \`regent requests\`, and answer it with \`regent answer ${question.request_id} "..."\`.`,
  });
});

/**
 * Ends every open Request the Thread is the responder of as cancelled, for a stop (#50): the one
 * it serves and those still on their way to it, and the questions it asked. Each requester hears who cancelled it and why,
 * like a Reply, unless it is in `quiet` (the canceller, or a Thread the same stop stops). Returns
 * the cancelled Requests, and their Messages still in the inbox, for the stop to withdraw.
 */
export const cancelRequestsTo = Effect.fn("requests.cancelRequestsTo")(function* (
  sql: SqlClient.SqlClient,
  commandId: string,
  now: number,
  threadId: string,
  input: {
    readonly endedBy: string;
    readonly outcome: string;
    readonly quiet: ReadonlySet<string>;
  },
) {
  const open = yield* openIncoming(sql, threadId);
  const planned: Planned = { events: [], effects: [] };
  for (const request of open) {
    const ended = yield* endRequest(sql, commandId, now, {
      request,
      state: "cancelled",
      outcome: input.outcome,
      endedBy: input.endedBy,
      quietFor: input.quiet,
    });
    planned.events.push(...ended.events);
    planned.effects.push(...ended.effects);
  }
  const waiting = yield* waitingRequestMessages(
    sql,
    open.map((request) => request.request_id),
  );
  // Its own open questions (#51): nobody waits for their answers now. It asked them, so it is
  // never told; the parent asked sees them end.
  const asked = yield* sql<RequestRow>`
    SELECT * FROM requests
    WHERE requester = ${threadId} AND kind = 'question' AND state = 'open' ORDER BY rowid
  `;
  for (const question of asked) {
    const ended = yield* endRequest(sql, commandId, now, {
      request: question,
      state: "cancelled",
      outcome: input.outcome,
      endedBy: input.endedBy,
      quiet: true,
    });
    planned.events.push(...ended.events);
    planned.effects.push(...ended.effects);
  }
  const unasked = yield* waitingRequestMessages(
    sql,
    asked.map((question) => question.request_id),
  );
  return { ...planned, cancelled: open, waiting: [...waiting, ...unasked] };
});

/**
 * Whether the background work a Claude Stop hook lists holds a Reply: a background subagent or
 * task does; a background shell or Monitor does not, since it is as often a dev server or a
 * watcher as a wait (t3code `backgroundWorkKindHoldsCompletion`). An entry whose kind regent
 * cannot read holds, so an unknown kind never cuts a Reply short.
 */
export const backgroundHolds = (tasks: unknown): boolean => {
  if (!Array.isArray(tasks)) return false;
  return tasks.some((task) => {
    if (task === null || typeof task !== "object") return true;
    const record = task as Record<string, unknown>;
    const kind = [record["type"], record["kind"], record["task_type"]].find(
      (value): value is string => typeof value === "string",
    );
    if (kind === undefined) return true;
    return !/bash|shell|command|monitor/i.test(kind);
  });
};

const stalledCause = (requestId: string) => `request-stalled:${requestId}`;

/**
 * The open Requests that have stalled (#44, "Requests"; #49): open at least `afterMs`, with a
 * responder that is idle (no turn running, no delivery on its way) and with nothing holding its
 * Reply (no open outgoing Request, Claude subagent, pending wait, or background work its last turn
 * reported), and no `request-stalled` item open for them yet.
 */
export const stalledRequests = (sql: SqlClient.SqlClient, now: number, afterMs: number) =>
  sql<RequestRow>`
    SELECT r.* FROM requests r
    JOIN threads t ON t.thread_id = r.responder AND t.archived_at IS NULL
    WHERE r.state = 'open' AND r.created_at <= ${now - afterMs}
      AND NOT EXISTS (
        SELECT 1 FROM attention_items a
        WHERE a.cause_key = 'request-stalled:' || r.request_id AND a.resolved_at IS NULL
      )
      AND NOT EXISTS (
        SELECT 1 FROM turns u WHERE u.thread_id = r.responder AND u.status = 'open'
      )
      AND NOT EXISTS (
        SELECT 1 FROM deliveries d
        WHERE d.thread_id = r.responder AND d.status IN ('scheduled', 'sent')
      )
      AND NOT EXISTS (
        SELECT 1 FROM requests o
        WHERE o.state = 'open'
          AND EXISTS (SELECT 1 FROM json_each(o.recipients) w WHERE w.value = r.responder)
      )
      AND NOT EXISTS (
        SELECT 1 FROM subagents s WHERE s.thread_id = r.responder AND s.ended_at IS NULL
      )
      AND COALESCE((
        SELECT u.background_pending FROM turns u WHERE u.thread_id = r.responder
        ORDER BY u.started_at DESC, u.rowid DESC LIMIT 1
      ), 0) = 0
    ORDER BY r.rowid
  `.pipe(
    Effect.flatMap((rows) =>
      Effect.filter(rows, (row) => Effect.map(hasPendingWait(sql, row.responder), (held) => !held)),
    ),
  );

/** Opens a `request-stalled` item for each Request that has stalled (`stalledRequests`). */
export const openStalled = Effect.fn("requests.openStalled")(function* (
  sql: SqlClient.SqlClient,
  commandId: string,
  now: number,
  stalled: ReadonlyArray<RequestRow>,
) {
  const planned: Planned = { events: [], effects: [] };
  for (const request of stalled) {
    const threads = yield* readThreads(sql, [request.requester, request.responder]);
    const label = (id: string) => {
      const row = threads.find((candidate) => candidate.thread_id === id);
      return row === undefined ? id : qualifiedName(row);
    };
    const responder = label(request.responder);
    const requester = request.requester === "human" ? "Your" : `${label(request.requester)}'s`;
    const minutes = Math.floor((now - request.created_at) / 60_000);
    const raised = yield* openAttention(sql, commandId, now, {
      kind: "request-stalled",
      threadId: request.responder,
      causeKey: stalledCause(request.request_id),
      requestId: request.request_id,
      summary: `${requester} Request ${request.request_id} ("${firstLine(request.task)}") to ${responder} has been open ${minutes} minutes, and ${responder} is idle with nothing holding its Reply.`,
      hint: `See where it stopped with \`regent show ${responder}\`, then nudge it with \`regent send ${responder} "..."\`. This clears when it starts a turn or the Request ends.`,
    });
    planned.events.push(...raised.events);
  }
  return planned;
});

/** The responder started a turn, so its Requests are no longer stalled (#49). */
export const responderStarted = (sql: SqlClient.SqlClient, threadId: string) =>
  resolveAttention(sql, { threadId, kinds: ["request-stalled"] }, "Its responder started a turn.");
