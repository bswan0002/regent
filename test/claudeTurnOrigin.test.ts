/** Who started a Claude turn, as its hooks report it (`src/claude/turnOrigin.ts`). */
import { describe, expect, it } from "@effect/vitest";
import {
  CONTINUATION_TEXT,
  claudeTurnOrigin,
  unstartedTurnOrigin,
} from "../src/claude/turnOrigin.ts";

describe("a Claude turn's origin", () => {
  it("is the user only for an unmarked prompt in an Attached TUI", () => {
    const origin = (prompt: string, delivered: boolean, attached: boolean) =>
      claudeTurnOrigin({ prompt, delivered, attached });
    expect(origin("Fix the bug.", false, true)).toBe("human");
    expect(origin("Fix the bug.", false, false)).toBe("harness");
    expect(origin("<task-notification>build done</task-notification>", false, true)).toBe(
      "harness",
    );
    expect(origin("Fix the bug.", true, true)).toBe("regent");
    expect(origin(`${CONTINUATION_TEXT} …`, true, false)).toBe("continuation");
    expect(origin('  <agent-message from="a1">done</agent-message>', false, true)).toBe("subagent");
  });

  it("is the user for a turn with no UserPromptSubmit only when its transcript row says human (#58)", () => {
    const origin = (transcriptOrigin: string | undefined, delivered: boolean, attached: boolean) =>
      unstartedTurnOrigin({ transcriptOrigin, delivered, attached });
    expect(origin("human", false, true)).toBe("human");
    expect(origin("scheduled", false, true)).toBe("harness");
    expect(origin(undefined, false, true)).toBe("harness");
    expect(origin("human", false, false)).toBe("harness");
    expect(origin("human", true, true)).toBe("regent");
    expect(origin(undefined, true, false)).toBe("regent");
  });
});
