/**
 * The delivery transition table (`src/headless/deliveryTransitions.ts`, #409), a pure table. The
 * socket-seam tests cover the commands that consult it.
 */
import { describe, expect, it } from "@effect/vitest";
import {
  allows,
  DELIVERY_TRANSITIONS,
  type DeliveryCause,
  type DeliveryStatus,
} from "../src/headless/deliveryTransitions.ts";

const CAUSES = Object.keys(DELIVERY_TRANSITIONS) as ReadonlyArray<DeliveryCause>;
const FINAL: ReadonlyArray<DeliveryStatus> = ["done", "failed", "cancelled"];

describe("the delivery transition table", () => {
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
      "session-lost",
      "settled-unread",
      "settled-unknown",
    ]);
  });
});
