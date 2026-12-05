/**
 * What the transition table's module (`src/headless/deliveryTransitions.ts`, #691, #696) builds
 * beside the table's causes: a sent delivery's accept, which moves no status, and a stop's
 * requeue, which queues every Message it puts back. The table's own rows are
 * `test/deliveryTransitions.test.ts`'s.
 */
import { describe, expect, it } from "@effect/vitest";
import {
  DeliveryCancelled,
  DeliverySent,
  MessageOutcomeChanged,
} from "../src/headless/decisions.ts";
import {
  accepted,
  type Carried,
  type DeliveryStatus,
  plan,
} from "../src/headless/deliveryTransitions.ts";

const carried = (status: DeliveryStatus): Carried => ({
  delivery: { delivery_id: "d1", status, kind: "prompt" },
  messages: [
    { message_id: "m1", outcome: "queued", possible_repeat: 0 },
    { message_id: "m2", outcome: "interrupt-requested", possible_repeat: 0 },
  ],
});

describe("a sent delivery's accept", () => {
  it("records the accept, with no Messages and not done, only while the delivery is sent", () => {
    expect(accepted(carried("sent"))?.map((event) => [event.type, event.payload])).toEqual([
      [DeliverySent.name, { deliveryId: "d1", messageIds: [], done: false }],
    ]);
    for (const status of ["scheduled", "done", "failed", "cancelled"] as const) {
      expect(accepted(carried(status)), status).toBeUndefined();
    }
  });
});

describe("a stop's requeue", () => {
  it("queues every Message it puts back, whatever its outcome, when the stop asks", () => {
    const events =
      plan("stop", carried("scheduled"), { fails: new Set(["m1"]), queuesAll: true }) ?? [];
    expect(events.map((event) => [event.type, event.payload])).toEqual([
      [DeliveryCancelled.name, { deliveryId: "d1", requeue: ["m2"] }],
      [MessageOutcomeChanged.name, { messageIds: ["m2"], outcome: "queued" }],
    ]);
  });

  it("queues nothing when it puts nothing back", () => {
    const events =
      plan("stop", carried("scheduled"), { fails: new Set(["m1", "m2"]), queuesAll: true }) ?? [];
    expect(events.map((event) => event.type)).toEqual([DeliveryCancelled.name]);
  });
});

describe("a call that names one of several causes", () => {
  it("needs what each of them needs", () => {
    const cause = "send" as "send" | "read";
    // @ts-expect-error -- the send needs its text and lease generation, even beside `read`.
    expect(plan(cause, carried("scheduled"))).toBeDefined();
    expect(
      plan(cause, carried("scheduled"), { text: "t", generation: "g", steered: false }),
    ).toBeDefined();
  });
});
