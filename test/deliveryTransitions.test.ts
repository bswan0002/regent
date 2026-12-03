/**
 * The delivery transition table (`src/headless/deliveryTransitions.ts`, #409), a pure table. The
 * socket-seam tests cover the commands that consult it.
 */
import { describe, expect, it } from "@effect/vitest";
import {
  allows,
  causeFor,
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

  it("requeues a sent delivery only on evidence it was not read, or on a temporary row", () => {
    const requeuesSent = CAUSES.filter((cause) => {
      const transition = DELIVERY_TRANSITIONS[cause];
      return transition.requeues && allows(cause, "sent");
    });
    expect(
      requeuesSent.filter(
        (cause) => cause !== "input-dropped" && !("temporaryUntil" in DELIVERY_TRANSITIONS[cause]),
      ),
    ).toEqual([]);
  });

  it("names the temporary blind requeues and the tickets that remove them", () => {
    const temporary = Object.fromEntries(
      CAUSES.flatMap((cause) => {
        const transition = DELIVERY_TRANSITIONS[cause];
        return "temporaryUntil" in transition ? [[cause, transition.temporaryUntil]] : [];
      }),
    );
    expect(temporary).toEqual({
      "blind-requeue-on-exit": "#413",
      "blind-requeue-on-recovery": "#413",
      "blind-requeue-on-detach": "#414",
    });
  });

  it("picks the first cause that allows the status", () => {
    expect(causeFor(["recovery", "blind-requeue-on-recovery"], "scheduled")).toBe("recovery");
    expect(causeFor(["recovery", "blind-requeue-on-recovery"], "sent")).toBe(
      "blind-requeue-on-recovery",
    );
    expect(causeFor(["attach"], "sent")).toBeUndefined();
  });
});
