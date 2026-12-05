/** Who started a Claude turn, as its hooks report it (`src/claude/turnOrigin.ts`). */
import { describe, expect, it } from "@effect/vitest";
import {
  CONTINUATION_TEXT,
  claudeTurnOrigin,
  unstartedTurnOrigin,
} from "../src/claude/turnOrigin.ts";

describe("a Claude turn's origin", () => {
  it("is the user only for an unmarked prompt in an attached TUI", () => {
    const origin = (prompt: string, delivered: boolean, attached: boolean) =>
      claudeTurnOrigin({ prompt, delivered, attached });
    expect(origin("Fix the bug.", false, true)).toBe("human");
    expect(origin("Fix the bug.", false, false)).toBe("harness");
    expect(origin("<task-notification>build done</task-notification>", false, true)).toBe(
      "harness",
    );
    // A Monitor event, mid-stream, as an attached TUI on Claude Code 2.1.337 sends it (#739).
    expect(
      origin(
        '<task-notification>\n<task-id>bse77f5to</task-id>\n<summary>Monitor event: "tick events"</summary>\n<event>tick-1</event>\n</task-notification>',
        false,
        true,
      ),
    ).toBe("harness");
    // A `/loop` wakeup fires with the typed text: only its transcript row, at the turn's end, says
    // `scheduled` (#739).
    expect(origin("/loop check the build", false, true)).toBe("human");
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
