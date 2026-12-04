import { describe, expect, it } from "@effect/vitest";
import type { TurnView } from "../src/threads/operations.ts";
import { turnAfter } from "./liveTurns.ts";

const turn = (
  id: string,
  origin: TurnView["origin"],
  status: TurnView["status"] = "completed",
) => ({ id, origin, status });

describe("turnAfter", () => {
  it("finds the interrupted turn and the one after it by id, though a harness turn landed between (#585)", () => {
    // Newest first, as `show` lists them: a harness turn (pi's background shell completion)
    // started after the interrupt, before the Message that interrupted ran.
    const turns = [
      turn("after", "regent"),
      turn("woke", "harness"),
      turn("interrupted", "regent", "interrupted"),
      turn("steered", "regent"),
    ];
    expect(turnAfter(turns, "steered")).toMatchObject({ id: "interrupted" });
    expect(turnAfter(turns, "interrupted")).toMatchObject({ id: "after" });
  });

  it("skips a harness turn that ran last, after the Message's turn", () => {
    const turns = [
      turn("woke", "harness", "open"),
      turn("after", "regent"),
      turn("interrupted", "regent", "interrupted"),
    ];
    expect(turnAfter(turns, "interrupted")).toMatchObject({ id: "after" });
  });

  it("finds the Thread's first turn when there is no mark", () => {
    expect(turnAfter([turn("second", "regent"), turn("first", "regent")], undefined)).toMatchObject(
      { id: "first" },
    );
  });

  it("finds nothing before a delivered turn starts", () => {
    expect(turnAfter([turn("woke", "harness"), turn("mark", "regent")], "mark")).toBeUndefined();
    expect(turnAfter([], undefined)).toBeUndefined();
  });
});
