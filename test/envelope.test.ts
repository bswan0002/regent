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
      '[regent: Thread "a" in Project "alpha" (Delivery mode steer) sent this Message, not Ben. Answer it with regent_send to "a".]\n\nStop that.',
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
