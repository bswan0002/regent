/**
 * The one table of delivery transitions (#409, ADR-0017), and the one module that applies a
 * delivery's move (#691). A caller names why a delivery moves, a cause, and never the status it
 * reaches. The module checks the cause's `from` and skips a delivery the cause may not move,
 * builds the event of the status its `to` names, and, when its `requeues` says so, puts the
 * Messages back in the inbox in their arrival slots, with a steer's outcome back to queued. It is
 * a planner: it returns events, and its callers stage them, in their own order (#300, #326).
 *
 * Each status a delivery can reach has one event, and each of those events' projectors moves a
 * delivery only from a `from` status of a cause whose `to` is its status. The Messages move only
 * if the delivery did. A projector that finds the delivery elsewhere changes nothing.
 *
 * Prior art: Cyclops keeps one transition table for its notification attempts
 * (`cyclops-proto/src/notification.rs:175-213`, see `docs/research/prior-art-cyclops.md`,
 * idea 1). t3code keeps no delivery record and no table. Its run's status moves inline, and its
 * guard is a compare-and-set at write time (`EventSink.writeIfRunCurrent`,
 * `apps/server/src/orchestration-v2/EventSink.ts`), which the projector guards follow. Deviation:
 * the guard's statuses come from this table, not from each caller.
 */
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { newEvent } from "../engine/Event.ts";
import { type NewEvent, planners, projector } from "../engine/Module.ts";
import {
  DeliveryCancelled,
  DeliveryFailed,
  DeliveryScheduled,
  DeliverySendRecorded,
  DeliverySent,
  DeliverySettled,
  type DeliveryVerdict,
  MessageOutcomeChanged,
} from "./decisions.ts";
import * as ReadModel from "./readModel.ts";

export type DeliveryStatus = ReadModel.DeliveryRow["status"];

interface Transition {
  readonly from: ReadonlyArray<DeliveryStatus>;
  readonly to: DeliveryStatus;
  /** The delivery's Messages go back to the inbox, in their arrival slots. */
  readonly requeues: boolean;
  /** Nothing will settle whether the harness read it, so its Messages go as a possible repeat. */
  readonly marksPossibleRepeat?: true;
}

export const DELIVERY_TRANSITIONS = {
  /**
   * The send: the driver is about to write the prompt to the harness (`delivery.send`, #412).
   * The command also requires that the receiving process still holds the lease.
   */
  send: { from: ["scheduled"], to: "sent", requeues: false },
  /** The harness consumed the prompt and starts no turn for it (`DELIVERY_CONFIRM`, handled). */
  handled: { from: ["sent"], to: "done", requeues: false },
  /**
   * Evidence of reading: the turn it started began, the harness read its steer, a turn ended
   * having read it, or a hook joined it to the prompt that started a turn.
   */
  read: { from: ["scheduled", "sent"], to: "done", requeues: false },
  /** The retries ran out on errors raised before the send. */
  "retries-exhausted": { from: ["scheduled"], to: "failed", requeues: false },
  /** Evidence of not reading: the harness, or the TUI's adapter, dropped it unread. */
  "input-dropped": { from: ["scheduled", "sent"], to: "cancelled", requeues: true },
  /**
   * Evidence of not reading: the harness answered the write with a refusal (pi `success:false`,
   * a Codex error reply).
   */
  refused: { from: ["sent"], to: "cancelled", requeues: true },
  /** An attach takes the session: what headless never sent goes to the TUI. */
  attach: { from: ["scheduled"], to: "cancelled", requeues: true },
  /**
   * An attach cancelled the pending settle of what a gone process or TUI was sent (#705):
   * nothing will answer it now, so it goes to the new TUI.
   */
  "settle-cancelled": {
    from: ["sent"],
    to: "cancelled",
    requeues: true,
    marksPossibleRepeat: true,
  },
  /** A Thread stop cancels what is not yet claimed; a claimed one finishes and is interrupted. */
  stop: { from: ["scheduled"], to: "cancelled", requeues: true },
  /**
   * The session is lost (#14): the delivery's start found it so, its process could not resume
   * it, or settling found its record gone. The next start replaces it, seeded with the Thread's
   * record, so a new session never saw the delivery.
   */
  "session-lost": { from: ["scheduled", "sent"], to: "cancelled", requeues: true },
  /** The delivery's start found the Thread's directory missing (#242). */
  "directory-missing": { from: ["scheduled"], to: "cancelled", requeues: true },
  /** The harness the Thread changed to could not start (#851): its Messages go to the one it left. */
  "harness-failed": { from: ["scheduled", "sent"], to: "cancelled", requeues: true },
  /** Its process exited with deliveries sent before it, which are settled first (#413). */
  settling: { from: ["scheduled"], to: "cancelled", requeues: true },
  /** Crash recovery: the effect that would have sent it was cancelled. */
  recovery: { from: ["scheduled"], to: "cancelled", requeues: true },
  /** The Thread is archived: its deliveries end with it, and its Messages fail. */
  archive: { from: ["scheduled", "sent"], to: "cancelled", requeues: false },
  /**
   * Settling (#413): the harness's record shows it read the delivery, after its process was
   * gone or its TUI closed (#414).
   */
  "settled-read": { from: ["sent"], to: "done", requeues: false },
  /** Settling: the harness's record shows it never read the delivery. */
  "settled-unread": { from: ["sent"], to: "cancelled", requeues: true },
  /**
   * Settling: the harness's record can't tell, so the Messages go again, marked as a possible
   * repeat.
   */
  "settled-unknown": { from: ["sent"], to: "cancelled", requeues: true },
} as const satisfies Record<string, Transition>;

export type DeliveryCause = keyof typeof DELIVERY_TRANSITIONS;

/** A cause that puts a delivery's Messages back in the inbox. */
export type RequeueCause = {
  [Cause in DeliveryCause]: (typeof DELIVERY_TRANSITIONS)[Cause]["requeues"] extends true
    ? Cause
    : never;
}[DeliveryCause];

/** A status some cause moves a delivery to. */
export type ReachedStatus = (typeof DELIVERY_TRANSITIONS)[DeliveryCause]["to"];

const CAUSES = Object.keys(DELIVERY_TRANSITIONS) as ReadonlyArray<DeliveryCause>;

/** Whether `cause` may move a delivery that is now `status`. */
export const allows = (cause: DeliveryCause, status: DeliveryStatus): boolean =>
  (DELIVERY_TRANSITIONS[cause].from as ReadonlyArray<DeliveryStatus>).includes(status);

/**
 * The statuses a projector moves a delivery to `status` from: the `from` of every cause whose
 * `to` is `status`.
 */
export const guard = (status: ReachedStatus): ReadonlyArray<DeliveryStatus> => [
  ...new Set(
    CAUSES.filter((cause) => DELIVERY_TRANSITIONS[cause].to === status).flatMap(
      (cause) => DELIVERY_TRANSITIONS[cause].from,
    ),
  ),
];

/** The one event that moves a delivery to each status the table reaches. */
export const EVENT_OF = {
  sent: DeliverySendRecorded,
  done: DeliverySent,
  failed: DeliveryFailed,
  cancelled: DeliveryCancelled,
} as const satisfies Record<ReachedStatus, unknown>;

type To<Cause extends DeliveryCause> = (typeof DELIVERY_TRANSITIONS)[Cause]["to"];

/** What a cause needs beyond the delivery, by the status it reaches. */
export type Needs<Cause extends DeliveryCause> =
  To<Cause> extends "sent"
    ? {
        /** The exact prompt text the driver writes. */
        readonly text: string;
        /** The lease generation of the process it is written to. */
        readonly generation: string;
        /** Where the harness's record stood just before the send (#909). */
        readonly checkpoint?: string;
      }
    : To<Cause> extends "failed"
      ? { readonly error: string }
      : To<Cause> extends "cancelled"
        ? {
            /** Moves it only while its effect is still unclaimed, checked in the transaction. */
            readonly unclaimedOnly?: boolean;
            /** Messages the caller fails, which stay out of the inbox: a stop's withdrawn ones. */
            readonly fails?: ReadonlySet<string>;
            /**
             * Every Message put back is queued again, whatever its outcome, not only a steer's:
             * a stop's (#50), whose Messages leave whatever their Request asked of them.
             */
            readonly queuesAll?: boolean;
          }
        : {
            /** The harness read a steer into its running turn: its Messages count as steered. */
            readonly steered?: boolean;
          };

type UnionToIntersection<U> = (U extends unknown ? (u: U) => void : never) extends (
  i: infer I,
) => void
  ? I
  : never;

/**
 * What every cause in `Cause` needs: a call that names one of several causes gives what each of
 * them needs, so `plan(cause as "send" | "read", …)` still requires the send's text.
 */
type AllNeeds<Cause extends DeliveryCause> = UnionToIntersection<
  Cause extends DeliveryCause ? Needs<Cause> : never
>;

/** `needs`, which a caller may leave out when every field is optional. */
type NeedsArgument<Cause extends DeliveryCause> =
  object extends AllNeeds<Cause> ? [needs?: AllNeeds<Cause>] : [needs: AllNeeds<Cause>];

/** A delivery and the Messages it carries that are still on their way. */
export interface Carried {
  readonly delivery: Pick<ReadModel.DeliveryRow, "delivery_id" | "status" | "kind">;
  readonly messages: ReadonlyArray<
    Pick<ReadModel.MessageRow, "message_id" | "outcome" | "possible_repeat">
  >;
}

/** Records a later outcome on the Messages `only` picks, when it picks any. */
const outcomeChange = (
  messages: Carried["messages"],
  outcome: "queued" | "steered",
  only: (message: Carried["messages"][number]) => boolean,
): Array<NewEvent> => {
  const changed = messages.filter(only).map((message) => message.message_id);
  return changed.length === 0
    ? []
    : [newEvent(MessageOutcomeChanged, { messageIds: changed, outcome })];
};

/** The Messages `cause` puts back in the inbox: none, or all but those the caller fails. */
const requeued = (
  cause: DeliveryCause,
  messages: Carried["messages"],
  fails: ReadonlySet<string> | undefined,
): Carried["messages"] =>
  DELIVERY_TRANSITIONS[cause].requeues
    ? messages.filter((message) => fails?.has(message.message_id) !== true)
    : [];

/**
 * The events of `cause`'s move of `carried`, or undefined when the cause may not move it from
 * its status. Pure: the table test asks it of every cause.
 */
export const plan = <Cause extends DeliveryCause>(
  cause: Cause,
  carried: Carried,
  ...[needs]: NeedsArgument<Cause>
): ReadonlyArray<NewEvent> | undefined => {
  if (!allows(cause, carried.delivery.status)) return undefined;
  const { to } = DELIVERY_TRANSITIONS[cause] as Transition;
  const deliveryId = carried.delivery.delivery_id;
  const messageIds = carried.messages.map((message) => message.message_id);
  // `needs` is typed by the cause at the call; here it is read by the status it reaches.
  const given = (needs ?? {}) as Partial<
    Needs<"send"> & Needs<"retries-exhausted"> & Needs<"stop"> & Needs<"read">
  >;
  switch (to) {
    case "sent":
      return [
        newEvent(EVENT_OF.sent, {
          deliveryId,
          messageIds,
          text: given.text ?? "",
          generation: given.generation ?? "",
          ...(given.checkpoint === undefined ? {} : { checkpoint: given.checkpoint }),
          ...(carried.messages.some((message) => message.possible_repeat === 1)
            ? { possibleRepeat: true }
            : {}),
        }),
      ];
    case "done":
      return [
        ...(given.steered === true && carried.delivery.kind === "steer"
          ? outcomeChange(carried.messages, "steered", (message) => message.outcome !== "steered")
          : []),
        newEvent(EVENT_OF.done, { deliveryId, messageIds, done: true }),
      ];
    case "failed":
      return [newEvent(EVENT_OF.failed, { deliveryId, messageIds, error: given.error ?? "" })];
    case "cancelled": {
      const back = requeued(cause, carried.messages, given.fails);
      return [
        newEvent(EVENT_OF.cancelled, {
          deliveryId,
          requeue: back.map((message) => message.message_id),
          ...(given.unclaimedOnly === true ? { unclaimedOnly: true } : {}),
          ...((DELIVERY_TRANSITIONS[cause] as Transition).marksPossibleRepeat === true &&
          back.length > 0
            ? { possibleRepeat: true }
            : {}),
        }),
        // A steer that went back to the queue, through no fault of the Messages in it; for a
        // stop, every Message it puts back.
        ...outcomeChange(
          back,
          "queued",
          (message) => given.queuesAll === true || message.outcome === "steer-requested",
        ),
      ];
    }
    case "scheduled":
      return undefined;
  }
};

/**
 * A prompt a harness hook joins to the turn starting now (#227, #231): scheduled and read in one
 * command. The delivery is new, so no guard applies.
 */
export const joined = (
  deliveryId: string,
  messages: Carried["messages"],
): ReadonlyArray<NewEvent> => [
  newEvent(DeliveryScheduled, {
    deliveryId,
    messageIds: messages.map((message) => message.message_id),
    kind: "prompt",
  }),
  ...(plan("read", {
    delivery: { delivery_id: deliveryId, status: "scheduled", kind: "prompt" },
    messages,
  }) ?? []),
];

/** The one status a delivery is accepted in. */
const ACCEPTS: DeliveryStatus = "sent";

/**
 * Accepting a sent delivery (`DELIVERY_CONFIRM`, accepted): the harness took it, and it moves no
 * status, so it is no cause. Its event records when, and only while the delivery is sent (#412).
 */
export const accepted = (carried: Carried): ReadonlyArray<NewEvent> | undefined =>
  carried.delivery.status === ACCEPTS
    ? [
        newEvent(EVENT_OF.done, {
          deliveryId: carried.delivery.delivery_id,
          messageIds: [],
          done: false,
        }),
      ]
    : undefined;

/** The cause each settle verdict moves a delivery for (#413, ADR-0017). */
const SETTLED_BY = {
  read: "settled-read",
  unread: "settled-unread",
  unknown: "settled-unknown",
  lost: "session-lost",
} as const satisfies Record<typeof DeliveryVerdict.Type, DeliveryCause>;

/** What a move did: its events, the deliveries it moved, and the Messages it put back. */
export interface Moved {
  readonly events: Array<NewEvent>;
  readonly deliveryIds: ReadonlySet<string>;
  readonly messageIds: ReadonlySet<string>;
}

/** The deliveries a move is for: the listed ones, or a Thread's unfinished ones. */
export type Which = ReadonlyArray<string> | { readonly threadId: string };

export const make = (sql: SqlClient.SqlClient) => {
  const readModel = ReadModel.make(sql);

  /** A delivery still on its way, and its Messages that are. */
  const unfinished = Effect.fn("deliveryTransitions.unfinished")(function* (deliveryId: string) {
    const delivery = (yield* sql<ReadModel.DeliveryRow>`
      SELECT * FROM deliveries WHERE delivery_id = ${deliveryId}
    `)[0];
    if (delivery?.status !== "scheduled" && delivery?.status !== "sent") return undefined;
    const messages = (yield* sql<ReadModel.MessageRow>`
      SELECT * FROM messages WHERE delivery_id = ${deliveryId} ORDER BY rowid
    `).filter((message) => message.status === "delivering");
    return { delivery, messages };
  });

  /** An unfinished delivery that `cause` may move from its status now. */
  const movable = Effect.fn("deliveryTransitions.movable")(function* (
    deliveryId: string,
    cause: DeliveryCause,
  ) {
    const found = yield* unfinished(deliveryId);
    return found !== undefined && allows(cause, found.delivery.status) ? found : undefined;
  });

  /** Whether the effect that would send the delivery is still unclaimed. */
  const unclaimed = (deliveryId: string) =>
    sql`
      SELECT 1 FROM effect_outbox WHERE effect_id = ${`effect:${deliveryId}`} AND status = 'pending'
    `.pipe(Effect.map((rows) => rows.length > 0));

  /**
   * Moves each delivery `which` names for `cause`, skipping any the cause may not move, and with
   * `unclaimedOnly` any whose effect is claimed.
   */
  const move = Effect.fn("deliveryTransitions.move")(function* <Cause extends DeliveryCause>(
    cause: Cause,
    which: Which,
    ...needs: NeedsArgument<Cause>
  ) {
    const given = needs[0] as Needs<"stop"> | undefined;
    const onlyUnclaimed = given?.unclaimedOnly === true;
    const deliveryIds =
      "threadId" in which
        ? (yield* readModel.unfinishedDeliveries(which.threadId)).map(
            (delivery) => delivery.delivery_id,
          )
        : which;
    const events: Array<NewEvent> = [];
    const moved = new Set<string>();
    const messageIds = new Set<string>();
    for (const deliveryId of deliveryIds) {
      if (onlyUnclaimed && !(yield* unclaimed(deliveryId))) continue;
      const found = yield* unfinished(deliveryId);
      const planned = found === undefined ? undefined : plan(cause, found, ...needs);
      if (found === undefined || planned === undefined) continue;
      moved.add(deliveryId);
      for (const message of requeued(cause, found.messages, given?.fails)) {
        messageIds.add(message.message_id);
      }
      events.push(...planned);
    }
    return { events, deliveryIds: moved, messageIds } satisfies Moved;
  });

  /** A delivery sent and not yet resolved: one an accept, or a late steer, applies to. */
  const sent = Effect.fn("deliveryTransitions.sent")(function* (deliveryId: string) {
    const found = yield* unfinished(deliveryId);
    return found?.delivery.status === ACCEPTS ? found : undefined;
  });

  /** Accepts a sent delivery: its event, or none when it is not sent. */
  const accept = Effect.fn("deliveryTransitions.accept")(function* (deliveryId: string) {
    const found = yield* unfinished(deliveryId);
    return [...((found === undefined ? undefined : accepted(found)) ?? [])];
  });

  /**
   * A settle's verdict on a sent delivery (#413): the verdict's record beside its cause's move,
   * or undefined when the cause may not move it. The record moves no status. A `read` verdict's
   * move is the turn the Turn ledger records for it (`readAtTurnStart`), so it has no event here.
   */
  const settle = Effect.fn("deliveryTransitions.settle")(function* (
    deliveryId: string,
    verdict: typeof DeliveryVerdict.Type,
  ) {
    const cause = SETTLED_BY[verdict];
    const found = yield* movable(deliveryId, cause);
    if (found === undefined) return undefined;
    const carriedIds = found.messages.map((message) => message.message_id);
    const events: Array<NewEvent> = [
      newEvent(DeliverySettled, { deliveryId, messageIds: carriedIds, verdict }),
      ...(cause === "settled-read" ? [] : (plan(cause, found) ?? [])),
    ];
    const requeue = new Set(
      requeued(cause, found.messages, undefined).map((message) => message.message_id),
    );
    return { delivery: found.delivery, cause, events, messageIds: requeue };
  });

  return planners({ move, unfinished, movable, sent, accept, settle });
};

export type DeliveryMoves = ReturnType<typeof make>;

/**
 * The projectors of the events that move a delivery, each guarded by the table: it moves the
 * delivery only from a status `guard` allows for the status it reaches, and moves the Messages
 * only if it moved the delivery.
 */
export const projectors = (sql: SqlClient.SqlClient) => [
  projector(EVENT_OF.sent, (event) => {
    const p = event.payload;
    return sql`
      UPDATE deliveries SET status = 'sent', sent_text = ${p.text},
        sent_generation = ${p.generation}, sent_at = ${event.occurredAt},
        sent_checkpoint = ${p.checkpoint ?? null},
        updated_at = ${event.occurredAt}
      WHERE delivery_id = ${p.deliveryId} AND ${sql.in("status", guard("sent"))}
    `.pipe(Effect.asVoid);
  }),
  projector(
    EVENT_OF.done,
    Effect.fn("deliveryTransitions.projectDone")(function* (event) {
      const p = event.payload;
      if (!p.done) {
        // Accepted: no status moves, and the time is recorded once.
        yield* sql`
          UPDATE deliveries SET accepted_at = ${event.occurredAt}
          WHERE delivery_id = ${p.deliveryId} AND accepted_at IS NULL
        `;
      } else {
        const moved = yield* sql`
          UPDATE deliveries SET status = 'done', updated_at = ${event.occurredAt}
          WHERE delivery_id = ${p.deliveryId} AND ${sql.in("status", guard("done"))}
          RETURNING delivery_id
        `;
        if (moved.length === 0) return;
      }
      if (p.messageIds.length > 0) {
        yield* sql`
          UPDATE messages SET status = 'delivered', delivered_at = ${event.occurredAt}
          WHERE ${sql.in("message_id", p.messageIds)}
        `;
      }
    }),
  ),
  projector(
    EVENT_OF.failed,
    Effect.fn("deliveryTransitions.projectFailed")(function* (event) {
      const p = event.payload;
      const moved = yield* sql`
        UPDATE deliveries SET status = 'failed', updated_at = ${event.occurredAt}
        WHERE delivery_id = ${p.deliveryId} AND ${sql.in("status", guard("failed"))}
        RETURNING delivery_id
      `;
      if (moved.length === 0 || p.messageIds.length === 0) return;
      yield* sql`
        UPDATE messages SET status = 'failed', failure = ${p.error}
        WHERE ${sql.in("message_id", p.messageIds)}
      `;
    }),
  ),
  projector(
    EVENT_OF.cancelled,
    Effect.fn("deliveryTransitions.projectCancelled")(function* (event) {
      const p = event.payload;
      if (p.unclaimedOnly === true) {
        const pending = yield* sql`
          SELECT 1 FROM effect_outbox
          WHERE effect_id = ${`effect:${p.deliveryId}`} AND status = 'pending'
        `;
        if (pending.length === 0) return;
      }
      const moved = yield* sql`
        UPDATE deliveries SET status = 'cancelled', updated_at = ${event.occurredAt}
        WHERE delivery_id = ${p.deliveryId} AND ${sql.in("status", guard("cancelled"))}
        RETURNING delivery_id
      `;
      if (moved.length === 0 || p.requeue.length === 0) return;
      // A Message already marked as a possible repeat keeps its mark.
      yield* sql`
        UPDATE messages SET status = 'pending', delivery_id = NULL,
          possible_repeat = MAX(possible_repeat, ${p.possibleRepeat === true ? 1 : 0})
        WHERE ${sql.in("message_id", p.requeue)}
      `;
    }),
  ),
];

/**
 * A turn's start read the delivery that started it, with no delivery event of its own: it moves
 * to done before the turn's own stage reads it, so the Wake budget is not charged twice (#300).
 * Its guard is the `read` cause's.
 */
export const readAtTurnStart = Effect.fn("deliveryTransitions.readAtTurnStart")(function* (
  sql: SqlClient.SqlClient,
  deliveryId: string,
  at: number,
) {
  const moved = yield* sql`
    UPDATE deliveries SET status = 'done', updated_at = ${at}
    WHERE delivery_id = ${deliveryId} AND ${sql.in("status", DELIVERY_TRANSITIONS.read.from)}
    RETURNING delivery_id
  `;
  if (moved.length === 0) return;
  yield* sql`
    UPDATE messages SET status = 'delivered', delivered_at = ${at}
    WHERE delivery_id = ${deliveryId} AND status = 'delivering'
  `;
});
