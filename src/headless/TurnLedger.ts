/**
 * The Turn ledger (#95, #96, ADR-0012): every consequence of a turn starting, a turn ending, or
 * the session changing, decided from a small normalised vocabulary (`TurnInput`). Each source of
 * turns is a translator that turns what its harness reports into that vocabulary and hands it
 * here: the driver events of a headless process (pi, Codex) in `HeadlessModule.ts`, the attached
 * pi adapter's events in `../adapters/pi/attachedTurns.ts`, and Claude's hooks and SDK result in
 * `../claude/turns.ts`. What a source's harness does differently enters as a named fact on its
 * `TurnSource`, never as a branch on a harness name.
 *
 * Prior art, t3code at commit 73c1866: each provider adapter (`O2/Adapters/*AdapterV2.ts`)
 * translates its native stream into one runtime event vocabulary, and one place decides what an
 * event means (`O2/Orchestrator.ts`), which `O2/EventSink.ts` then commits and projects. regent
 * follows the split: translators, then one decider, then the existing projectors. Deviation:
 * t3code has one report of a turn's end; Claude gives regent two (its hooks, then the SDK
 * result), so the ledger takes a second report as `turn-checked` (ADR-0007).
 */
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { expireApprovals } from "../approvals/approvals.ts";
import { combine } from "../attention/attention.ts";
import {
  type CommandHandler,
  type CommandRejected,
  type Decision,
  type NewEffect,
  type NewEvent,
  stage,
  type Staging,
} from "../engine/Module.ts";
import { newEvent } from "../engine/Event.ts";
import type { HarnessRegistry } from "../harness/HarnessRegistry.ts";
import * as Requests from "../requests/requests.ts";
import { unsettle } from "../threads/unsettled.ts";
import {
  REGENT_SENDER,
  HarnessSwapProven,
  HarnessSwapTurnCompleted,
  SessionChanged,
  swapEffect,
  TurnEndedEvent,
  TurnOriginCorrected,
  TurnStartedEvent,
} from "./decisions.ts";
import type { Accounts } from "./accounts.ts";
import type { Continuations } from "./continuations.ts";
import * as Decisions from "./decisions.ts";
import * as FailureAttention from "./failureAttention.ts";
import * as Transitions from "./deliveryTransitions.ts";
import type { Inbox } from "./inbox.ts";
import * as ReadModel from "./readModel.ts";
import { isAccepted, type TurnRow } from "./readModel.ts";
import type { TurnFailure } from "./turnFailure.ts";
import * as WakeBudget from "./wakeBudget.ts";

/** What a source's harness does that the ledger cannot see, as facts about the source. */
export interface TurnSource {
  /**
   * Once a turn ends, the harness holds no prompt it accepted: one it accepted but started no
   * turn for folded into the ending turn, which read it (a headless pi). A source that cannot
   * say this lists what its harness read (`turn-ended.read`) or dropped (`turn-ended.dropped`).
   */
  readonly idleHoldsNothing: boolean;
  /**
   * The harness settles every approval still pending at a turn's end itself, or raises none, so
   * the ledger leaves them be: Codex withdraws them and its driver reports each one, and pi
   * raises none. Otherwise a pending approval expires with its turn (amendment 9 of #1).
   */
  readonly settlesApprovals: boolean;
  /**
   * A prompt the user typed reads the same as one the harness started itself (an attached Claude
   * TUI's scheduled wakeup, amendment 7 of #1), so a turn read as the user's counts as the user
   * speaking only when it ends, unless the source's `typedBy` says someone else typed it (#10). It
   * puts a settled Thread back in play only when `typedBy` says the user typed it (#739). Otherwise
   * the user speaks, and unsettles the Thread, when their turn starts.
   */
  readonly confirmsHumanAtEnd: boolean;
  /**
   * A second report of each turn's end follows (`turn-checked`) and may yet fail it, so the
   * Reply waits for it (headless Claude's SDK result after its hooks, amendment 7 of #1).
   */
  readonly endCheckedLater: boolean;
}

export type TurnOutcome = "completed" | "interrupted" | "failed";
export type TurnOrigin = TurnRow["origin"];

/**
 * Who typed each prompt, by the harness's own record, keyed by the source's prompt id: for a
 * source that `confirmsHumanAtEnd`. A prompt it has no record of keeps the origin it read as.
 */
export type TypedBy = Readonly<Record<string, "human" | "other">>;

export type TurnInput =
  | {
      readonly type: "turn-started";
      readonly turnId: string;
      /** The delivery whose prompt started it, by the source's account. */
      readonly deliveryId?: string;
      /** The user typed it, in a TUI. */
      readonly byHuman: boolean;
      /**
       * Who started it, when the source reads that from the prompt itself (Claude's text).
       * Otherwise the ledger derives it from the delivery and `byHuman`.
       */
      readonly origin?: TurnOrigin;
      /** The harness's id for the prompt, kept on the turn. */
      readonly promptId?: string;
      readonly typedBy?: TypedBy;
    }
  | {
      readonly type: "turn-ended";
      readonly turnId: string;
      readonly outcome: TurnOutcome;
      readonly finalText?: string;
      readonly finalItemId?: string;
      /** Why it failed, as the source classed its harness's error. */
      readonly failure?: TurnFailure;
      /** The user stopped it, in a TUI. */
      readonly humanStopped: boolean;
      /** Deliveries the harness accepted for the turn and dropped unread. */
      readonly dropped: ReadonlyArray<string>;
      /** Deliveries the harness says the turn read, for a source whose harness may hold some. */
      readonly read?: ReadonlyArray<string>;
      /** The harness reported background work that holds the Reply (#48). */
      readonly backgroundPending?: boolean;
      readonly typedBy?: TypedBy;
      /**
       * The source may never have reported the turn's start (a lost hook): if the ledger has no
       * such turn, it is recorded whole from this. One it has, ended, is a duplicate.
       */
      readonly started?: {
        readonly origin: TurnOrigin;
        readonly deliveryId?: string;
        readonly promptId?: string;
        /**
         * The open turn ended before this one did: the reports come in order. A report that
         * may arrive late (the SDK result, on its own channel) leaves the open turn be.
         */
        readonly cutsOpen: boolean;
      };
    }
  | {
      /** The second report of a turn's end, which the ledger has ended (`endCheckedLater`). */
      readonly type: "turn-checked";
      readonly turnId: string;
      readonly outcome: TurnOutcome;
      readonly failure?: TurnFailure;
      /** Deliveries the harness says the turn read. */
      readonly read: ReadonlyArray<string>;
    }
  | { readonly type: "session-changed"; readonly sessionRef: string }
  | {
      /** The harness session ended: its process or TUI went away, or it was cleared. */
      readonly type: "session-ended";
      /** The user stopped the running turn, in their TUI, before it closed. */
      readonly humanStopped: boolean;
      /**
       * The TUI died mid-turn: the turn stays open, and detach continues it headless (#10).
       */
      readonly keepsTurnOpen: boolean;
      readonly typedBy?: TypedBy;
    }
  /** The user typed into the harness's TUI, before any turn it starts. */
  | { readonly type: "human-spoke" };

/**
 * Cuts the open turn: it ends as interrupted, for a process that went away mid-turn, a turn that
 * started before it finished, or the user's stop.
 */
const cutTurn = (open: Pick<TurnRow, "turn_id"> | undefined, detail: string): Array<NewEvent> =>
  open === undefined
    ? []
    : [newEvent(TurnEndedEvent, { turnId: open.turn_id, outcome: "interrupted", detail })];

/** Cuts the Thread's open turn, if it has one (`cutTurn`). */
export const cutOpenTurn = (readModel: ReadModel.ReadModel, threadId: string, detail: string) =>
  readModel.openTurn(threadId).pipe(Effect.map((open) => cutTurn(open, detail)));

/** What turns ending in one command did about the user (`confirmsHumanAtEnd`). */
interface HumanConfirmed {
  readonly events: ReadonlyArray<NewEvent>;
  readonly effects: ReadonlyArray<NewEffect>;
  /** Turns read as the user's that were not theirs. */
  readonly corrected: ReadonlySet<string>;
}

const NO_HUMAN: HumanConfirmed = {
  events: [],
  effects: [],
  corrected: new Set(),
};

type EndingTurn = Pick<TurnRow, "turn_id" | "origin" | "prompt_id">;

export const make = (
  sql: SqlClient.SqlClient,
  inbox: Inbox,
  accounts: Accounts,
  continuations: Continuations,
) => {
  const { readModel, threadById } = Decisions.make(sql);
  const moves = Transitions.make(sql);
  const failureAttention = FailureAttention.make(sql, accounts);

  /** A delivery's Messages still on their way, if it is unfinished. */
  const deliveringOf = (deliveryId: string) =>
    moves.unfinished(deliveryId).pipe(Effect.map((found) => found?.messages ?? []));

  /** Who a turn a delivery started counts as: a continuation, or regent delivering Messages. */
  const deliveryOrigin = (deliveryId: string) =>
    deliveringOf(deliveryId).pipe(
      Effect.map((messages) =>
        messages.length > 0 && messages.every((message) => message.sender === REGENT_SENDER)
          ? ("continuation" as const)
          : ("regent" as const),
      ),
    );

  /**
   * A continuation's turn spends a wake (#7), unless its delivery is free: a planned restart's
   * continuation, or one the user released, or one the wake that sent it already paid for.
   */
  const wakeSpendForContinuation = Effect.fn("TurnLedger.wakeSpendForContinuation")(function* (
    turnId: string,
    deliveryId: string | undefined,
  ) {
    const messages = deliveryId === undefined ? [] : yield* deliveringOf(deliveryId);
    if (messages.length > 0 && messages.every((message) => message.budget_spent === 1)) return [];
    return WakeBudget.spend({ continuation: turnId });
  });

  /**
   * The user spoke to the Thread: its Wake budget and its descendants' reset, and a hold on its inbox
   * is released (#7, amendment 11 of #1).
   */
  const humanSpoke = inbox.humanSpoke;

  /**
   * Turns ending that the source read as the user's (`confirmsHumanAtEnd`): one its `typedBy` says
   * someone else typed becomes the harness's; any other counts as the user speaking, once. Only
   * one `typedBy` says the user typed puts a settled Thread back in play: a wakeup whose row fell
   * out of the transcript's read tail must not (#739).
   */
  const confirmHuman = Effect.fn("TurnLedger.confirmHuman")(function* (
    threadId: string,
    source: TurnSource,
    ending: ReadonlyArray<EndingTurn | undefined>,
    typedBy: TypedBy | undefined,
  ) {
    if (!source.confirmsHumanAtEnd) return NO_HUMAN;
    const events: Array<NewEvent> = [];
    const corrected = new Set<string>();
    let confirmed = false;
    let typed = false;
    for (const turn of ending) {
      if (turn?.origin !== "human" || turn.prompt_id === null) continue;
      const by = typedBy?.[turn.prompt_id];
      if (by === "other") {
        corrected.add(turn.turn_id);
        events.push(newEvent(TurnOriginCorrected, { turnId: turn.turn_id, origin: "harness" }));
      } else {
        confirmed = true;
        typed ||= by === "human";
      }
    }
    if (!confirmed) return { ...NO_HUMAN, events, corrected };
    const spoke = yield* humanSpoke(threadId);
    return {
      events: [
        ...events,
        ...spoke.events,
        ...(typed ? unsettle(yield* threadById(threadId), "prompt") : []),
      ],
      effects: spoke.effects,
      corrected,
    } satisfies HumanConfirmed;
  });

  /**
   * Deliveries the harness read in the turn that are still unfinished: the ones it listed, or,
   * for a source whose idle harness holds nothing, every one it accepted. A delivery sent but not
   * yet accepted may still be on its way to the harness, so a turn end says nothing of it.
   */
  const readDeliveries = Effect.fn("TurnLedger.readDeliveries")(function* (
    threadId: string,
    source: TurnSource,
    read: ReadonlyArray<string> | undefined,
  ) {
    const listed = new Set(read);
    const folded = (yield* readModel.unfinishedDeliveries(threadId)).filter((delivery) =>
      source.idleHoldsNothing ? isAccepted(delivery) : listed.has(delivery.delivery_id),
    );
    const moved = yield* moves.move(
      "read",
      folded.map((delivery) => delivery.delivery_id),
    );
    return { events: moved.events };
  });

  /** A delivery the turn starting now may read: its start moves it to `done`. */
  const readable = Effect.fn("TurnLedger.readable")(function* (deliveryId: string | undefined) {
    if (deliveryId === undefined) return undefined;
    return (yield* moves.movable(deliveryId, "read"))?.delivery;
  });

  /** The origin a turn takes from its delivery or, without one, from who typed it. */
  const originOf = Effect.fn("TurnLedger.originOf")(function* (
    deliveryId: string | undefined,
    byHuman: boolean,
  ) {
    const fromDelivery = yield* readable(deliveryId);
    const origin: TurnOrigin =
      fromDelivery !== undefined
        ? yield* deliveryOrigin(fromDelivery.delivery_id)
        : byHuman
          ? "human"
          : "harness";
    return { origin, deliveryId: fromDelivery?.delivery_id };
  });

  /** A delivery the source names, if it is still unfinished. */
  const unfinishedDelivery = Effect.fn("TurnLedger.unfinishedDelivery")(function* (
    deliveryId: string | undefined,
  ) {
    return (yield* readable(deliveryId))?.delivery_id;
  });

  const startEvents = Effect.fn("TurnLedger.startEvents")(function* (
    threadId: string,
    turn: {
      readonly turnId: string;
      readonly origin: TurnOrigin;
      readonly deliveryId: string | undefined;
      readonly promptId: string | undefined;
      readonly startedAt?: number;
      /** A human origin is not yet the user's: `confirmHuman` unsettles at the turn's end. */
      readonly confirmsHumanAtEnd: boolean;
    },
  ) {
    return [
      newEvent(TurnStartedEvent, {
        turnId: turn.turnId,
        origin: turn.origin,
        deliveryId: turn.deliveryId ?? null,
        ...(turn.promptId === undefined ? {} : { promptId: turn.promptId }),
        ...(turn.startedAt === undefined ? {} : { startedAt: turn.startedAt }),
      }),
      ...(yield* Requests.responderStarted(sql, threadId)),
      // The user's prompt puts a settled Thread back in play (#526) when its turn starts, so the
      // Thread shows while it works. A `confirmsHumanAtEnd` source's may be a scheduled wakeup, so
      // it waits for the turn's end (#739). A delivery's turn is not the user's: the delivery
      // unsettles it (`ThreadsModule`).
      ...(turn.origin === "human" && !turn.confirmsHumanAtEnd
        ? unsettle(yield* threadById(threadId), "prompt")
        : []),
    ];
  });

  const turnStarted = Effect.fn("TurnLedger.turnStarted")(function* (
    threadId: string,
    source: TurnSource,
    input: Extract<TurnInput, { readonly type: "turn-started" }>,
  ) {
    // A turn the ledger has is never started again: a duplicate report.
    if ((yield* readModel.turn(input.turnId)) !== undefined) return {};
    const open = yield* readModel.openTurn(threadId);
    const derived = yield* originOf(input.deliveryId, input.byHuman);
    const origin = input.origin ?? derived.origin;
    const deliveryId =
      input.origin === undefined ? derived.deliveryId : yield* unfinishedDelivery(input.deliveryId);
    // Read before the start is staged: its projector marks the delivery done, and a free
    // continuation read after that would be charged a wake.
    const wakeSpend =
      origin === "continuation" ? yield* wakeSpendForContinuation(input.turnId, deliveryId) : [];
    // The turn this one cuts short may have been the user's.
    const cut = yield* confirmHuman(threadId, source, [open], input.typedBy);
    const started = combine(
      {
        events: [
          ...cutTurn(open, "another turn started before it finished"),
          ...cut.events,
          ...(yield* startEvents(threadId, {
            turnId: input.turnId,
            origin,
            deliveryId,
            promptId: input.promptId,
            confirmsHumanAtEnd: source.confirmsHumanAtEnd,
          })),
        ],
        effects: cut.effects,
      },
      origin === "human" && !source.confirmsHumanAtEnd ? yield* humanSpoke(threadId) : {},
      { events: wakeSpend },
    );
    yield* stage(started.events);
    return { effects: started.effects };
  });

  /**
   * Stages what a turn's end does to its account: a usage limit pauses it (#421), and a completed
   * turn lifts its pause (#425). Returns the effects.
   */
  const staged = Effect.fn("TurnLedger.staged")(function* (
    planned: Effect.Effect<
      { readonly events: ReadonlyArray<NewEvent>; readonly effects: ReadonlyArray<NewEffect> },
      SqlError
    >,
  ) {
    const { events, effects } = yield* planned;
    yield* stage(events);
    return effects;
  });

  /**
   * A turn that failed at its account's usage limit pauses the account (#421), unless `pauses`
   * is false because a later check decides the pause (#425), and stops a Thread that keeps
   * failing at it right after each reset (#426); one that failed in a way only the user can fix
   * raises attention (#427).
   */
  const turnFailed = Effect.fn("TurnLedger.turnFailed")(function* (
    commandId: string,
    threadId: string,
    now: number,
    failure: TurnFailure | undefined,
    pauses = true,
  ) {
    const paused = pauses ? yield* staged(accounts.failed(commandId, threadId, now, failure)) : [];
    yield* stage(yield* failureAttention.failed(commandId, threadId, now, failure));
    if (failure?.class !== "usage-limit") return paused;
    const stopped = yield* continuations.usageLimitFailed(commandId, threadId, now);
    yield* stage(stopped.events);
    return [...paused, ...stopped.effects];
  });

  /**
   * A turn completed, and no later report can fail it: what its failures raised resolves (#427),
   * and its account's pause lifts (#425).
   */
  const turnCompleted = Effect.fn("TurnLedger.turnCompleted")(function* (
    commandId: string,
    threadId: string,
    turnId: string,
  ) {
    yield* stage(yield* failureAttention.completed(threadId));
    const thread = yield* threadById(threadId);
    if ((thread?.swapped_from ?? null) !== null) yield* stage([newEvent(HarnessSwapProven, {})]);
    const lifted = yield* staged(accounts.completed(commandId, threadId));
    // The turn may have written the brief a swap waits for (#851).
    if ((thread?.pending_swap ?? null) === null) return lifted;
    yield* stage([newEvent(HarnessSwapTurnCompleted, { turnId })]);
    return [...lifted, swapEffect(commandId)];
  });

  /**
   * Stages as it goes, so each read after a stage sees what this command did: the deliveries
   * the turn read, the user speaking, and the dropped ones put back.
   */
  const turnEnded = Effect.fn("TurnLedger.turnEnded")(function* (
    commandId: string,
    threadId: string,
    now: number,
    source: TurnSource,
    input: Extract<TurnInput, { readonly type: "turn-ended" }>,
  ) {
    const open = yield* readModel.openTurn(threadId);
    let ending: EndingTurn | undefined;
    let cut: TurnRow | undefined;
    const starting: Array<NewEvent> = [];
    if (open?.turn_id === input.turnId) {
      ending = open;
    } else if (input.started !== undefined) {
      if ((yield* readModel.turn(input.turnId)) !== undefined) return {};
      const { started } = input;
      const { deliveryId } = started;
      if (started.cutsOpen) {
        cut = open;
        starting.push(...cutTurn(open, "another turn ended before it finished"));
      }
      starting.push(
        ...(yield* startEvents(threadId, {
          turnId: input.turnId,
          origin: started.origin,
          deliveryId: yield* unfinishedDelivery(deliveryId),
          promptId: started.promptId,
          confirmsHumanAtEnd: source.confirmsHumanAtEnd,
        })),
      );
      ending = {
        turn_id: input.turnId,
        origin: started.origin,
        prompt_id: started.promptId ?? null,
      };
    }
    // A prompt the harness accepted that folded into this turn was read in it, so this turn
    // serves its Request too. Read before a start recorded here marks its delivery done.
    const read =
      ending === undefined ? undefined : yield* readDeliveries(threadId, source, input.read);
    yield* stage(starting);
    const effects: Array<NewEffect> = [];
    if (ending !== undefined && read !== undefined) {
      yield* stage([
        newEvent(TurnEndedEvent, {
          turnId: input.turnId,
          outcome: input.outcome,
          finalText: input.finalText ?? null,
          ...(input.finalItemId === undefined ? {} : { finalItemId: input.finalItemId }),
          ...(input.failure === undefined ? {} : { failure: input.failure }),
          ...(input.backgroundPending === undefined
            ? {}
            : { backgroundPending: input.backgroundPending }),
        }),
      ]);
      // Before the delivery below, which then waits for the reset as the account's do. A source
      // whose check follows may yet report the reset time, so with none the check pauses.
      if (input.outcome === "failed") {
        const checkPauses = source.endCheckedLater && input.failure?.resetsAt === undefined;
        effects.push(...(yield* turnFailed(commandId, threadId, now, input.failure, !checkPauses)));
      } else if (input.outcome === "completed" && !source.endCheckedLater) {
        // A source that checks later may yet fail this turn, so `turnChecked` resolves then.
        effects.push(...(yield* turnCompleted(commandId, threadId, input.turnId)));
      }
      const human = yield* confirmHuman(threadId, source, [ending], input.typedBy);
      yield* stage(human.events);
      effects.push(...human.effects);
      // The Reply reads the deliveries the turn read, and the one that started it, as delivered.
      yield* stage(read.events);
      if (!source.endCheckedLater) {
        const reply = yield* Requests.implicitReply(sql, commandId, now, threadId, {
          turnId: input.turnId,
          outcome: input.outcome,
          origin: human.corrected.has(ending.turn_id) ? "harness" : ending.origin,
          finalText: input.finalText ?? null,
          backgroundPending: input.backgroundPending ?? false,
        });
        yield* stage(reply.events);
        effects.push(...reply.effects);
      }
    }
    // A turn the source reported late, while a later one runs, leaves that one be.
    const stillOpen = open !== undefined && open !== cut && open.turn_id !== input.turnId;
    if (!source.settlesApprovals && !stillOpen) {
      const expired = yield* expireApprovals(sql, commandId, now, {
        threadId,
        reason: "its turn ended",
      });
      yield* stage(expired.events);
      effects.push(...expired.effects);
    }
    // Dropped unread, and the harness holds nothing: back to the inbox.
    yield* stage((yield* moves.move("input-dropped", input.dropped)).events);
    // The user's stop holds the inbox until they next speak (amendment 11 of #1).
    if (input.humanStopped) {
      yield* stage(yield* inbox.hold(threadId));
      return { effects };
    }
    const next = yield* inbox.deliver(commandId, threadId, { cause: "turn-ended" });
    yield* stage(next.events);
    return { effects: [...effects, ...next.effects] };
  });

  /**
   * The second report of an ended turn (`endCheckedLater`). The first report stands, with two
   * exceptions. Claude reports an API error, a 429 among them, as a success to its hooks, so a
   * check may fail a completed turn (amendment 7 of #1); the Reply waited for this. And a check
   * may restate a failed turn's failure, with the reset time the hooks lack. The account's
   * pause, or its lift by a completed turn, waits for this report.
   */
  const turnChecked = Effect.fn("TurnLedger.turnChecked")(function* (
    commandId: string,
    threadId: string,
    now: number,
    source: TurnSource,
    input: Extract<TurnInput, { readonly type: "turn-checked" }>,
  ) {
    const turn = yield* readModel.turn(input.turnId);
    if (turn === undefined || turn.status === "open") return {};
    const read = yield* readDeliveries(threadId, source, input.read);
    // The Reply reads the deliveries the turn read as delivered, as turnEnded's does (#301).
    yield* stage(read.events);
    const restated =
      turn.status === "failed" &&
      input.failure !== undefined &&
      input.failure.class !== "unknown" &&
      (input.failure.class !== turn.failure_class ||
        (input.failure.resetsAt ?? null) !== turn.failure_resets_at);
    const paused: Array<NewEffect> = [];
    if ((turn.status === "completed" || restated) && input.outcome === "failed") {
      yield* stage([
        newEvent(TurnEndedEvent, {
          turnId: turn.turn_id,
          outcome: "failed",
          finalText: null,
          ...(input.failure === undefined ? {} : { failure: input.failure }),
        }),
      ]);
      paused.push(...(yield* turnFailed(commandId, threadId, now, input.failure)));
    } else if (turn.status === "failed" && input.outcome === "failed") {
      // The failure stands as the first report gave it, which left its pause to this check.
      const firstReport =
        turn.failure_class === null
          ? undefined
          : {
              class: turn.failure_class,
              ...(turn.failure_resets_at === null ? {} : { resetsAt: turn.failure_resets_at }),
            };
      paused.push(...(yield* staged(accounts.failed(commandId, threadId, now, firstReport))));
    }
    const completed = turn.status === "completed" && input.outcome === "completed";
    if (completed) paused.push(...(yield* turnCompleted(commandId, threadId, turn.turn_id)));
    const reply = completed
      ? yield* Requests.implicitReply(sql, commandId, now, threadId, {
          turnId: turn.turn_id,
          outcome: "completed",
          origin: turn.origin,
          finalText: turn.final_text,
          backgroundPending: turn.background_pending === 1,
        })
      : { events: [], effects: [] };
    yield* stage(reply.events);
    if (input.read.length === 0) return { effects: [...paused, ...reply.effects] };
    const next = yield* inbox.deliver(commandId, threadId, { cause: "turn-ended" });
    yield* stage(next.events);
    return { effects: [...paused, ...reply.effects, ...next.effects] };
  });

  const sessionChanged = Effect.fn("TurnLedger.sessionChanged")(function* (
    threadId: string,
    sessionRef: string,
  ) {
    const thread = yield* threadById(threadId);
    if (thread === undefined || thread.session_ref === sessionRef) return {};
    yield* stage([newEvent(SessionChanged, { sessionRef, previous: thread.session_ref })]);
    return {};
  });

  /**
   * The session ended, so its open turn ended with it. Nothing is delivered: the session's
   * process or TUI is going away, and its exit or detach delivers what waited.
   */
  const sessionEnded = Effect.fn("TurnLedger.sessionEnded")(function* (
    commandId: string,
    threadId: string,
    now: number,
    source: TurnSource,
    input: Extract<TurnInput, { readonly type: "session-ended" }>,
  ) {
    const expired = source.settlesApprovals
      ? { events: [], effects: [] }
      : yield* expireApprovals(sql, commandId, now, { threadId, reason: "its session ended" });
    const open = yield* readModel.openTurn(threadId);
    if (open !== undefined && input.keepsTurnOpen) {
      yield* stage(expired.events);
      return { effects: expired.effects };
    }
    const humanStopped = open !== undefined && input.humanStopped;
    const human = yield* confirmHuman(threadId, source, [open], input.typedBy);
    yield* stage([
      ...cutTurn(
        open,
        humanStopped ? "the human stopped it" : "the session ended before it finished",
      ),
      ...human.events,
    ]);
    // The user's stop holds the inbox until they next speak (amendment 11 of #1).
    if (humanStopped) yield* stage(yield* inbox.hold(threadId));
    yield* stage(expired.events);
    return { effects: [...human.effects, ...expired.effects] };
  });

  /** The user spoke to the Thread outside any turn. */
  const humanSpokeOutside = Effect.fn("TurnLedger.humanSpokeOutside")(function* (threadId: string) {
    const spoke = yield* humanSpoke(threadId);
    yield* stage([...spoke.events, ...unsettle(yield* threadById(threadId), "prompt")]);
    return { effects: spoke.effects };
  });

  /** Records one translated report from a source in the Thread's ledger, staging its events. */
  const record: (
    commandId: string,
    threadId: string,
    now: number,
    source: TurnSource,
    input: TurnInput,
  ) => Effect.Effect<Decision, CommandRejected | SqlError, Staging> = Effect.fn(
    "TurnLedger.record",
  )(function* (commandId, threadId, now, source, input) {
    switch (input.type) {
      case "turn-started":
        return yield* turnStarted(threadId, source, input);
      case "turn-ended":
        return yield* turnEnded(commandId, threadId, now, source, input);
      case "turn-checked":
        return yield* turnChecked(commandId, threadId, now, source, input);
      case "session-changed":
        return yield* sessionChanged(threadId, input.sessionRef);
      case "session-ended":
        return yield* sessionEnded(commandId, threadId, now, source, input);
      case "human-spoke":
        return yield* humanSpokeOutside(threadId);
    }
  });

  /**
   * A delivery settled as read whose turn the ledger never saw, because its process went first
   * (#413): the turn is recorded as started, which delivers its Messages, and cut, so a
   * continuation can finish it. It started at the delivery's send, so a turn a new process opened
   * since stays the Thread's latest (#693); it ends now. Returns the events; the settle stages them.
   */
  const readWhileGone = Effect.fn("TurnLedger.readWhileGone")(function* (
    threadId: string,
    deliveryId: string,
    sentAt: number | null,
    detail: string,
  ) {
    const turnId = `turn:settled:${deliveryId}`;
    const origin = yield* deliveryOrigin(deliveryId);
    const wakeSpend =
      origin === "continuation" ? yield* wakeSpendForContinuation(turnId, deliveryId) : [];
    const events: Array<NewEvent> = [
      ...wakeSpend,
      ...(yield* startEvents(threadId, {
        turnId,
        origin,
        deliveryId,
        promptId: undefined,
        // A delivery's turn is never the user's.
        confirmsHumanAtEnd: false,
        ...(sentAt === null ? {} : { startedAt: sentAt }),
      })),
      ...cutTurn({ turn_id: turnId }, detail),
    ];
    return { turnId, events };
  });

  return { record, readWhileGone };
};

export type TurnLedger = ReturnType<typeof make>;

/** What a translator reads and records with. */
export interface TranslatorContext {
  readonly sql: SqlClient.SqlClient;
  readonly decisions: Decisions.Decisions;
  readonly inbox: Inbox;
  readonly ledger: TurnLedger;
  readonly harnesses: HarnessRegistry;
  /** Where Thread roles are read from now (#497). */
  readonly configDir: string;
}

/**
 * A source of turns: the commands its harness's reports arrive as, each translated into
 * `TurnInput` for the ledger. The daemon composition hands them to the headless module, which
 * so knows no harness's reports.
 */
export type TurnTranslator = (
  context: TranslatorContext,
) => Readonly<Record<string, CommandHandler>>;
