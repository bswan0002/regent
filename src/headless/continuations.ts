/**
 * Continuations: when regent resumes a Thread by itself, and with what. A turn cut off by an
 * attach, a detach, or a lost process gets a continuation; a Thread the user left idle mid-Request
 * gets one to finish it; a turn its account's usage limit cut off gets one when the pause lifts
 * (`accounts.ts`); and the crash-loop cap stops a Thread that keeps losing its process.
 * Delivering one is the inbox's (`./inbox.ts`).
 *
 * Reads read models and returns events and effects. Never writes.
 */
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { continuationBlocked } from "../approvals/approvals.ts";
import * as Phase from "../attach/phase.ts";
import { type AttentionKind, openAttention } from "../attention/attention.ts";
import { newEvent } from "../engine/Event.ts";
import { type NewEvent, planners } from "../engine/Module.ts";
import { failServedRequests, servedRequests } from "../requests/requests.ts";
import * as Decisions from "./decisions.ts";
import {
  ContinuationCounted,
  REGENT_SENDER,
  type ResumeCause,
  type ThreadRow,
} from "./decisions.ts";
import { type ContinueOptions, type DeliverIntent, deliverable, type Inbox } from "./inbox.ts";
import type { TurnRow } from "./readModel.ts";
import { isKnownReset } from "./turnFailure.ts";

/**
 * The crash-loop cap (amendment 10 of #1; t3code `MAX_CONTINUATION_CHAIN = 3` within 5 minutes,
 * `O2/RestartContinuation.ts:42-43,292-315`): a Thread that loses its process this many times
 * within the window stops, and the user hears of it.
 */
const CONTINUATION_CAP = 3;
const CONTINUATION_WINDOW_MS = 5 * 60_000;

/**
 * The loop bound on a paused account's resume (#418, #426): a Thread whose turn fails at the
 * usage limit right after a known reset this many times in a row, with no completed turn
 * between, stops as the crash-loop cap stops one. A wrong reset time cannot loop forever.
 */
const USAGE_LIMIT_LOOP_CAP = 3;

const NOTHING = () => ({ events: [] as Array<NewEvent>, effects: [] as Array<never> });

/**
 * The text of a continuation, after t3code's `RestartContinuation.ts:39-40`, with where the turn
 * stopped (#1, "attach / detach").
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

export const make = (sql: SqlClient.SqlClient, inbox: Inbox) => {
  const { readModel, threadById } = Decisions.make(sql);
  const phases = Phase.make(sql);

  /**
   * A continuation for the cut-off turn, delivered alone so it runs before anything else
   * waiting. Undefined when the turn should not be continued: it is not the Thread's latest, or
   * it was not cut off (t3code `RestartContinuation.ts:45-139`), or a continuation a lost
   * process queued for it still waits, to go instead (#122). One this command put back and
   * holds back (`holdBack`) does not count as waiting, by design (#289). It was queued for a
   * turn an earlier loss cut off, so the turn this loss cut off gets its own continuation. The
   * held one stays away from the process that just died.
   */
  const continuation = Effect.fn("continuations.continuation")(function* (
    commandId: string,
    threadId: string,
    turnId: string,
    why: string,
    options: ContinueOptions & Pick<DeliverIntent, "holdBack"> = {},
  ) {
    const { holdBack, ...continueOptions } = options;
    const latest = (yield* readModel.recentTurns(threadId, 1))[0];
    if (latest === undefined || latest.turn_id !== turnId) return undefined;
    if (latest.status !== "interrupted" && latest.status !== "open") return undefined;
    const waiting = (yield* readModel.inbox(threadId)).filter(
      (row) => holdBack?.has(row.message_id) !== true,
    );
    if (waiting.some((row) => row.status === "pending" && row.sender === REGENT_SENDER)) {
      return undefined;
    }
    const body = continuationText({
      why,
      startedAt: DateTime.formatIso(DateTime.makeUnsafe(latest.started_at)),
      lastText: latest.final_text,
    });
    return yield* inbox.continueWith(commandId, threadId, body, continueOptions);
  });

  /**
   * Whether the Thread's inbox waits for the user. A paused account's wait is not theirs: a continuation
   * is still queued during it, and goes out when the pause lifts (#421).
   */
  const heldForHuman = (threadId: string) =>
    inbox.holdOf(threadId).pipe(Effect.map((hold) => hold !== undefined && hold !== "usage-limit"));

  /** Automatic continuations the Thread had within the cap's window. A limit's resume is free. */
  const recentContinuations = (threadId: string, now: number) =>
    sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM automatic_continuations
      WHERE thread_id = ${threadId} AND created_at > ${now - CONTINUATION_WINDOW_MS}
        AND cause <> 'usage-limit'
    `.pipe(Effect.map((rows) => Number(rows[0]?.count ?? 0)));

  /**
   * The crash-loop cap, or the usage limit's loop bound (`kind`), stops a Thread: its inbox is
   * held until the user speaks to it, and the user hears why. Both hold as `crash-loop`.
   */
  const loopStop = Effect.fn("continuations.loopStop")(function* (
    commandId: string,
    now: number,
    thread: ThreadRow,
    what: string,
    kind: Extract<AttentionKind, "crash-loop" | "usage-limit-loop"> = "crash-loop",
  ) {
    const threadId = thread.thread_id;
    const label = `${thread.project}/${thread.name}`;
    const held = yield* inbox.hold(threadId, { reason: "crash-loop" });
    const check =
      kind === "crash-loop"
        ? `Check \`regent show ${label}\` and the daemon log for why it keeps failing`
        : `The reset times its harness reported may be wrong: check the account's usage, and \`regent show ${label}\``;
    const raised = yield* openAttention(sql, commandId, now, {
      kind,
      threadId,
      causeKey: `${kind}:${threadId}`,
      summary: `${label} ${what}, so Regent stopped continuing it. Its cut-off turn and waiting Messages stay where they are.`,
      hint: `${check}, then send it a Message (\`regent send ${label} "..."\`), which clears this and lets it run again.`,
    });
    // A dead responder ends the Requests it serves: their requesters hear why (#44, story 35).
    const failed = yield* failServedRequests(
      sql,
      commandId,
      now,
      threadId,
      `${label} ${what}, so Regent stopped continuing it before it replied.`,
    );
    return {
      events: [...held, ...raised.events, ...failed.events],
      effects: [...failed.effects],
    };
  });

  /**
   * regent resumes a Thread by itself after its process was lost (crash recovery, #13): a
   * continuation for the turn that was cut off, or, with no turn to continue, the Messages that
   * were on their way when the process went (`resend`, put back by this same command). Neither
   * runs while an expired approval waits for the user (amendment 9). A lost process (`daemon-crash`,
   * `process-exit`) counts against the crash-loop cap; past it the Thread stops, its inbox held
   * until the user speaks, and the user hears of it. A planned stop (`daemon-stop`) is free: it neither
   * counts nor spends a wake (amendment 10; t3code `ProviderRuntimeRecoveryService.ts:1015-1016`).
   *
   * Deviation: t3code holds every queued run after a crash and resends only unattended prompts
   * (`ProviderRuntimeRecoveryService.ts:446-457,580-603`). regent resends the Messages whose
   * delivery the crash cut, under the same cap, because a send already told their senders the
   * Thread woke; Messages still waiting behind a turn go out when the continuation's turn ends.
   */
  const resumeAfterLoss = Effect.fn("continuations.resumeAfterLoss")(function* (
    commandId: string,
    threadId: string,
    now: number,
    input: {
      readonly cause: ResumeCause;
      /** The cut turn to continue, if one was cut. */
      readonly turnId: string | undefined;
      readonly why: string;
      /** Messages this command put back that stay waiting: the crash-loop guard. */
      readonly holdBack?: ReadonlySet<string>;
      /** Messages this command put back that go out again. */
      readonly resend?: ReadonlySet<string>;
    },
  ) {
    const planned = input.cause === "daemon-stop";
    const { holdBack } = input;
    const thread = yield* threadById(threadId);
    if (thread === undefined || thread.archived_at !== null) return NOTHING();
    if (yield* continuationBlocked(sql, threadId)) return NOTHING();
    if (yield* heldForHuman(threadId)) return NOTHING();
    const waiting = (yield* readModel.inbox(threadId)).filter(
      (row) => deliverable(row) && holdBack?.has(row.message_id) !== true,
    );
    // A continuation the last loss already queued goes out again rather than a second one.
    const queuedContinuation = waiting.some((row) => row.sender === REGENT_SENDER);
    const turnToContinue = queuedContinuation ? undefined : input.turnId;
    // After a loss, only what was on its way goes again: Messages the last process dropped
    // unread stay put, so a harness that dies on every prompt cannot loop. A planned stop put
    // them back itself, so they go.
    const resends =
      waiting.length > 0 && (planned || queuedContinuation || (input.resend?.size ?? 0) > 0);
    if (turnToContinue === undefined && !resends) return NOTHING();
    const counted: Array<NewEvent> = [];
    if (!planned) {
      if ((yield* recentContinuations(threadId, now)) >= CONTINUATION_CAP) {
        return yield* loopStop(
          commandId,
          now,
          thread,
          `lost its process ${CONTINUATION_CAP + 1} times within ${CONTINUATION_WINDOW_MS / 60_000} minutes (${input.why})`,
        );
      }
      counted.push(newEvent(ContinuationCounted, { cause: input.cause }));
    }
    if (turnToContinue !== undefined) {
      const continued = yield* continuation(commandId, threadId, turnToContinue, input.why, {
        free: planned,
        ...(holdBack === undefined ? {} : { holdBack }),
      });
      if (continued !== undefined) {
        return { events: [...counted, ...continued.events], effects: continued.effects };
      }
      if (!resends) return NOTHING();
    }
    // A delivery scheduled before the loss still reads as under way: what waits goes regardless.
    const next = yield* inbox.deliver(commandId, threadId, {
      despiteUnderWay: true,
      ...(holdBack === undefined ? {} : { holdBack }),
    });
    if (next.effects.length === 0) return NOTHING();
    return { events: [...counted, ...next.events], effects: next.effects };
  });

  /**
   * The continuation a detach sends a Thread that the user left idle while it still serves a Request
   * (#44, story 33), or undefined when none is due: the user's turn was its last, it serves exactly
   * one Request, and nothing holds it (its inbox or an expired approval). It counts against the
   * crash-loop cap, and past the cap stops the Thread as a lost process would. It never spends
   * the Wake budget: the user's visit cut the work short, so it is no unsolicited wake.
   *
   * t3code has no counterpart: its user never shares a session with a delegated child.
   */
  const servingContinuation = Effect.fn("continuations.servingContinuation")(function* (
    commandId: string,
    threadId: string,
    now: number,
  ) {
    const latest = (yield* readModel.recentTurns(threadId, 1))[0];
    if (latest === undefined || latest.origin !== "human" || latest.status === "open") {
      return undefined;
    }
    const served = yield* servedRequests(sql, threadId);
    if (served.length !== 1) return undefined;
    if ((yield* heldForHuman(threadId)) || (yield* continuationBlocked(sql, threadId))) {
      return undefined;
    }
    const thread = yield* threadById(threadId);
    if (thread === undefined) return undefined;
    if ((yield* recentContinuations(threadId, now)) >= CONTINUATION_CAP) {
      const stopped = yield* loopStop(
        commandId,
        now,
        thread,
        `needed ${CONTINUATION_CAP + 1} automatic continuations within ${CONTINUATION_WINDOW_MS / 60_000} minutes, the last to finish its Request after it was detached`,
      );
      return { ...stopped, continued: false };
    }
    const request = served[0]!;
    const requester =
      request.requester === "human"
        ? "the human"
        : yield* sql<{ readonly name: string }>`
            SELECT name FROM threads WHERE thread_id = ${request.requester}
          `.pipe(Effect.map((rows) => `"${rows[0]?.name ?? request.requester}"`));
    const continued = yield* inbox.continueWith(
      commandId,
      threadId,
      `[regent: You are still serving Request ${request.request_id} from ${requester}; finish it and end your turn. The human's turns in their TUI were not your Reply.]`,
      { free: true },
    );
    return {
      events: [newEvent(ContinuationCounted, { cause: "detach" }), ...continued.events],
      effects: continued.effects,
      continued: true,
    };
  });

  /**
   * The Thread's account's pause lifted (#421): a headless Thread whose latest turn failed at the
   * limit is continued, and anything else delivers what waited. The continuation is free: it
   * spends no wake and the crash-loop cap does not count it. Nothing is continued while the
   * Thread is attached, as a TUI continues by itself or the user does (#418, story 20), or with
   * `resume_after_usage_limit` off. A hold that remains (a new pause, the user's stop) waits on.
   */
  const afterUsageLimit = Effect.fn("continuations.afterUsageLimit")(function* (
    commandId: string,
    threadId: string,
    resumes: boolean,
  ) {
    const thread = yield* threadById(threadId);
    if (thread === undefined || thread.archived_at !== null) return NOTHING();
    if ((yield* inbox.holdOf(threadId)) !== undefined) return NOTHING();
    // A running turn, or a delivery under way, delivers what waits when it ends.
    if (
      (yield* readModel.openTurn(threadId)) !== undefined ||
      (yield* readModel.unfinishedDeliveries(threadId)).length > 0
    ) {
      return NOTHING();
    }
    const latest = (yield* readModel.recentTurns(threadId, 1))[0];
    const cutOff =
      resumes &&
      latest?.status === "failed" &&
      latest.failure_class === "usage-limit" &&
      (yield* phases.snapshot(threadId)) === undefined &&
      !(yield* continuationBlocked(sql, threadId)) &&
      // One that waited through the pause goes instead.
      !(yield* readModel.inbox(threadId)).some(
        (row) => row.status === "pending" && row.sender === REGENT_SENDER,
      );
    if (!cutOff) return yield* inbox.deliver(commandId, threadId);
    const continued = yield* inbox.continueWith(
      commandId,
      threadId,
      continuationText({
        why: "Your account hit its usage limit, which cut your turn short. The limit has reset, so you are resuming.",
        startedAt: DateTime.formatIso(DateTime.makeUnsafe(latest.started_at)),
        lastText: latest.final_text,
      }),
      { free: true },
    );
    return {
      events: [newEvent(ContinuationCounted, { cause: "usage-limit" }), ...continued.events],
      effects: continued.effects,
    };
  });

  /**
   * The Thread's turn failed at its account's usage limit (#426). A failure counts only in a
   * continuation that follows a `usage-limit` failure with a known reset: a fallback pause's
   * back-off already bounds the rest, and an attached Thread is never continued.
   */
  const usageLimitFailed = Effect.fn("continuations.usageLimitFailed")(function* (
    commandId: string,
    threadId: string,
    now: number,
  ) {
    const turns = yield* sql<{
      readonly origin: TurnRow["origin"];
      readonly status: TurnRow["status"];
      readonly ended_at: number | null;
      readonly failure_class: string | null;
      readonly failure_resets_at: number | null;
    }>`
      SELECT origin, status, ended_at, failure_class, failure_resets_at FROM turns
      WHERE thread_id = ${threadId}
        AND rowid > (
          SELECT COALESCE(MAX(rowid), 0) FROM turns
          WHERE thread_id = ${threadId} AND status = 'completed'
        )
      ORDER BY rowid
    `;
    let inRow = 0;
    let afterKnownReset = false;
    for (const turn of turns) {
      if (turn.origin === "human") inRow = 0;
      if (turn.status !== "failed" || turn.failure_class !== "usage-limit") continue;
      if (turn.origin === "continuation" && afterKnownReset) inRow++;
      afterKnownReset =
        turn.ended_at !== null &&
        turn.failure_resets_at !== null &&
        isKnownReset(turn.failure_resets_at, turn.ended_at);
    }
    if (inRow < USAGE_LIMIT_LOOP_CAP) return NOTHING();
    const thread = yield* threadById(threadId);
    if (thread === undefined || thread.archived_at !== null) return NOTHING();
    return yield* loopStop(
      commandId,
      now,
      thread,
      `hit its account's usage limit right after each of ${USAGE_LIMIT_LOOP_CAP} resets in a row`,
      "usage-limit-loop",
    );
  });

  return planners({
    continuation,
    resumeAfterLoss,
    servingContinuation,
    afterUsageLimit,
    usageLimitFailed,
  });
};

export type Continuations = ReturnType<typeof make>;
