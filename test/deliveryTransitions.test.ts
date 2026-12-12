/**
 * The delivery transition table and the module that applies it (`src/headless/deliveryTransitions.ts`,
 * #409, #691): each cause's move, from its table row to the event it builds, and each projector's
 * guard, run against a migrated database. The socket-seam tests cover the commands that ask it
 * (`test/deliveryMoves.test.ts` names which test pins which move).
 */
// @effect-diagnostics nodeBuiltinImport:off -- The projector guards run against a real database file in a temporary directory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import { migrations } from "../src/daemon/migrations.ts";
import { newEvent } from "../src/engine/Event.ts";
import type { NewEvent, StoredEvent } from "../src/engine/Module.ts";
import {
  DeliveryCancelled,
  DeliveryFailed,
  DeliveryScheduled,
  DeliverySendRecorded,
  DeliverySent,
  MessageOutcomeChanged,
} from "../src/headless/decisions.ts";
import {
  allows,
  type Carried,
  DELIVERY_TRANSITIONS,
  type DeliveryCause,
  type DeliveryStatus,
  EVENT_OF,
  guard,
  joined,
  plan,
  projectors,
  readAtTurnStart,
  type ReachedStatus,
} from "../src/headless/deliveryTransitions.ts";
import * as NodeSqliteClient from "../src/sqlite/NodeSqliteClient.ts";

const CAUSES = Object.keys(DELIVERY_TRANSITIONS) as ReadonlyArray<DeliveryCause>;
const STATUSES: ReadonlyArray<DeliveryStatus> = [
  "scheduled",
  "sent",
  "done",
  "failed",
  "cancelled",
];
const FINAL: ReadonlyArray<DeliveryStatus> = ["done", "failed", "cancelled"];

type EventName = (typeof EVENT_OF)[ReachedStatus]["name"];

/** A cause's row: its move, the event it builds, whether it requeues, and where it came from. */
interface Row {
  readonly from: ReadonlyArray<DeliveryStatus>;
  readonly to: ReachedStatus;
  readonly event: EventName;
  readonly requeues: boolean;
  readonly marksPossibleRepeat?: true;
  readonly ticket: string;
}

const SENT = DeliverySendRecorded.name;
const DONE = DeliverySent.name;
const FAILED = DeliveryFailed.name;
const CANCELLED = DeliveryCancelled.name;

const ROWS: Record<DeliveryCause, Row> = {
  send: { from: ["scheduled"], to: "sent", event: SENT, requeues: false, ticket: "#412" },
  handled: { from: ["sent"], to: "done", event: DONE, requeues: false, ticket: "#409" },
  read: { from: ["scheduled", "sent"], to: "done", event: DONE, requeues: false, ticket: "#409" },
  "retries-exhausted": {
    from: ["scheduled"],
    to: "failed",
    event: FAILED,
    requeues: false,
    ticket: "#409",
  },
  "input-dropped": {
    from: ["scheduled", "sent"],
    to: "cancelled",
    event: CANCELLED,
    requeues: true,
    ticket: "ADR-0017",
  },
  refused: { from: ["sent"], to: "cancelled", event: CANCELLED, requeues: true, ticket: "#417" },
  attach: {
    from: ["scheduled"],
    to: "cancelled",
    event: CANCELLED,
    requeues: true,
    ticket: "#409",
  },
  "settle-cancelled": {
    from: ["sent"],
    to: "cancelled",
    event: CANCELLED,
    requeues: true,
    marksPossibleRepeat: true,
    ticket: "#705",
  },
  stop: { from: ["scheduled"], to: "cancelled", event: CANCELLED, requeues: true, ticket: "#50" },
  "session-lost": {
    from: ["scheduled", "sent"],
    to: "cancelled",
    event: CANCELLED,
    requeues: true,
    ticket: "#14",
  },
  "directory-missing": {
    from: ["scheduled"],
    to: "cancelled",
    event: CANCELLED,
    requeues: true,
    ticket: "#242",
  },
  "harness-failed": {
    from: ["scheduled", "sent"],
    to: "cancelled",
    event: CANCELLED,
    requeues: true,
    ticket: "#851",
  },
  settling: {
    from: ["scheduled"],
    to: "cancelled",
    event: CANCELLED,
    requeues: true,
    ticket: "#413",
  },
  recovery: {
    from: ["scheduled"],
    to: "cancelled",
    event: CANCELLED,
    requeues: true,
    ticket: "#409",
  },
  // The archive fails its Messages itself, so a requeue, or an event of `failed`, changes what
  // no socket query can tell apart (#692): this row pins it.
  archive: {
    from: ["scheduled", "sent"],
    to: "cancelled",
    event: CANCELLED,
    requeues: false,
    ticket: "#50",
  },
  "settled-read": { from: ["sent"], to: "done", event: DONE, requeues: false, ticket: "#414" },
  "settled-unread": {
    from: ["sent"],
    to: "cancelled",
    event: CANCELLED,
    requeues: true,
    ticket: "#413",
  },
  "settled-unknown": {
    from: ["sent"],
    to: "cancelled",
    event: CANCELLED,
    requeues: true,
    ticket: "ADR-0017",
  },
};

/** What each cause needs beyond the delivery, for the ones that need anything. */
const NEEDS: Partial<Record<DeliveryCause, object>> = {
  send: { text: "the prompt", generation: "g1" },
  "retries-exhausted": { error: "the driver failed" },
};

/** A delivery in `status`, carrying a Message whose steer was requested and one that woke. */
const carried = (status: DeliveryStatus, kind: "prompt" | "steer" = "prompt"): Carried => ({
  delivery: { delivery_id: "d1", status, kind },
  messages: [
    { message_id: "m1", outcome: "steer-requested", possible_repeat: 0 },
    { message_id: "m2", outcome: "woke", possible_repeat: 1 },
  ],
});

const planOf = (cause: DeliveryCause, from: Carried): ReadonlyArray<NewEvent> | undefined =>
  (plan as (cause: DeliveryCause, carried: Carried, needs?: object) => ReadonlyArray<NewEvent>)(
    cause,
    from,
    NEEDS[cause],
  );

const ofType = (events: ReadonlyArray<NewEvent>, name: string) =>
  events.filter((event) => event.type === name);

describe("the delivery transition table", () => {
  it("has a row per cause, with its move, event, requeue and ticket", () => {
    expect(Object.keys(ROWS).toSorted()).toEqual([...CAUSES].toSorted());
    for (const cause of CAUSES) {
      const transition = DELIVERY_TRANSITIONS[cause];
      const { from, to, requeues } = transition;
      const marksPossibleRepeat =
        "marksPossibleRepeat" in transition ? transition.marksPossibleRepeat : undefined;
      const row = ROWS[cause];
      expect({ from, to, requeues, marksPossibleRepeat }, cause).toEqual({
        from: row.from,
        to: row.to,
        requeues: row.requeues,
        marksPossibleRepeat: row.marksPossibleRepeat,
      });
      expect(EVENT_OF[to].name, cause).toBe(row.event);
      expect(row.ticket, cause).toMatch(/^(#\d+|ADR-\d{4})$/);
    }
  });

  it("names the tickets the moves came from", () => {
    const tickets = new Set(Object.values(ROWS).map((row) => row.ticket));
    for (const ticket of ["#50", "#242", "#409", "#412", "#413", "#414", "#417", "ADR-0017"]) {
      expect(tickets, ticket).toContain(ticket);
    }
  });

  it("has one event for every status a cause reaches, and no two statuses share one", () => {
    const reached = new Set(CAUSES.map((cause) => DELIVERY_TRANSITIONS[cause].to));
    expect([...reached].toSorted()).toEqual(Object.keys(EVENT_OF).toSorted());
    const names = Object.values(EVENT_OF).map((event) => event.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("never moves a final status", () => {
    for (const cause of CAUSES) {
      for (const status of FINAL)
        expect(allows(cause, status), `${cause} from ${status}`).toBe(false);
    }
  });

  it("moves a delivery only forward, to another status", () => {
    for (const cause of CAUSES) {
      const { from, to } = DELIVERY_TRANSITIONS[cause];
      expect(from, cause).not.toContain(to);
      expect(FINAL.includes(to) || to === "sent", cause).toBe(true);
    }
  });

  it("moves a delivery to sent only by its send, and only from scheduled (#412)", () => {
    expect(CAUSES.filter((cause) => DELIVERY_TRANSITIONS[cause].to === "sent")).toEqual(["send"]);
    expect(DELIVERY_TRANSITIONS.send.from).toEqual(["scheduled"]);
  });

  it("requeues a sent delivery only on evidence it was not read, or as a possible repeat", () => {
    const requeuesSent = CAUSES.filter((cause) => {
      const transition = DELIVERY_TRANSITIONS[cause];
      return transition.requeues && allows(cause, "sent");
    });
    expect(requeuesSent).toEqual([
      "input-dropped",
      "refused",
      "settle-cancelled",
      "session-lost",
      "harness-failed",
      "settled-unread",
      "settled-unknown",
    ]);
  });
});

describe("a delivery's move", () => {
  it("skips a delivery its cause may not move, and moves one it may", () => {
    for (const cause of CAUSES) {
      for (const status of STATUSES) {
        const events = planOf(cause, carried(status));
        expect(events !== undefined, `${cause} from ${status}`).toBe(
          ROWS[cause].from.includes(status),
        );
      }
    }
  });

  it("builds the one event of the status its cause reaches", () => {
    for (const cause of CAUSES) {
      const events = planOf(cause, carried(ROWS[cause].from[0]!)) ?? [];
      const moves = events.filter((event) =>
        Object.values(EVENT_OF).some((definition) => definition.name === event.type),
      );
      expect(
        moves.map((event) => event.type),
        cause,
      ).toEqual([ROWS[cause].event]);
      expect((moves[0]!.payload as { readonly deliveryId: string }).deliveryId, cause).toBe("d1");
    }
  });

  it("puts the Messages back only for a cause that requeues, and a steer's outcome to queued", () => {
    for (const cause of CAUSES) {
      if (ROWS[cause].to !== "cancelled") continue;
      const events = planOf(cause, carried(ROWS[cause].from[0]!)) ?? [];
      const [cancelled] = ofType(events, CANCELLED);
      const outcomes = ofType(events, MessageOutcomeChanged.name);
      if (ROWS[cause].requeues) {
        expect(cancelled?.payload, cause).toEqual({
          deliveryId: "d1",
          requeue: ["m1", "m2"],
          ...(ROWS[cause].marksPossibleRepeat === true ? { possibleRepeat: true } : {}),
        });
        expect(
          outcomes.map((event) => event.payload),
          cause,
        ).toEqual([{ messageIds: ["m1"], outcome: "queued" }]);
      } else {
        expect(cancelled?.payload, cause).toEqual({ deliveryId: "d1", requeue: [] });
        expect(outcomes, cause).toEqual([]);
      }
    }
  });

  it("keeps out of the inbox the Messages a stop fails", () => {
    const events = plan("stop", carried("scheduled"), { fails: new Set(["m2"]) }) ?? [];
    expect(ofType(events, CANCELLED).map((event) => event.payload)).toEqual([
      { deliveryId: "d1", requeue: ["m1"] },
    ]);
  });

  it("marks the cancellation unclaimed-only when the caller asks", () => {
    const events = plan("settling", carried("scheduled"), { unclaimedOnly: true }) ?? [];
    expect(ofType(events, CANCELLED).map((event) => event.payload)).toEqual([
      { deliveryId: "d1", requeue: ["m1", "m2"], unclaimedOnly: true },
    ]);
  });

  it("records the send's text and lease, and a possible repeat", () => {
    const events = plan("send", carried("scheduled"), { text: "the prompt", generation: "g1" });
    expect(events?.map((event) => event.payload)).toEqual([
      {
        deliveryId: "d1",
        messageIds: ["m1", "m2"],
        text: "the prompt",
        generation: "g1",
        possibleRepeat: true,
      },
    ]);
  });

  it("fails a delivery with its error", () => {
    const events = plan("retries-exhausted", carried("scheduled"), { error: "it broke" });
    expect(events?.map((event) => event.payload)).toEqual([
      { deliveryId: "d1", messageIds: ["m1", "m2"], error: "it broke" },
    ]);
  });

  it("counts a steer read into its turn as steered, before it is done", () => {
    const events = plan("read", carried("sent", "steer"), { steered: true }) ?? [];
    expect(events.map((event) => [event.type, event.payload])).toEqual([
      [MessageOutcomeChanged.name, { messageIds: ["m1", "m2"], outcome: "steered" }],
      [DONE, { deliveryId: "d1", messageIds: ["m1", "m2"], done: true }],
    ]);
    expect(
      ofType(plan("read", carried("sent", "steer")) ?? [], MessageOutcomeChanged.name),
    ).toEqual([]);
    expect(
      ofType(plan("read", carried("sent"), { steered: true }) ?? [], MessageOutcomeChanged.name),
    ).toEqual([]);
  });

  it("schedules a joined prompt and reads it in one move", () => {
    expect(joined("j1", carried("scheduled").messages).map((event) => event.type)).toEqual([
      DeliveryScheduled.name,
      DONE,
    ]);
  });
});

const withDatabase = <A, E>(use: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const dir = yield* Effect.acquireRelease(
      Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rg-transitions-"))),
      (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
    );
    const context = yield* Layer.build(
      NodeSqliteClient.layer({ filename: NodePath.join(dir, "test.sqlite") }),
    );
    const sql = Context.get(context, SqlClient.SqlClient);
    yield* Migrator.make({})({ loader: Migrator.fromRecord(migrations) }).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
    );
    return yield* use(sql);
  }).pipe(Effect.scoped);

/** Each event that moves a delivery, for delivery `d`, carrying Message `m`. */
const MOVES: Record<ReachedStatus, (deliveryId: string, messageId: string) => NewEvent> = {
  sent: (deliveryId, messageId) =>
    newEvent(EVENT_OF.sent, { deliveryId, messageIds: [messageId], text: "t", generation: "g" }),
  done: (deliveryId, messageId) =>
    newEvent(EVENT_OF.done, { deliveryId, messageIds: [messageId], done: true }),
  failed: (deliveryId, messageId) =>
    newEvent(EVENT_OF.failed, { deliveryId, messageIds: [messageId], error: "e" }),
  cancelled: (deliveryId, messageId) =>
    newEvent(EVENT_OF.cancelled, { deliveryId, requeue: [messageId] }),
};

/** The `from` of every cause that reaches `status`, read from the rows. */
const fromOfRows = (status: ReachedStatus) =>
  new Set(CAUSES.filter((cause) => ROWS[cause].to === status).flatMap((cause) => ROWS[cause].from));

describe("the projectors that move a delivery", () => {
  it.live("move it only from a status the table allows, and its Messages only if it moved", () =>
    withDatabase((sql) =>
      Effect.gen(function* () {
        const byEvent = new Map(projectors(sql).map((defined) => [defined.event.name, defined]));
        const seed = (id: string, status: DeliveryStatus) =>
          Effect.gen(function* () {
            yield* sql`
              INSERT INTO deliveries (delivery_id, thread_id, status, kind, created_at, updated_at)
              VALUES (${id}, 't', ${status}, 'prompt', 0, 0)
            `;
            yield* sql`
              INSERT INTO messages (
                message_id, thread_id, sender, body, requested_mode, outcome, status,
                delivery_id, created_at
              ) VALUES (${`m:${id}`}, 't', 'human', 'b', 'queue', 'woke', 'delivering', ${id}, 0)
            `;
          });
        const read = (id: string) =>
          Effect.gen(function* () {
            const delivery = (yield* sql<{ readonly status: DeliveryStatus }>`
              SELECT status FROM deliveries WHERE delivery_id = ${id}
            `)[0]!.status;
            const message = (yield* sql<{ readonly status: string }>`
              SELECT status FROM messages WHERE message_id = ${`m:${id}`}
            `)[0]!.status;
            return { delivery, message };
          });
        let sequence = 0;
        const project = (event: NewEvent) =>
          byEvent.get(event.type)!.handle({
            ...event,
            sequence: ++sequence,
            commandId: "c",
            threadId: "t",
            occurredAt: 1,
          } satisfies StoredEvent);
        for (const to of Object.keys(MOVES) as ReadonlyArray<ReachedStatus>) {
          const allowed = fromOfRows(to);
          expect(new Set(guard(to)), to).toEqual(allowed);
          for (const status of STATUSES) {
            const id = `${to}:${status}`;
            yield* seed(id, status);
            yield* project(MOVES[to](id, `m:${id}`));
            const after = yield* read(id);
            const moves = allowed.has(status);
            expect(after.delivery, `${to} from ${status}`).toBe(moves ? to : status);
            // The send moves no Message.
            if (to !== "sent") {
              expect(after.message === "delivering", `${to}'s Messages from ${status}`).toBe(
                !moves,
              );
            }
          }
        }
        // A cancel that marks a possible repeat marks the Messages it put back, and only if it moved.
        for (const status of STATUSES) {
          const id = `repeat:${status}`;
          yield* seed(id, status);
          yield* project(
            newEvent(EVENT_OF.cancelled, {
              deliveryId: id,
              requeue: [`m:${id}`],
              possibleRepeat: true,
            }),
          );
          const repeat = (yield* sql<{ readonly possible_repeat: number }>`
            SELECT possible_repeat FROM messages WHERE message_id = ${`m:${id}`}
          `)[0]!.possible_repeat;
          expect(repeat, `a possible repeat from ${status}`).toBe(
            guard("cancelled").includes(status) ? 1 : 0,
          );
        }
        // The turn's start moves its delivery to done by the `read` cause's guard.
        for (const status of STATUSES) {
          const id = `turn-start:${status}`;
          yield* seed(id, status);
          yield* readAtTurnStart(sql, id, 1);
          const after = yield* read(id);
          const moves = allows("read", status);
          expect(after.delivery, `the turn's start from ${status}`).toBe(moves ? "done" : status);
          expect(after.message, `the turn's start's Messages from ${status}`).toBe(
            moves ? "delivered" : "delivering",
          );
        }
      }),
    ),
  );
});
