/**
 * Requests (#48): the record of every Request, how a Request and its ending reach their Threads,
 * and the queries behind `regent_request` and `regent requests`.
 *
 * A Request opens in the command that creates it (`thread.create`), which enqueues an effect;
 * the effect asks the responder's Thread to queue it (`request.deliver`, under that Thread's
 * lock), so a daemon restart between the two only delays it: the replay-safe effect is requeued.
 * Its ending goes back the same way to a requester Thread, as a Message that never spends the
 * Wake budget. The lifecycle rules themselves are helpers the owning deciders call
 * (`requests.ts`).
 *
 * Reply delivery (#49). An ending waits in the requester's inbox, and an effect then asks the
 * requester to deliver every ending waiting there at once (`REQUEST_ENDINGS_DELIVER`), so endings
 * that arrive together go out together:
 * - an idle requester wakes with them, in one prompt;
 * - a busy one with a running turn its harness and mode can steer (headless, or attached pi and
 *   Codex) gets them steered into that turn, in one steer, with each responder's earlier waiting
 *   Messages ahead of its ending, since order is per sender (amendment 14 of #1);
 * - otherwise they wait, and the turn's end delivers them with the rest of the inbox.
 * Endings never spend the Wake budget, so it never holds them. One prompt inlines at most 16 KB
 * of them (`envelope.ts`).
 *
 * The `all` wake policy (#147). An ending of an `all` batch waits in the inbox, and no delivery
 * takes it until the batch is complete (`batchAwaits`). Completion is read from committed rows
 * under the requester's lock (`human` for the user), never from what one command ends: every ending,
 * even one nobody is told of, arrives there after its own commit, so the last to arrive sees the
 * batch complete, whichever commands ended its Requests, and across a restart.
 *
 * `regent_fail` (#389; ADR-0006, "Amendment: a responder can fail its Request") ends the Request
 * its caller serves as failed, by that responder, under the caller's lock. It is refused while the
 * caller's own Requests are open, so no child goes on working for a Request that has failed. The
 * turn's end then finds nothing served, so the implicit Reply does nothing.
 *
 * Questions (#51) are Requests of kind `question`, from a Thread to its parent, or to the user without
 * one. `question.ask` opens one under the asker's lock, with a timer effect that opens its
 * `question-unanswered` attention item if it is still open after
 * `question_attention_after_seconds`; its delivery to the parent opens that item at once when the
 * parent cannot be woken for it (Wake budget spent, blocked on an approval, archived).
 * `question.answer` runs under the asker's lock too, so of two answers the first wins and the
 * second is refused with who answered. The user or any agent but the asker may answer (ADR-0020).
 *
 * `request-stalled` (#44, "Requests"): each Request a Thread serves gets a watch (an outbox
 * effect that runs again, #343) once it is `request_attention_after_seconds` old, and every minute
 * after while it is open. A watch that finds its Request open past the threshold, with a responder
 * idle and nothing holding its Reply, dispatches `REQUEST_STALLED_CHECK`, which opens its item.
 * The item resolves when the Request ends (`endRequest`) or the responder starts a turn
 * (`responderStarted`, called where the headless module starts turns).
 *
 * Prior art, t3code at commit 73c1866: `OrchestratorMcpService` serves `delegate_task` and
 * `task_status` from one projection of tasks; regent's Request record plays that part.
 * `planDelegatedCompletionDelivery` (`Orchestrator.ts:15559-15760`) folds completions into one
 * queued wake while that wake has not started, and steers into a live run. Deviations:
 * - t3code folds a completion into the parent's already-queued wake run; regent's inbox holds
 *   endings as Messages, and one effect per arrival delivers whatever waits, which delivers them
 *   together the same way without editing a delivery that may already be on its way.
 * - t3code has no batch: completions arriving close together share one wake, but nothing holds
 *   one back for another. regent's `all` batch holds every ending until the last (#147).
 * - t3code has no attention model; its `request-stalled` counterpart is none. The check follows
 *   the quiescence rule (`delegatedTaskProgress`) for what holds a Reply.
 * - t3code's child asks through the harness's own question tool, and
 *   `DelegatedTaskQuestionReactor` wakes the parent to answer it with `t3_pending_request respond`;
 *   regent has a dedicated `regent_ask`, since a headless native question has nobody to answer it,
 *   and redirects the native tools to it (#44, "questions").
 */
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { AgentCredentials, authenticateAgent } from "../adapters/agentIdentity.ts";
import { pendingApprovals } from "../approvals/approvals.ts";
import { humanReceives } from "../attention/AttentionModule.ts";
import * as Config from "../config/Config.ts";
import { isArchived, isLive, readThread, readThreads } from "../threads/row.ts";
import { liveDescendants, type TreeThread } from "../threads/tree.ts";
import { qualifiedName } from "../threads/vocabulary.ts";
import { stopCascade } from "./stop.ts";
import {
  actorOf,
  command,
  CommandRejected,
  DaemonEngine,
  effect,
  type HookPrincipal,
  hookSenderOf,
  again,
  type ModuleFactory,
  type NewEffect,
  projector,
  query,
  reaction,
  stage,
  stream,
} from "../engine/Module.ts";
import { isEvent, newEvent } from "../engine/Event.ts";
import type { HarnessRegistry } from "../harness/HarnessRegistry.ts";
import * as Accounts from "../headless/accounts.ts";
import * as Decisions from "../headless/decisions.ts";
import * as Inbox from "../headless/inbox.ts";
import { contextReminder } from "./reminder.ts";
import {
  inAllBatch,
  endingText,
  batchById,
  batchRequests,
  type BatchRow,
  endRequest,
  firstLine,
  openRequest,
  openOutgoing,
  openStalled,
  questionUnanswered,
  servedRequests,
  stalledRequests,
  REQUEST_DELIVER,
  RequestEnded,
  BatchOpened,
  RequestOpened,
  REQUEST_SEND_EFFECT,
  REQUEST_STALL_WATCH_EFFECT,
  type RequestRow,
  receives,
  recipientsColumn,
  recipientsOf,
  requestById,
  RequestSummarized,
  summaryLine,
} from "./requests.ts";
import { commandOperation, NoResult } from "../engine/Operation.ts";
import {
  QUESTION_ANSWER,
  QUESTION_ASK,
  QuestionAnswer,
  QuestionAsk,
  REQUEST_CANCEL,
  REQUEST_CONTEXT,
  REQUEST_FAIL,
  REQUEST_GET,
  REQUEST_LIST,
  REQUEST_SUMMARIZE,
  REQUEST_WAIT,
  RequestCancel,
  RequestContext,
  RequestFail,
  RequestGet,
  RequestList,
  RequestSummarize,
  RequestWait,
  type WaitEvent,
  THREAD_STOP,
  ThreadStop,
} from "./operations.ts";

/** A question's timer ran out: opens its attention item if it is still open. */
const QUESTION_OVERDUE = "question.overdue";
const QUESTION_TIMER_EFFECT = "question.timer";
/** Delivers every Request ending waiting in a Thread's inbox: steered, prompted, or left. */
const REQUEST_ENDINGS_DELIVER = "request.endings.deliver";
const REQUEST_ENDINGS_EFFECT = "request.endings";
/** Opens `request-stalled` for each Request that has stalled. */
const REQUEST_STALLED_CHECK = "request.stalled.check";
/** How often a Request's watch looks again once it is past the threshold. */
const STALLED_CHECK_INTERVAL = Duration.minutes(1);
/** At daemon start, watches every open Request, including one an older build left unwatched. */
const REQUEST_STALL_WATCH_ALL = "request.stall-watch-all";

const DeliverPayload = Schema.Struct({ requestId: Schema.String });
const OverduePayload = Schema.Struct({ requestId: Schema.String });
const RequestDeliver = commandOperation(REQUEST_DELIVER, {
  payload: DeliverPayload,
  result: NoResult,
});
const QuestionOverdue = commandOperation(QUESTION_OVERDUE, {
  payload: OverduePayload,
  result: NoResult,
});
const RequestEndingsDeliver = commandOperation(REQUEST_ENDINGS_DELIVER, {
  payload: Schema.Struct({}),
  result: NoResult,
});
const RequestStalledCheck = commandOperation(REQUEST_STALLED_CHECK, {
  payload: Schema.Struct({}),
  result: NoResult,
});
const RequestStallWatchAll = commandOperation(REQUEST_STALL_WATCH_ALL, {
  payload: Schema.Struct({}),
  result: NoResult,
});
const SendEffectPayload = Schema.Struct({ requestId: Schema.String, to: Schema.String });

/** What `regent_ask` tells the asker to do next (#44, story 64). */
const ASK_NEXT =
  "The answer will wake you. Do not poll or wait. Continue what you can without it, and end your turn when nothing is left.";

const reject = (reason: string) => Effect.fail(new CommandRejected({ reason }));

/** Asks the command's Thread to deliver the Request endings waiting in its inbox. */
const endingsEffect = (commandId: string) => ({
  id: `effect:request-endings:${commandId}`,
  type: REQUEST_ENDINGS_EFFECT,
  payload: {},
});

/** A Request party as the user's views name it: `human`, or the Thread as `project:name`. */
const partyLabel = (named: ReadonlyMap<string, string>, id: string) =>
  id === "human" ? "human" : (named.get(id) ?? id);

/** What a cancel says of one Request: an open one is cancelled by it, an ended one reports how. */
const cancelStatus = (request: RequestRow) =>
  request.state === "open"
    ? { status: "cancelled" as const, requestId: request.request_id, outcome: null }
    : {
        status: `already ${request.state}` as const,
        requestId: request.request_id,
        outcome: request.outcome,
      };

const iso = (millis: number | null) =>
  millis === null ? null : DateTime.formatIso(DateTime.makeUnsafe(millis));

export interface RequestsModuleOptions {
  readonly configDir: string;
  readonly harnesses: HarnessRegistry;
}

/** The configured stall threshold, or the default when the config is invalid. */
const stalledAfterMs = (configDir: string) => {
  const settings = Config.load(configDir).settings;
  const seconds =
    "problem" in settings
      ? Config.DEFAULT_SETTINGS.requestAttentionAfterSeconds
      : settings.requestAttentionAfterSeconds;
  return seconds * 1000;
};

export const makeRequestsModule: (options: RequestsModuleOptions) => ModuleFactory = Effect.fn(
  "RequestsModule.makeRequestsModule",
)(function* (options) {
  const sql = yield* SqlClient.SqlClient;
  const engine = yield* DaemonEngine;
  const decisions = Decisions.make(sql);
  const inbox = Inbox.make(sql, options.configDir, options.harnesses);
  const accounts = Accounts.make(sql, options.configDir, options.harnesses);
  const { readModel } = decisions;

  /**
   * The open Requests that have stalled, but for those whose responder waits for its paused
   * account (#425): it is not stuck, and its pause has an attention item of its own.
   */
  const stalled = Effect.fn("RequestsModule.stalled")(function* (now: number) {
    const rows = yield* stalledRequests(sql, now, stalledAfterMs(options.configDir));
    return yield* Effect.filter(rows, (row) =>
      accounts.pauseOf(row.responder).pipe(Effect.map((pause) => pause === undefined)),
    );
  });

  /**
   * Delivers the Request endings waiting in the Thread's inbox, all at once, as a steer of them
   * would go (`Inbox.offer`): a prompt for an idle Thread, a steer into a running turn regent
   * can reach, or nothing, for the turn's end to deliver.
   */
  const deliverEndings = Effect.fn("RequestsModule.deliverEndings")(function* (
    commandId: string,
    threadId: string,
  ) {
    const endings = (yield* readModel.inbox(threadId)).filter(
      (message) => Inbox.deliverable(message) && message.request_part === "ending",
    );
    const offered = yield* inbox.offer(
      commandId,
      threadId,
      new Set(endings.map((message) => message.sender)),
    );
    yield* stage(offered.events);
    return { effects: offered.effects };
  });

  /**
   * The user's `all` batch, once complete: one `message-to-human` item with every ending they are told of
   * (#147, story 43). Runs on the `human` lock key, so of two endings arriving together, the later
   * sees the batch complete and the item is raised once.
   */
  const deliverBatchToHuman = Effect.fn("RequestsModule.deliverBatchToHuman")(function* (
    commandId: string,
    now: number,
    request: RequestRow,
  ) {
    const batchId = request.batch_id;
    if (batchId === null || !(yield* inAllBatch(sql, request))) return {};
    const batch = yield* batchRequests(sql, batchId);
    if (!batch.some((member) => recipientsOf(member).includes("human"))) return {};
    if (batch.some((member) => member.state === "open")) return {};
    const messageId = `batch:${batchId}`;
    if ((yield* sql`SELECT 1 FROM human_messages WHERE message_id = ${messageId}`).length > 0) {
      return {};
    }
    // The user hears of the endings they receive: in a batch whose targets set their own `reply`,
    // maybe not all of them (#771).
    const told = batch.filter(
      (member) =>
        member.quiet === 0 && member.ended_by !== "human" && recipientsOf(member).includes("human"),
    );
    // Nothing they are told of: every ending was their own stop.
    if (told.length === 0) return {};
    const responders = yield* readThreads(
      sql,
      told.map((member) => member.responder),
    );
    // A Thread row outlives its archive, so the first responder is always found.
    const first = responders.find((row) => row.thread_id === told[0]!.responder);
    if (first === undefined) return {};
    const others = told.length - 1;
    const received = yield* humanReceives(sql, commandId, now, {
      messageId,
      sender: first,
      body: [
        `Batch ${batchId} is complete: all ${batch.length} of its Requests have ended.${
          told.length === batch.length
            ? ""
            : ` ${told.length} ending${told.length === 1 ? " follows" : "s follow"}; you already know how the other ${batch.length - told.length} ended.`
        }`,
        ...told.map((member) => endingText(member, member.state, member.outcome ?? "")),
      ].join("\n\n"),
      what: `${others === 0 ? "" : `and ${others} other${others === 1 ? "" : "s"} `}ended the Requests of your batch ${batchId}`,
    });
    yield* stage(received.events);
    return { effects: received.effects };
  });

  /** A Request's watch, first due once the Request is the threshold old. */
  const stallWatch = (
    request: { readonly requestId: string; readonly responder: string; readonly createdAt: number },
    now: number,
  ): NewEffect => ({
    id: `effect:stall-watch:${request.requestId}`,
    type: REQUEST_STALL_WATCH_EFFECT,
    payload: { requestId: request.requestId },
    delayMs: Math.max(0, request.createdAt + stalledAfterMs(options.configDir) - now),
    threadId: request.responder,
  });

  /** Dispatches the check when the watched Request has stalled, so it opens its item. */
  const executeStallWatch = Effect.fn("RequestsModule.executeStallWatch")(
    function* (requestId: string) {
      const request = yield* requestById(sql, requestId);
      if (request?.state !== "open") return;
      const now = yield* Clock.currentTimeMillis;
      if ((yield* stalled(now)).some((row) => row.request_id === requestId)) {
        yield* engine.dispatch({
          commandId: `request-stalled:${requestId}:${now}`,
          type: REQUEST_STALLED_CHECK,
          payload: {},
        });
      }
      return again(STALLED_CHECK_INTERVAL);
    },
    // A watch that failed would stop for good after its retries: watch on.
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not check a Request for a stall", {
        cause: Cause.pretty(cause),
      }).pipe(Effect.as(again(STALLED_CHECK_INTERVAL))),
    ),
  );
  /** The daemon settings, or the defaults while `config.toml` is invalid. */
  const loadSettings = () => {
    const settings = Config.load(options.configDir).settings;
    return "problem" in settings ? Config.DEFAULT_SETTINGS : settings;
  };

  const labels = Effect.fn("RequestsModule.labels")(function* (ids: ReadonlyArray<string>) {
    const threadIds = [...new Set(ids)].filter((id) => id !== "human" && id !== "regent");
    const rows = yield* readThreads(sql, threadIds);
    return new Map(rows.map((row) => [row.thread_id, qualifiedName(row)] as const));
  });

  const views = Effect.fn("RequestsModule.views")(function* (rows: ReadonlyArray<RequestRow>) {
    const now = yield* Clock.currentTimeMillis;
    const named = yield* labels(
      rows.flatMap((row) => [row.requester, row.responder, ...recipientsOf(row)]),
    );
    const label = (id: string) => partyLabel(named, id);
    return rows.map((row) => ({
      id: row.request_id,
      kind: row.kind,
      requester: label(row.requester),
      requesterId: row.requester === "human" ? null : row.requester,
      responder: label(row.responder),
      responderId: row.responder,
      recipients: recipientsOf(row).map(label),
      task: row.task,
      firstLine: firstLine(row.task),
      summary: row.summary,
      batchId: row.batch_id,
      state: row.state,
      outcome: row.outcome,
      endedBy: row.ended_by === null ? null : label(row.ended_by),
      createdAt: iso(row.created_at)!,
      endedAt: iso(row.ended_at),
      ageSeconds: Math.max(0, Math.round(((row.ended_at ?? now) - row.created_at) / 1000)),
    }));
  });

  const batchView = Effect.fn("RequestsModule.batchView")(function* (batch: BatchRow) {
    const requests = yield* views(yield* batchRequests(sql, batch.batch_id));
    const named = yield* labels([batch.requester]);
    return {
      batchId: batch.batch_id,
      requester: partyLabel(named, batch.requester),
      requesterId: batch.requester === "human" ? null : batch.requester,
      wake: batch.wake_policy,
      complete: requests.every((request) => request.state !== "open"),
      createdAt: iso(batch.created_at)!,
      requests,
    };
  });

  /** The responder Threads of open Requests, each once, or why one cannot be stopped. */
  const responders = Effect.fn("RequestsModule.responders")(function* (
    requests: ReadonlyArray<RequestRow>,
  ) {
    const threads: Array<TreeThread> = [];
    for (const request of requests) {
      if (threads.some((thread) => thread.thread_id === request.responder)) continue;
      const thread = yield* readThread(sql, request.responder);
      if (thread === undefined) {
        return { missing: `Request ${request.request_id} has no responder Thread.` };
      }
      threads.push(thread);
    }
    return { threads };
  });

  /** What a cancel of `id` covers: a batch and every Request in it, or one Request. */
  const cancelTarget = Effect.fn("RequestsModule.cancelTarget")(function* (id: string) {
    const batch = yield* batchById(sql, id);
    if (batch !== undefined) return { batch, requests: yield* batchRequests(sql, id) };
    const request = yield* requestById(sql, id);
    return { batch, requests: request === undefined ? [] : [request] };
  });

  /** The locks a cancel takes: the subtree of each open Request's responder. */
  const cancelLocks = Effect.fn("RequestsModule.cancelLocks")(function* (id: string) {
    const { requests } = yield* cancelTarget(id);
    const open = requests.filter((request) => request.state === "open");
    const subtrees = yield* Effect.forEach(open, (request) => subtreeIds(request.responder));
    return [...new Set(subtrees.flat())];
  });

  /**
   * Who a stop is recorded as: the asker, or a hook acting with the user's reach. A hook is not its
   * requester, so the Request's ending still reaches the user (#187).
   */
  const stopper = (asking: string, hook: HookPrincipal | undefined) =>
    hook === undefined ? asking : hookSenderOf(hook.name);

  /** Who asks: the user, or the Thread the credentials prove. */
  const asker = (from: AgentCredentials | undefined) =>
    from === undefined
      ? Effect.succeed("human")
      : authenticateAgent(sql, from).pipe(Effect.map((thread) => thread.thread_id));

  /**
   * Whether `asking` may cancel these Requests (#771): it sent them, receives the Reply of one, or
   * created the responder of one.
   */
  const mayCancel = Effect.fn("RequestsModule.mayCancel")(function* (
    asking: string,
    batch: BatchRow | undefined,
    requests: ReadonlyArray<RequestRow>,
  ) {
    if (batch?.requester === asking) return true;
    if (
      requests.some(
        (request) => request.requester === asking || recipientsOf(request).includes(asking),
      )
    ) {
      return true;
    }
    const responders = yield* readThreads(
      sql,
      requests.map((request) => request.responder),
    );
    return responders.some((row) => row.creator === asking);
  });

  /** A Thread and its live subtree: the locks a stop of it takes. */
  const subtreeIds = (threadId: string) =>
    liveDescendants(sql, threadId).pipe(
      Effect.map((rows) => [threadId, ...rows.map((row) => row.thread_id)]),
    );

  /** Stages a stop cascade of each root, and returns the rest of the decision. */
  const decideStop = Effect.fn("RequestsModule.decideStop")(function* (
    commandId: string,
    now: number,
    roots: ReadonlyArray<TreeThread>,
    by: string,
    reason: string | undefined,
  ) {
    const cascade = yield* stopCascade(sql, commandId, now, { roots, by, reason });
    return {
      cascade,
      decision: {
        effects: cascade.effects,
        cancelPendingEffects: cascade.cancelPendingEffects,
      },
    };
  });

  return {
    name: "requests",
    // Watches every open Request, as one open across a daemon restart has none from an older
    // build. A watch already enqueued is kept, its id being the Request's.
    recover: engine
      .dispatch({
        commandId: `request-stall-watch-all:${SecureRandom.uuidV4Unsafe()}`,
        type: REQUEST_STALL_WATCH_ALL,
        payload: {},
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not watch the open Requests", { cause: Cause.pretty(cause) }),
        ),
        Effect.asVoid,
      ),
    reactions: [
      reaction(RequestOpened, (event) =>
        Effect.succeed(
          event.payload.responder === "human"
            ? []
            : [stallWatch({ ...event.payload, createdAt: event.occurredAt }, event.occurredAt)],
        ),
      ),
    ],
    commands: {
      [REQUEST_STALL_WATCH_ALL]: command(RequestStallWatchAll, (_command, { now }) =>
        Effect.gen(function* () {
          const open = yield* sql<{
            readonly request_id: string;
            readonly responder: string;
            readonly created_at: number;
          }>`
            SELECT request_id, responder, created_at FROM requests
            WHERE state = 'open' AND responder != 'human'
          `;
          return {
            effects: open.map((row) =>
              stallWatch(
                { requestId: row.request_id, responder: row.responder, createdAt: row.created_at },
                now,
              ),
            ),
          };
        }),
      ),
      /**
       * Stops a Thread and its subtree (#44, "Cancel and stop"). The user and any agent may stop
       * any Thread (ADR-0020), except an agent itself, which ends its turn instead.
       */
      [THREAD_STOP]: command(
        ThreadStop,
        ({ commandId, threadId, payload, hook }, { now }) =>
          Effect.gen(function* () {
            if (threadId === undefined) return yield* reject("Stop needs a Thread.");
            const target = yield* readThread(sql, threadId);
            if (target === undefined) return yield* reject(`No Thread has id ${threadId}.`);
            const targetLabel = qualifiedName(target);
            if (isArchived(target)) {
              return yield* reject(
                `Thread ${targetLabel} is archived, so there is nothing to stop.`,
              );
            }
            const asking = yield* asker(payload.from);
            if (asking === threadId) {
              return yield* reject(
                "A Thread cannot stop itself with regent_stop: end your turn instead.",
              );
            }
            const { cascade, decision } = yield* decideStop(
              commandId,
              now,
              [target],
              stopper(asking, hook),
              payload.reason,
            );
            return {
              ...decision,
              result: {
                stopped: cascade.stopped,
                cancelled: cascade.cancelled,
              },
            };
          }),
        {
          lockThreads: ({ threadId }) =>
            threadId === undefined ? Effect.succeed([]) : subtreeIds(threadId),
        },
      ),
      /**
       * `regent_cancel` (#44, "Cancel and stop"; #148): the requester, a recipient of its Reply, or
       * the creator of its responder may cancel a Request, or a batch (#771), and the cancel stops the responder of each Request still open, in one cascade.
       * A Request that already ended reports how, with its outcome, so a Reply that arrived first
       * is never lost (story 56). The canceller is never woken.
       */
      [REQUEST_CANCEL]: command(
        RequestCancel,
        ({ commandId, payload, hook }, { now }) =>
          Effect.gen(function* () {
            const asking = yield* asker(payload.from);
            const { batch, requests } = yield* cancelTarget(payload.requestId);
            if (!(yield* mayCancel(asking, batch, requests))) {
              const what = batch === undefined ? "Request" : "batch";
              return yield* reject(
                `No ${what} ${payload.requestId} that you may cancel: only its requester, a recipient of its Reply, or the creator of its responder may. regent_request lists yours.`,
              );
            }
            const roots = yield* responders(requests.filter((request) => request.state === "open"));
            if ("missing" in roots) return yield* reject(roots.missing);
            const stop =
              roots.threads.length === 0
                ? undefined
                : yield* decideStop(
                    commandId,
                    now,
                    roots.threads,
                    stopper(asking, hook),
                    payload.reason,
                  );
            const stopped = stop?.cascade.stopped ?? [];
            const statuses = requests.map(cancelStatus);
            return {
              ...stop?.decision,
              result:
                batch === undefined
                  ? { ...statuses[0]!, stopped }
                  : { batchId: batch.batch_id, requests: statuses, stopped },
            };
          }),
        {
          lockThreads: ({ payload }) => cancelLocks(payload.requestId),
        },
      ),
      [REQUEST_FAIL]: command(RequestFail, ({ commandId, threadId, payload }, { now }) =>
        Effect.gen(function* () {
          const responder = yield* authenticateAgent(sql, payload.from);
          if (responder.thread_id !== threadId) {
            return yield* reject("An agent fails a Request from its own Thread.");
          }
          const reason = payload.reason.trim();
          if (reason === "") return yield* reject("regent_fail needs a `reason`: why you can't.");
          // A Thread serves at most one Request: every create makes a new Thread.
          const request = (yield* servedRequests(sql, threadId))[0];
          if (request === undefined) return yield* reject("You aren't serving a Request.");
          const outgoing = yield* openOutgoing(sql, threadId);
          if (outgoing.length > 0) {
            return yield* reject(
              `You have open Requests (${outgoing.map((request) => request.request_id).join(", ")}). Cancel them with regent_cancel, or wait for them, first.`,
            );
          }
          const turn = yield* readModel.openTurn(threadId);
          const ended = yield* endRequest(sql, commandId, now, {
            request,
            state: "failed",
            outcome: reason,
            endedBy: threadId,
            ...(turn === undefined ? {} : { turnId: turn.turn_id }),
          });
          yield* stage(ended.events);
          return { effects: ended.effects, result: { requestId: request.request_id } };
        }),
      ),
      [REQUEST_SUMMARIZE]: command(RequestSummarize, ({ payload }) =>
        Effect.gen(function* () {
          yield* asker(payload.from);
          const { requestId } = payload;
          const request = yield* requestById(sql, requestId);
          if (request === undefined) return yield* reject(`No Request ${requestId}.`);
          const summary = summaryLine(payload.summary);
          if (summary === "") return yield* reject("The summary is empty.");
          // Written once: a slow hook never replaces what somebody else gave meanwhile.
          if (request.summary !== null) {
            return {
              result: { requestId, summary: request.summary, status: "already set" as const },
            };
          }
          yield* stage([newEvent(RequestSummarized, { requestId, summary })]);
          return { result: { requestId, summary, status: "set" as const } };
        }),
      ),
      /**
       * Queues a Request at its responder, or its ending at its requester, whichever Thread this
       * is. Each part is queued once, by its Message id, so a re-run effect does nothing.
       */
      [REQUEST_DELIVER]: command(RequestDeliver, ({ commandId, threadId, payload }, { now }) =>
        Effect.gen(function* () {
          if (threadId === undefined) return yield* reject("A Request is delivered to a Thread.");
          const request = yield* requestById(sql, payload.requestId);
          if (request === undefined) return yield* reject(`No Request ${payload.requestId}.`);
          if (threadId === "human") return yield* deliverBatchToHuman(commandId, now, request);
          const thread = yield* decisions.threadById(threadId);
          const part =
            threadId === request.responder && request.state === "open"
              ? ("request" as const)
              : recipientsOf(request).includes(threadId) && request.state !== "open"
                ? ("ending" as const)
                : undefined;
          const question = request.kind === "question" && part === "request";
          // An archived Thread takes nothing; its own Requests were failed when it was archived.
          // A question to an archived parent waits for the user.
          if (!isLive(thread)) {
            if (!question) return {};
            const raised = yield* questionUnanswered(
              sql,
              commandId,
              now,
              request,
              "its parent is archived",
            );
            yield* stage(raised.events);
            return {};
          }
          // Another member's ending may complete an `all` batch this Thread receives part of (#771).
          if (part === undefined) {
            return request.state !== "open" && (yield* inAllBatch(sql, request))
              ? { effects: [endingsEffect(commandId)] }
              : {};
          }
          // A canceller is never woken by its own cancel (#44, story 57), nor a requester by an
          // ending it is not told of; in an `all` batch, either may still complete the batch.
          if (part === "ending" && (request.ended_by === threadId || request.quiet === 1)) {
            return (yield* inAllBatch(sql, request)) ? { effects: [endingsEffect(commandId)] } : {};
          }
          // An ending goes to each recipient (#771): the requester's keeps the id it always had.
          const messageId =
            part === "ending" && threadId !== request.requester
              ? `ending:${request.request_id}:${threadId}`
              : `${part}:${request.request_id}`;
          const exists = yield* sql`SELECT 1 FROM messages WHERE message_id = ${messageId}`;
          if (exists.length > 0) return {};
          // A Question carries the actor who answered it, even from an unidentified shell.
          const sender =
            part === "request"
              ? request.requester
              : request.kind === "question" && request.ended_by !== null
                ? request.ended_by
                : request.responder;
          const named = yield* labels([sender]);
          // An ending waits for `REQUEST_ENDINGS_DELIVER`, which takes every ending then waiting.
          const ending = part === "ending";
          const queued = yield* inbox.compose(commandId, threadId, {
            messageId,
            sender,
            senderName: sender === "human" ? "human" : (named.get(sender) ?? sender),
            body: part === "request" ? request.task : (request.outcome ?? ""),
            requestId: request.request_id,
            requestPart: part,
            // A Request or question spends its responder's Wake budget; an ending, an answer
            // included, never spends its requester's (#44, stories 39, 71, and 79).
            free: ending,
            wake: !ending,
          });
          // A parent that cannot be woken for a question sends the user to it at once (#44, story 72).
          const blocked = !question
            ? undefined
            : queued.outcome === "held"
              ? "its parent's Wake budget is spent"
              : (yield* pendingApprovals(sql, threadId)).length > 0
                ? "its parent is blocked on an approval"
                : undefined;
          const attention =
            blocked === undefined
              ? { events: [] }
              : yield* questionUnanswered(sql, commandId, now, request, blocked);
          yield* stage([...queued.events, ...attention.events]);
          return { effects: [...queued.effects, ...(ending ? [endingsEffect(commandId)] : [])] };
        }),
      ),
      [QUESTION_ASK]: command(QuestionAsk, ({ commandId, threadId, payload }, { now }) =>
        Effect.gen(function* () {
          const asker = yield* authenticateAgent(sql, payload.from);
          if (asker.thread_id !== threadId) {
            return yield* reject("An agent asks from its own Thread.");
          }
          const text = payload.question.trim();
          if (text === "") return yield* reject("The question is empty.");
          const parentId = (yield* readThread(sql, threadId))?.parent;
          const parent = parentId == null ? undefined : yield* decisions.threadById(parentId);
          const requestId = `question-${SecureRandom.uuidV4Unsafe()}`;
          const responder = parent?.thread_id ?? "human";
          const opened = openRequest({
            requestId,
            kind: "question",
            requester: threadId,
            responder,
            task: text,
          });
          const row: RequestRow = {
            request_id: requestId,
            kind: "question",
            recipients: recipientsColumn([threadId]),
            requester: threadId,
            responder,
            task: text,
            batch_id: null,
            quiet: 0,
            awaits_attach: 0,
            summary: null,
            state: "open",
            outcome: null,
            ended_by: null,
            reply_turn_id: null,
            created_at: now,
            ended_at: null,
          };
          // A parentless Thread asks the user, whose attention item is the question itself.
          if (parent === undefined) {
            const raised = yield* questionUnanswered(
              sql,
              commandId,
              now,
              row,
              "it was asked of you",
            );
            yield* stage([...opened.events, ...raised.events]);
            return { result: { questionId: requestId, to: "human", next: ASK_NEXT } };
          }
          const settings = loadSettings();
          yield* stage(opened.events);
          return {
            effects: [
              ...opened.effects,
              {
                id: `effect:question-timer:${requestId}`,
                type: QUESTION_TIMER_EFFECT,
                payload: { requestId },
                delayMs: settings.questionAttentionAfterSeconds * 1000,
              },
            ],
            result: {
              questionId: requestId,
              to: qualifiedName(parent),
              next: ASK_NEXT,
            },
          };
        }),
      ),
      [QUESTION_ANSWER]: command(QuestionAnswer, (sent, { now }) =>
        Effect.gen(function* () {
          const { commandId, threadId, payload } = sent;
          const question = yield* requestById(sql, payload.questionId);
          if (question === undefined || question.kind !== "question") {
            return yield* reject(`No question ${payload.questionId}.`);
          }
          // Under the asking Thread's lock, so two answers are decided one after the other.
          if (threadId !== question.requester) {
            return yield* reject("A question is answered on the Thread that asked it.");
          }
          // The parent that was asked, the human, or any other agent may answer (ADR-0020); the
          // Thread that asked does not answer itself.
          const agent =
            payload.from === undefined ? undefined : yield* authenticateAgent(sql, payload.from);
          const who = actorOf(sent, agent);
          if (who === question.requester) {
            return yield* reject(`A Thread cannot answer its own question ${question.request_id}.`);
          }
          const named = yield* labels([question.requester, question.ended_by ?? "human"]);
          // Either the human or an agent reads this refusal: the human is "you" only to the human.
          const human = who === "human" ? "you" : "the human";
          const label = (id: string) => (id === "human" ? human : (named.get(id) ?? id));
          if (question.state !== "open") {
            return yield* reject(
              question.state === "replied"
                ? `Question ${question.request_id} was already answered by ${label(question.ended_by ?? "human")}.`
                : `Question ${question.request_id} was ${question.state}: ${question.outcome ?? ""}`,
            );
          }
          if (payload.answer.trim() === "") return yield* reject("The answer is empty.");
          const ended = yield* endRequest(sql, commandId, now, {
            request: question,
            state: "replied",
            outcome: payload.answer,
            endedBy: who,
          });
          yield* stage(ended.events);
          return {
            effects: ended.effects,
            result: {
              questionId: question.request_id,
              child: label(question.requester),
            },
          };
        }),
      ),
      [QUESTION_OVERDUE]: command(QuestionOverdue, ({ commandId, payload }, { now }) =>
        Effect.gen(function* () {
          const question = yield* requestById(sql, payload.requestId);
          if (question === undefined || question.state !== "open") return {};
          const minutes = Math.round((now - question.created_at) / 60_000);
          const raised = yield* questionUnanswered(
            sql,
            commandId,
            now,
            question,
            `nobody answered it in ${minutes} minute${minutes === 1 ? "" : "s"}`,
          );
          yield* stage(raised.events);
          return {};
        }),
      ),
      [REQUEST_ENDINGS_DELIVER]: command(RequestEndingsDeliver, ({ commandId, threadId }) =>
        threadId === undefined
          ? reject("Endings are delivered to a Thread.")
          : deliverEndings(commandId, threadId),
      ),
      [REQUEST_STALLED_CHECK]: command(RequestStalledCheck, ({ commandId }, { now }) =>
        Effect.gen(function* () {
          const raised = yield* openStalled(sql, commandId, now, yield* stalled(now));
          yield* stage(raised.events);
          return { effects: raised.effects };
        }),
      ),
    },
    projectors: [
      projector(BatchOpened, (event) => {
        const p = event.payload;
        return sql`
          INSERT INTO batches (batch_id, requester, wake_policy, created_at)
          VALUES (${p.batchId}, ${p.requester}, ${p.wake}, ${event.occurredAt})
        `.pipe(Effect.asVoid);
      }),
      projector(RequestOpened, (event) => {
        const p = event.payload;
        return sql`
          INSERT INTO requests (
            request_id, kind, requester, responder, task, state, batch_id, created_at, recipients,
            awaits_attach, summary
          )
          VALUES (${p.requestId}, ${p.kind}, ${p.requester}, ${p.responder}, ${p.task}, 'open',
            ${p.batchId ?? null}, ${event.occurredAt},
            ${recipientsColumn(p.recipients ?? [p.requester])}, ${p.awaitsAttach === true ? 1 : 0},
            ${p.summary ?? null})
        `.pipe(Effect.asVoid);
      }),
      projector(RequestSummarized, (event) =>
        sql`
          UPDATE requests SET summary = ${event.payload.summary}
          WHERE request_id = ${event.payload.requestId}
        `.pipe(Effect.asVoid),
      ),
      projector(RequestEnded, (event) => {
        const p = event.payload;
        // Whichever ending commits first wins (#44, "Requests").
        return sql`
          UPDATE requests SET state = ${p.state}, outcome = ${p.outcome}, ended_by = ${p.endedBy},
            reply_turn_id = ${p.turnId}, ended_at = ${event.occurredAt},
            quiet = ${p.quiet === true ? 1 : 0}
          WHERE request_id = ${p.requestId} AND state = 'open'
        `.pipe(Effect.asVoid);
      }),
    ],
    effects: {
      [REQUEST_ENDINGS_EFFECT]: effect(Schema.Struct({}), {
        processBound: false,
        execute: ({ threadId }) =>
          Effect.succeed(
            threadId === undefined
              ? undefined
              : { type: REQUEST_ENDINGS_DELIVER, threadId, payload: {} },
          ),
      }),
      [QUESTION_TIMER_EFFECT]: effect(OverduePayload, {
        processBound: false,
        execute: ({ payload, threadId }) =>
          Effect.succeed({
            type: QUESTION_OVERDUE,
            ...(threadId === undefined ? {} : { threadId }),
            payload: { requestId: payload.requestId },
          }),
      }),
      // Replay-safe: it reads the Request, and the check it dispatches opens an item once.
      [REQUEST_STALL_WATCH_EFFECT]: effect(Schema.Struct({ requestId: Schema.String }), {
        processBound: false,
        outlives: { attach: "A Request's stall watch outlasts the handoff." },
        execute: ({ payload }) => executeStallWatch(payload.requestId),
      }),
      [REQUEST_SEND_EFFECT]: effect(SendEffectPayload, {
        processBound: false,
        outlives: {
          archive: "An archived Thread's Replies and failures still reach their requesters (#48).",
        },
        execute: ({ payload }) =>
          Effect.succeed({
            type: REQUEST_DELIVER,
            threadId: payload.to,
            payload: { requestId: payload.requestId },
          }),
      }),
    },
    queries: {
      [REQUEST_GET]: query(RequestGet, (input) =>
        Effect.gen(function* () {
          // Any agent may read any Request or batch, as the user may (ADR-0020).
          yield* asker(input.from);
          const batch = yield* batchById(sql, input.requestId);
          if (batch !== undefined) return yield* batchView(batch);
          const request = yield* requestById(sql, input.requestId);
          if (request === undefined) return yield* reject(`No Request ${input.requestId}.`);
          return (yield* views([request]))[0]!;
        }),
      ),
      [REQUEST_CONTEXT]: query(RequestContext, (input) =>
        Effect.gen(function* () {
          const thread = yield* authenticateAgent(sql, input.from);
          // Only a harness whose registry entry puts the context back through its adapter.
          if (options.harnesses.get(thread.harness)?.contextReinjection !== "adapter") {
            return { text: null };
          }
          const text = yield* contextReminder(sql, options, {
            threadId: thread.thread_id,
            kind: input.kind,
          });
          return { text: text ?? null };
        }),
      ),
      [REQUEST_LIST]: query(RequestList, (input) =>
        Effect.gen(function* () {
          const who = yield* asker(input.from);
          const all = input.all === true ? 1 : 0;
          // An agent's list is its own outgoing Requests; with --all, every Request (ADR-0020).
          const rows =
            who === "human" || all === 1
              ? yield* sql<RequestRow>`
                  SELECT * FROM requests WHERE (${all} = 1 OR state = 'open') ORDER BY rowid
                `
              : yield* sql<RequestRow>`
                  SELECT * FROM requests r
                  WHERE (r.requester = ${who} OR ${receives(sql, "r.recipients", who)}
                    OR EXISTS (
                      SELECT 1 FROM threads t WHERE t.thread_id = r.responder AND t.creator = ${who}
                    ))
                    AND (${all} = 1 OR r.state = 'open')
                  ORDER BY r.rowid
                `;
          return { requests: yield* views(rows) };
        }),
      ),
    },
    streams: {
      [REQUEST_WAIT]: stream(RequestWait, ({ requestId }) =>
        Effect.gen(function* () {
          // Subscribe before reading the snapshot, so no ending falls between them.
          const committed = yield* engine.subscribe;
          const batch = yield* batchById(sql, requestId);
          const rows =
            batch === undefined
              ? [yield* requestById(sql, requestId)].filter((row) => row !== undefined)
              : yield* batchRequests(sql, batch.batch_id);
          if (rows.length === 0) return yield* reject(`No Request or batch ${requestId}.`);
          const open = new Set(
            rows.filter((row) => row.state === "open").map((row) => row.request_id),
          );
          const snapshot: WaitEvent = { type: "snapshot", requests: yield* views(rows) };
          if (open.size === 0) return Stream.make(snapshot);
          const endings = committed.pipe(
            Stream.filter((event) => isEvent(RequestEnded, event)),
            // The snapshot may already show it ended, and only the first ending of each counts.
            Stream.filter((event) => open.delete(event.payload.requestId)),
            // A read of a committed row that fails is a broken database, not the wait's to handle.
            Stream.mapEffect((event) =>
              requestById(sql, event.payload.requestId).pipe(
                Effect.flatMap((row) => views(row === undefined ? [] : [row])),
                Effect.orDie,
              ),
            ),
            Stream.flatMap((ended) => Stream.fromIterable(ended)),
            Stream.map((request): WaitEvent => ({ type: "ended", request })),
            Stream.takeUntil(() => open.size === 0),
          );
          return Stream.concat(Stream.make(snapshot), endings);
        }),
      ),
    },
  };
});
