/**
 * The sender envelope (`src/headless/envelope.ts`), a pure function with cases worth tabulating
 * (#1, "Testing Decisions"). The socket-seam tests in `messaging.test.ts` cover it end to end.
 */
import { describe, expect, it } from "@effect/vitest";
import { formatPrompt } from "../src/headless/envelope.ts";

const senders = new Map([["t-a", { project: "alpha", name: "a" }]]);

describe("the sender envelope", () => {
  it("leaves one Message from Ben as he wrote it", () => {
    expect(formatPrompt([{ sender: "ben", body: "Go." }], senders, "alpha")).toBe("Go.");
  });

  it("names an agent sender, and the Delivery mode when it is not queue", () => {
    expect(
      formatPrompt(
        [{ sender: "t-a", body: "Stop that.", requested_mode: "steer" }],
        senders,
        "alpha",
      ),
    ).toBe(
      '[regent: Thread "a" in Project "alpha" (Delivery mode steer) sent this Message, not the human. Answer it with regent_send to "a".]\n\nStop that.',
    );
  });

  it("leaves an agent's slash command as sent, so the Harness parses it", () => {
    expect(formatPrompt([{ sender: "t-a", body: "/compact" }], senders, "alpha")).toBe("/compact");
  });

  it("addresses a sender in another Project as project/name", () => {
    expect(formatPrompt([{ sender: "t-a", body: "hi" }], senders, "beta")).toContain(
      'regent_send to "alpha/a"',
    );
  });
});

describe("the inline cap on Replies (#49, #145)", () => {
  const ending = (requestId: string, body: string) => ({
    sender: "t-a",
    body,
    request_id: requestId,
    request_part: "ending" as const,
  });
  const requests = new Map(
    ["r-1", "r-2", "r-3"].map((id) => [
      id,
      { request_id: id, task: `Task ${id}.`, state: "replied" as const },
    ]),
  );

  // Each ending is one character repeated; `kept` is how many of them the prompt inlines, or
  // "whole" when it is not cut.
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly endings: ReadonlyArray<{ readonly char: string; readonly count: number }>;
    readonly kept: ReadonlyArray<number | "whole">;
  }> = [
    { name: "one short ending", endings: [{ char: "a", count: 5 }], kept: ["whole"] },
    { name: "one long ending", endings: [{ char: "a", count: 20_000 }], kept: [16_000] },
    {
      name: "several short endings",
      endings: [
        { char: "a", count: 1_000 },
        { char: "b", count: 2_000 },
        { char: "c", count: 3_000 },
      ],
      kept: ["whole", "whole", "whole"],
    },
    {
      name: "several endings that fill the budget exactly",
      endings: [
        { char: "a", count: 10_000 },
        { char: "b", count: 6_000 },
      ],
      kept: ["whole", "whole"],
    },
    {
      name: "one long ending first, among short ones",
      endings: [
        { char: "a", count: 20_000 },
        { char: "b", count: 1_000 },
        { char: "c", count: 1_000 },
      ],
      kept: [14_000, "whole", "whole"],
    },
    {
      name: "all long endings",
      endings: [
        { char: "a", count: 10_000 },
        { char: "b", count: 10_000 },
      ],
      kept: [8_000, 8_000],
    },
    {
      name: "a shorter ending's unused share going to the longer ones",
      endings: [
        { char: "a", count: 9_000 },
        { char: "b", count: 3_000 },
        { char: "c", count: 9_000 },
      ],
      kept: [6_500, "whole", 6_500],
    },
    {
      name: "a multi-byte ending alone",
      endings: [{ char: "é", count: 10_000 }],
      kept: [8_000],
    },
    {
      // 7,999 bytes leave 8,001 for the 2-byte characters: the cut falls inside one.
      name: "multi-byte text at the cut",
      endings: [
        { char: "é", count: 5_000 },
        { char: "b", count: 7_999 },
      ],
      kept: [4_000, "whole"],
    },
  ];

  it.each(cases)("inlines $name fairly", ({ endings, kept }) => {
    const prompt = formatPrompt(
      endings.map(({ char, count }, index) => ending(`r-${index + 1}`, char.repeat(count))),
      senders,
      "alpha",
      requests,
    );
    expect(prompt).not.toContain("\uFFFD");
    endings.forEach(({ char, count }, index) => {
      const expected = kept[index]!;
      const pointer = `regent_request with request_id r-${index + 1}.`;
      if (expected === "whole") {
        expect(prompt).toContain(char.repeat(count));
        expect(prompt).not.toContain(pointer);
      } else {
        expect(prompt).toContain(`${char.repeat(expected)}\n\n[regent: Truncated`);
        expect(prompt).not.toContain(char.repeat(expected + 1));
        expect(prompt).toContain(pointer);
      }
    });
  });

  it("tells a lone cut ending the budget, as before", () => {
    expect(formatPrompt([ending("r-1", "x".repeat(20_000))], senders, "alpha", requests)).toMatch(
      /\n\n\[regent: Truncated: this is 20000 bytes, and one delivery inlines at most 16000 bytes of Request outcomes\. Read the rest with regent_request with request_id r-1\.\]$/,
    );
  });

  it("tells a cut ending that the budget is shared", () => {
    expect(
      formatPrompt(
        [ending("r-1", "x".repeat(20_000)), ending("r-2", "Done.")],
        senders,
        "alpha",
        requests,
      ),
    ).toContain(
      "[regent: Truncated: this is 20000 bytes, and one delivery inlines at most 16000 bytes of Request outcomes, shared by its 2 outcomes. Read the rest with regent_request with request_id r-1.]",
    );
  });

  it("leaves a short Reply whole", () => {
    expect(formatPrompt([ending("r-1", "Done.")], senders, "alpha", requests)).toMatch(
      /Its Reply follows\.\]\n\nDone\.$/,
    );
  });
});
