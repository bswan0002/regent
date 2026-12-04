/**
 * The Permission mode partial order and cap resolution (#44, "Permission modes").
 */
import { describe, expect, it } from "@effect/vitest";
import { capPermissionMode, isNoBroaderThan } from "../src/threads/vocabulary.ts";

describe("isNoBroaderThan", () => {
  // [child, creator, expected], from #44 story 18:
  // plan, dontAsk ≤ manual < acceptEdits < auto < bypassPermissions; plan and dontAsk incomparable.
  const table = [
    ["manual", "manual", true],
    ["plan", "plan", true],
    ["dontAsk", "dontAsk", true],
    ["plan", "manual", true],
    ["dontAsk", "manual", true],
    ["plan", "bypassPermissions", true],
    ["dontAsk", "auto", true],
    ["manual", "acceptEdits", true],
    ["acceptEdits", "auto", true],
    ["auto", "bypassPermissions", true],
    ["manual", "bypassPermissions", true],
    ["plan", "dontAsk", false],
    ["dontAsk", "plan", false],
    ["manual", "plan", false],
    ["manual", "dontAsk", false],
    ["acceptEdits", "manual", false],
    ["auto", "acceptEdits", false],
    ["bypassPermissions", "auto", false],
    ["bypassPermissions", "plan", false],
    ["auto", "dontAsk", false],
  ] as const;

  it.each(table)("%s is no broader than %s: %s", (child, creator, expected) => {
    expect(isNoBroaderThan(child, creator)).toBe(expected);
  });
});

describe("capPermissionMode", () => {
  it("leaves the user uncapped", () => {
    expect(
      capPermissionMode({ creator: "human", inherited: "auto", explicit: "bypassPermissions" }),
    ).toEqual({ mode: "bypassPermissions" });
    expect(capPermissionMode({ creator: "human", inherited: "bypassPermissions" })).toEqual({
      mode: "bypassPermissions",
    });
  });

  it("refuses an explicit mode broader than the Creator's", () => {
    const capped = capPermissionMode({
      creator: "acceptEdits",
      inherited: "manual",
      explicit: "auto",
    });
    expect(capped).toMatchObject({ refused: expect.stringContaining("auto") });
    expect((capped as { refused: string }).refused).toContain("acceptEdits");
  });

  it("refuses an explicit mode incomparable with the Creator's", () => {
    expect(
      capPermissionMode({ creator: "dontAsk", inherited: "dontAsk", explicit: "plan" }),
    ).toHaveProperty("refused");
  });

  it("takes an explicit mode no broader than the Creator's", () => {
    expect(
      capPermissionMode({ creator: "auto", inherited: "bypassPermissions", explicit: "plan" }),
    ).toEqual({ mode: "plan" });
  });

  it("steps an inherited broader mode down to the Creator's", () => {
    expect(capPermissionMode({ creator: "acceptEdits", inherited: "auto" })).toEqual({
      mode: "acceptEdits",
      steppedDownFrom: "auto",
    });
    expect(capPermissionMode({ creator: "plan", inherited: "dontAsk" })).toEqual({
      mode: "plan",
      steppedDownFrom: "dontAsk",
    });
  });

  it("keeps an inherited mode no broader than the Creator's", () => {
    expect(capPermissionMode({ creator: "auto", inherited: "manual" })).toEqual({
      mode: "manual",
    });
  });
});
