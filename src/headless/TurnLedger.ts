/**
 * The Turn ledger (#95, #96, ADR-0012): every consequence of a turn starting, a turn ending, or
 * the session changing, decided from a small normalised vocabulary (`TurnInput`). Each source of
 * turns is a translator that turns what its Harness reports into that vocabulary and hands it
 * here: the Driver events of a Headless process (pi, Codex) in `HeadlessModule.ts`, the Attached
 * pi Adapter's events in `../adapters/pi/attachedTurns.ts`, and Claude's hooks and SDK result in
 * `../claude/turns.ts`. What a source's Harness does differently enters as a named fact on its
 * `TurnSource`, never as a branch on a Harness name.
 *
 * Prior art, t3code at commit 73c1866: each provider Adapter (`O2/Adapters/*AdapterV2.ts`)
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
import type { CommandHandler, Decision, NewEffect, NewEvent } from "../engine/Module.ts";
import type { HarnessRegistry } from "../harness/HarnessRegistry.ts";
import * as Requests from "../requests/requests.ts";
import { DELIVERY_SENT_EVENT, REGENT_SENDER, SESSION_CHANGED } from "./decisions.ts";
import * as Decisions from "./decisions.ts";
import type { Inbox, Reset } from "./inbox.ts";
import * as ReadModel from "./readModel.ts";
import {
  TURN_ENDED_EVENT,
  TURN_ORIGIN_CORRECTED,
  TURN_STARTED_EVENT,
  type TurnRow,
} from "./readModel.ts";
import * as WakeBudget from "./wakeBudget.ts";

/** What a source's Harness does that the ledger cannot see, as facts about the source. */
export interface TurnSource {
  /**
   * Once a turn ends, the Harness holds no prompt it accepted: one it accepted but started no
   * turn for folded into the ending turn, which read it (a Headless pi). A source that cannot
   * say this lists what its Harness read (`turn-ended.read`) or dropped (`turn-ended.dropped`).
   */
  readonly idleHoldsNothing: boolean;
  /**
   * The Harness settles every Approval still pending at a turn's end itself, or raises none, so
   * the ledger leaves them be: Codex withdraws them and its Driver reports each one, and pi
   * raises none. Otherwise a pending Approval expires with its turn (amendment 9 of #1).
   */
  readonly settlesApprovals: boolean;
  /**
   * A prompt Ben typed reads the same as one the Harness started itself (an Attached Claude
   * TUI's scheduled wakeup or Monitor event, amendment 7 of #1), so a turn read as Ben's counts
   * as Ben speaking only when it ends, and the source's `typedBy` confirms it (#10). Otherwise
   * Ben speaks when his turn starts.
   */
  readonly confirmsBenAtEnd: boolean;
  /**
   * A second report of each turn's end follows (`turn-checked`) and may yet fail it, so the
   * Reply waits for it (Headless Claude's SDK result after its hooks, amendment 7 of #1).
   */
  readonly endCheckedLater: boolean;
  /**
   * The source adds the quiet Messages waiting to the prompt that starts a turn itself (Claude's
   * `UserPromptSubmit` hook, `inbox.joinTurn` with `context`). Otherwise the ledger steers them
   * into the turn as it starts (#227).
   */
  readonly addsToPrompt: boolean;
}

export type TurnOutcome = "completed" | "interrupted" | "failed";
export type TurnOrigin = TurnRow["origin"];

/**
 * Who typed each prompt, by the Harness's own record, keyed by the source's prompt id: for a
 * source that `confirmsBenAtEnd`. A prompt it has no record of keeps the origin it read as.
 */
export type TypedBy = Readonly<Record<string, "ben" | "other">>;

export type TurnInput =
  | {
      readonly type: "turn-started";
      readonly turnId: string;
      /** The delivery whose prompt started it, by the source's account. */
      readonly deliveryId?: string;
      /** Ben typed it, in a TUI. */
      readonly byBen: boolean;
      /**
       * Who started it, when the source reads that from the prompt itself (Claude's text).
       * Otherwise the ledger derives it from the delivery and `byBen`.
       */
      readonly origin?: TurnOrigin;
      /** The Harness's id for the prompt, kept on the turn. */
      readonly promptId?: string;
      readonly typedBy?: TypedBy;
    }
  | {
      readonly type: "turn-ended";
      readonly turnId: string;
      readonly outcome: TurnOutcome;
      readonly finalText?: string;
      /** Ben stopped it, in a TUI. */
      readonly benStopped: boolean;
      /** Deliveries the Harness accepted for the turn and dropped unread. */
      readonly dropped: ReadonlyArray<string>;
      /** Deliveries the Harness says the turn read, for a source whose Harness may hold some. */
      readonly read?: ReadonlyArray<string>;
      /** The Harness reported background work that holds the Reply (#48). */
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
      /** Deliveries the Harness says the turn read. */
      readonly read: ReadonlyArray<string>;
    }
  | { readonly type: "session-changed"; readonly sessionRef: string }
  | {
      /** The Harness session ended: its process or TUI went away, or it was cleared. */
      readonly type: "session-ended";
      /** Ben stopped the running turn, in his TUI, before it closed. */
      readonly benStopped: boolean;
      /**
       * The TUI died mid-turn: the turn stays open, and Detach continues it Headless (#10).
       */
      readonly keepsTurnOpen: boolean;
      readonly typedBy?: TypedBy;
    }
  /** Ben typed into the Harness's TUI, before any turn it starts. */
  | { readonly type: "ben-spoke" };

/**
 * Cuts the open turn: it ends as interrupted, for a process that went away mid-turn, a turn that
 * started before it finished, or Ben's stop.
 */
const cutTurn = (open: Pick<TurnRow, "turn_id"> | undefined, detail: string): Array<NewEvent> =>
  open === undefined
    ? []
    : [
        {
          type: TURN_ENDED_EVENT,
          payload: { turnId: open.turn_id, outcome: "interrupted", detail },
        },
      ];

/** Cuts the Thread's open turn, if it has one (`cutTurn`). */
export const cutOpenTurn = (readModel: ReadModel.ReadModel, threadId: string, detail: string) =>
  readModel.openTurn(threadId).pipe(Effect.map((open) => cutTurn(open, detail)));

/** What turns ending in one command did about Ben (`confirmsBenAtEnd`). */
interface BenConfirmed {
  readonly events: ReadonlyArray<NewEvent>;
  readonly effects: ReadonlyArray<NewEffect>;
  /** Ben spoke: what `inbox.benSpoke` staged. */
  readonly spoke?: Reset;
  /** Turns read as Ben's that were not his. */
  readonly corrected: ReadonlySet<string>;
}

const NO_BEN: BenConfirmed = {
  events: [],
  effects: [],
  corrected: new Set(),
};

type EndingTurn = Pick<TurnRow, "turn_id" | "origin" | "prompt_id">;

export const make = (sql: SqlClient.SqlClient, inbox: Inbox) => {
  const { readModel, threadById } = Decisions.make(sql);

  /** A delivery's Messages still on their way, if it is unfinished. */
  const deliveringOf = (deliveryId: string) =>
    inbox.unfinished(deliveryId).pipe(Effect.map((found) => found?.messages ?? []));

  /** Who a turn a delivery started counts as: a Continuation, or regent delivering Messages. */
  const deliveryOrigin = (deliveryId: string) =>
    deliveringOf(deliveryId).pipe(
      Effect.map((messages) =>
        messages.length > 0 && messages.every((message) => message.sender === REGENT_SENDER)
          ? ("continuation" as const)
          : ("regent" as const),
      ),
    );

  /**
   * A Continuation's turn spends a Wake (#7), unless its delivery is free: a planned restart's
   * Continuation, or one Ben released, or one the Wake that sent it already paid for.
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
   * Ben spoke to the Thread: its Wake budget and its descendants' reset, and a hold on its Inbox
   * is released (#7, amendment 11 of #1).
   */
  const benSpoke = inbox.benSpoke;

  /**
   * Turns ending that the source read as Ben's (`confirmsBenAtEnd`): one its `typedBy` says
   * someone else typed becomes the Harness's; any other counts as Ben speaking, once.
   */
  const confirmBen = Effect.fn("TurnLedger.confirmBen")(function* (
    threadId: string,
    source: TurnSource,
    ending: ReadonlyArray<EndingTurn | undefined>,
    typedBy: TypedBy | undefined,
  ) {
    if (!source.confirmsBenAtEnd) return NO_BEN;
    const events: Array<NewEvent> = [];
    const corrected = new Set<string>();
    let confirmed = false;
    for (const turn of ending) {
      if (turn?.origin !== "ben" || turn.prompt_id === null) continue;
      if (typedBy?.[turn.prompt_id] === "other") {
        corrected.add(turn.turn_id);
        events.push({
          type: TURN_ORIGIN_CORRECTED,
          payload: { turnId: turn.turn_id, origin: "harness" },
        });
      } else {
        confirmed = true;
      }
    }
    if (!confirmed) return { ...NO_BEN, events, corrected };
    const spoke = yield* benSpoke(threadId);
    return {
      events: [...events, ...spoke.events],
      effects: spoke.effects,
      spoke,
      corrected,
    } satisfies BenConfirmed;
  });

  /**
   * Ben's stop holds the Inbox until he next speaks (amendment 11 of #1). A turn of his that
   * ended in this same command may have released an earlier hold: this stop holds it again.
   */
  const holdForBen = (threadId: string, ben: BenConfirmed) =>
    inbox.hold(threadId, { again: ben.spoke !== undefined });

  /** Deliveries the Harness read in the turn that are still unfinished, marked sent. */
  const readDeliveries = Effect.fn("TurnLedger.readDeliveries")(function* (
    threadId: string,
    source: TurnSource,
    read: ReadonlyArray<string> | undefined,
  ) {
    const listed = new Set(read);
    const folded = (yield* readModel.unfinishedDeliveries(threadId)).filter((delivery) =>
      source.idleHoldsNothing ? delivery.status === "sent" : listed.has(delivery.delivery_id),
    );
    const events: Array<NewEvent> = [];
    for (const delivery of folded) {
      const messageIds = (yield* deliveringOf(delivery.delivery_id)).map(
        (message) => message.message_id,
      );
      events.push({
        type: DELIVERY_SENT_EVENT,
        payload: { deliveryId: delivery.delivery_id, messageIds, done: true },
      });
    }
    return { events, deliveryIds: folded.map((delivery) => delivery.delivery_id) };
  });

  /** The origin a turn takes from its delivery or, without one, from who typed it. */
  const originOf = Effect.fn("TurnLedger.originOf")(function* (
    deliveryId: string | undefined,
    byBen: boolean,
  ) {
    const fromDelivery =
      deliveryId === undefined ? undefined : (yield* inbox.unfinished(deliveryId))?.delivery;
    const origin: TurnOrigin =
      fromDelivery !== undefined
        ? yield* deliveryOrigin(fromDelivery.delivery_id)
        : byBen
          ? "ben"
          : "harness";
    return { origin, deliveryId: fromDelivery?.delivery_id };
  });

  /** A delivery the source names, if it is still unfinished. */
  const unfinishedDelivery = Effect.fn("TurnLedger.unfinishedDelivery")(function* (
    deliveryId: string | undefined,
  ) {
    if (deliveryId === undefined) return undefined;
    return (yield* inbox.unfinished(deliveryId))?.delivery.delivery_id;
  });

  const startEvents = Effect.fn("TurnLedger.startEvents")(function* (
    threadId: string,
    turn: {
      readonly turnId: string;
      readonly origin: TurnOrigin;
      readonly deliveryId: string | undefined;
      readonly promptId: string | undefined;
    },
  ) {
    return [
      {
        type: TURN_STARTED_EVENT,
        payload: {
          turnId: turn.turnId,
          origin: turn.origin,
          deliveryId: turn.deliveryId ?? null,
          ...(turn.promptId === undefined ? {} : { promptId: turn.promptId }),
        },
      },
      ...(yield* Requests.responderStarted(sql, threadId)),
    ];
  });

  const turnStarted = Effect.fn("TurnLedger.turnStarted")(function* (
    commandId: string,
    threadId: string,
    source: TurnSource,
    input: Extract<TurnInput, { readonly type: "turn-started" }>,
  ) {
    // A turn the ledger has is never started again: a duplicate report.
    if ((yield* readModel.turn(input.turnId)) !== undefined) return {};
    const open = yield* readModel.openTurn(threadId);
    const derived = yield* originOf(input.deliveryId, input.byBen);
    const origin = input.origin ?? derived.origin;
    const deliveryId =
      input.origin === undefined ? derived.deliveryId : yield* unfinishedDelivery(input.deliveryId);
    // The turn this one cuts short may have been Ben's.
    const cut = yield* confirmBen(threadId, source, [open], input.typedBy);
    return combine(
      {
        events: [
          ...cutTurn(open, "another turn started before it finished"),
          ...cut.events,
          ...(yield* startEvents(threadId, {
            turnId: input.turnId,
            origin,
            deliveryId,
            promptId: input.promptId,
          })),
        ],
        effects: cut.effects,
      },
      origin === "ben" && !source.confirmsBenAtEnd ? yield* benSpoke(threadId) : {},
      {
        events:
          origin === "continuation"
            ? yield* wakeSpendForContinuation(input.turnId, deliveryId)
            : [],
      },
      yield* joinQuiet(commandId, threadId, source),
    );
  });

  /** The quiet Messages waiting join a turn that starts (#227), when the source has no way of its own. */
  const joinQuiet = Effect.fn("TurnLedger.joinQuiet")(function* (
    commandId: string,
    threadId: string,
    source: TurnSource,
  ) {
    const thread = yield* threadById(threadId);
    if (source.addsToPrompt || thread === undefined) return {};
    const joined = yield* inbox.joinTurn(commandId, thread, "steer");
    return { events: joined.events, effects: joined.effects };
  });

  const turnEnded = Effect.fn("TurnLedger.turnEnded")(function* (
    commandId: string,
    threadId: string,
    now: number,
    source: TurnSource,
    input: Extract<TurnInput, { readonly type: "turn-ended" }>,
  ) {
    const open = yield* readModel.openTurn(threadId);
    const events: Array<NewEvent> = [];
    /** Deliveries this command finishes, which delivery must not count as under way. */
    const closing = new Set<string>();
    let ending: EndingTurn | undefined;
    let endingDelivery: string | null = null;
    let cut: TurnRow | undefined;
    if (open?.turn_id === input.turnId) {
      ending = open;
      endingDelivery = open.delivery_id;
    } else if (input.started !== undefined) {
      if ((yield* readModel.turn(input.turnId)) !== undefined) return {};
      const { started } = input;
      const { deliveryId } = started;
      if (started.cutsOpen) {
        cut = open;
        events.push(...cutTurn(open, "another turn ended before it finished"));
      }
      events.push(
        ...(yield* startEvents(threadId, {
          turnId: input.turnId,
          origin: started.origin,
          deliveryId,
          promptId: started.promptId,
        })),
      );
      const unfinished = yield* unfinishedDelivery(deliveryId);
      if (unfinished !== undefined) closing.add(unfinished);
      ending = {
        turn_id: input.turnId,
        origin: started.origin,
        prompt_id: started.promptId ?? null,
      };
      endingDelivery = deliveryId ?? null;
    }
    let ben = NO_BEN;
    let reply: Requests.Planned = { events: [], effects: [] };
    if (ending !== undefined) {
      events.push({
        type: TURN_ENDED_EVENT,
        payload: {
          turnId: input.turnId,
          outcome: input.outcome,
          finalText: input.finalText ?? null,
          ...(input.backgroundPending === undefined
            ? {}
            : { backgroundPending: input.backgroundPending }),
        },
      });
      ben = yield* confirmBen(threadId, source, [ending], input.typedBy);
      events.push(...ben.events);
      // A prompt the Harness accepted that folded into this turn was read in it, so this turn
      // serves its Request too.
      const read = yield* readDeliveries(threadId, source, input.read);
      events.push(...read.events);
      for (const deliveryId of read.deliveryIds) closing.add(deliveryId);
      if (!source.endCheckedLater) {
        reply = yield* Requests.implicitReply(sql, commandId, now, threadId, {
          turnId: input.turnId,
          outcome: input.outcome,
          origin: ben.corrected.has(ending.turn_id) ? "harness" : ending.origin,
          deliveryIds: [
            ...(endingDelivery === null ? [] : [endingDelivery]),
            ...read.deliveryIds.filter((deliveryId) => deliveryId !== endingDelivery),
          ],
          finalText: input.finalText ?? null,
          backgroundPending: input.backgroundPending ?? false,
        });
      }
    }
    // A turn the source reported late, while a later one runs, leaves that one be.
    const stillOpen = open !== undefined && open !== cut && open.turn_id !== input.turnId;
    const expired =
      source.settlesApprovals || stillOpen
        ? {}
        : yield* expireApprovals(sql, commandId, now, { threadId, reason: "its turn ended" });
    // Dropped unread, and the Harness holds nothing: back to the Inbox.
    const dropped = yield* inbox.requeue(input.dropped);
    events.push(...dropped.events);
    if (input.benStopped) {
      events.push(...(yield* holdForBen(threadId, ben)));
      return combine({ events, effects: ben.effects }, expired, reply);
    }
    if (stillOpen) return combine({ events, effects: ben.effects }, expired, reply);
    const next = yield* inbox.deliver(commandId, threadId, {
      finishing: [...closing],
      requeued: dropped,
      ...(ben.spoke === undefined ? {} : { reset: ben.spoke }),
    });
    return combine({ events, effects: ben.effects }, expired, reply, next);
  });

  /**
   * The second report of an ended turn (`endCheckedLater`). The first report stands, with one
   * exception: Claude reports an API error, a 429 among them, as a success to its hooks, so a
   * check may fail a completed turn (amendment 7 of #1). The Reply waited for this.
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
    const events: Array<NewEvent> = [...read.events];
    let reply: Requests.Planned = { events: [], effects: [] };
    if (turn.status === "completed" && input.outcome === "failed") {
      events.push({
        type: TURN_ENDED_EVENT,
        payload: { turnId: turn.turn_id, outcome: "failed", finalText: null },
      });
    } else if (turn.status === "completed" && input.outcome === "completed") {
      reply = yield* Requests.implicitReply(sql, commandId, now, threadId, {
        turnId: turn.turn_id,
        outcome: "completed",
        origin: turn.origin,
        deliveryIds: turn.delivery_id === null ? [] : [turn.delivery_id],
        finalText: turn.final_text,
        backgroundPending: turn.background_pending === 1,
      });
    }
    if (input.read.length === 0 || (yield* readModel.openTurn(threadId)) !== undefined) {
      return combine({ events }, reply);
    }
    const next = yield* inbox.deliver(commandId, threadId, { finishing: read.deliveryIds });
    return combine({ events }, reply, next);
  });

  const sessionChanged = Effect.fn("TurnLedger.sessionChanged")(function* (
    threadId: string,
    sessionRef: string,
  ) {
    const thread = yield* threadById(threadId);
    if (thread === undefined || thread.session_ref === sessionRef) return {};
    return {
      events: [{ type: SESSION_CHANGED, payload: { sessionRef, previous: thread.session_ref } }],
    };
  });

  /**
   * The session ended, so its open turn ended with it. Nothing is delivered: the session's
   * process or TUI is going away, and its exit or Detach delivers what waited.
   */
  const sessionEnded = Effect.fn("TurnLedger.sessionEnded")(function* (
    commandId: string,
    threadId: string,
    now: number,
    source: TurnSource,
    input: Extract<TurnInput, { readonly type: "session-ended" }>,
  ) {
    const expired = source.settlesApprovals
      ? {}
      : yield* expireApprovals(sql, commandId, now, { threadId, reason: "its session ended" });
    const open = yield* readModel.openTurn(threadId);
    if (open !== undefined && input.keepsTurnOpen) return expired;
    const benStopped = open !== undefined && input.benStopped;
    const ben = yield* confirmBen(threadId, source, [open], input.typedBy);
    return combine(
      {
        events: [
          ...cutTurn(
            open,
            benStopped ? "the human stopped it" : "the session ended before it finished",
          ),
          ...ben.events,
          ...(benStopped ? yield* holdForBen(threadId, ben) : []),
        ],
        effects: ben.effects,
      },
      expired,
    );
  });

  /** Records one translated report from a source in the Thread's ledger. */
  const record: (
    commandId: string,
    threadId: string,
    now: number,
    source: TurnSource,
    input: TurnInput,
  ) => Effect.Effect<Decision, SqlError> = Effect.fn("TurnLedger.record")(
    function* (commandId, threadId, now, source, input) {
      switch (input.type) {
        case "turn-started":
          return yield* turnStarted(commandId, threadId, source, input);
        case "turn-ended":
          return yield* turnEnded(commandId, threadId, now, source, input);
        case "turn-checked":
          return yield* turnChecked(commandId, threadId, now, source, input);
        case "session-changed":
          return yield* sessionChanged(threadId, input.sessionRef);
        case "session-ended":
          return yield* sessionEnded(commandId, threadId, now, source, input);
        case "ben-spoke":
          return yield* benSpoke(threadId);
      }
    },
  );

  return { record };
};

export type TurnLedger = ReturnType<typeof make>;

/** What a translator reads and records with. */
export interface TranslatorContext {
  readonly sql: SqlClient.SqlClient;
  readonly decisions: Decisions.Decisions;
  readonly inbox: Inbox;
  readonly ledger: TurnLedger;
  readonly harnesses: HarnessRegistry;
}

/**
 * A source of turns: the commands its Harness's reports arrive as, each translated into
 * `TurnInput` for the ledger. The Daemon composition hands them to the Headless module, which
 * so knows no Harness's reports.
 */
export type TurnTranslator = (
  context: TranslatorContext,
) => Readonly<Record<string, CommandHandler>>;
