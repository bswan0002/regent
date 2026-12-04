/**
 * The mode `regent list` and `regent tui` show for a Thread (#512): an archived Thread the fleet
 * keeps says what waits on the user.
 */
import { describe, expect, it } from "@effect/vitest";
import { modeLabel } from "../src/threads/vocabulary.ts";

const archivedAt = "2026-12-04T12:00:00Z";

describe("modeLabel", () => {
  it("shows a live Thread's mode", () => {
    expect(
      modeLabel({ mode: "attached", archivedAt: null, attentionCount: 1, attentionKinds: [] }),
    ).toBe("attached");
  });

  it("shows a settled Thread as settled, and an archived one as archived (#511)", () => {
    const settledAt = "2026-12-04T11:00:00Z";
    expect(modeLabel({ mode: "attached", archivedAt: null, settledAt, attentionCount: 0 })).toBe(
      "settled",
    );
    expect(
      modeLabel({ mode: "headless", archivedAt, settledAt, attentionCount: 0, attentionKinds: [] }),
    ).toBe("archived");
  });

  it("names a kept workspace while its item is open, whatever else is open", () => {
    expect(
      modeLabel({
        mode: "headless",
        archivedAt,
        attentionCount: 2,
        attentionKinds: ["message-to-human", "workspace-kept"],
      }),
    ).toBe("archived · workspace kept");
  });

  it("says the Thread needs you for any other open item, or a Daemon that names no kinds", () => {
    const needsYou = { mode: "headless", archivedAt, attentionCount: 1 } as const;
    expect(modeLabel({ ...needsYou, attentionKinds: ["message-to-human"] })).toBe(
      "archived · needs you",
    );
    expect(modeLabel(needsYou)).toBe("archived · needs you");
  });

  it("shows a bare archived for an archived Thread with nothing open", () => {
    expect(modeLabel({ mode: "headless", archivedAt, attentionCount: 0, attentionKinds: [] })).toBe(
      "archived",
    );
  });
});
