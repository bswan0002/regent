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

describe("the inline cap on Replies (#49)", () => {
  const requests = new Map([
    ["r-1", { request_id: "r-1", task: "First task.", state: "replied" as const }],
    ["r-2", { request_id: "r-2", task: "Second task.", state: "replied" as const }],
  ]);
  const ending = (requestId: string, body: string) => ({
    sender: "t-a",
    body,
    request_id: requestId,
    request_part: "ending" as const,
  });

  it("inlines a Reply up to 16 KB, then truncates it with a pointer to regent_request", () => {
    const prompt = formatPrompt([ending("r-1", "x".repeat(20_000))], senders, "alpha", requests);
    expect(prompt).toContain(`${"x".repeat(16_000)}\n\n[regent: Reply truncated`);
    expect(prompt).not.toContain("x".repeat(16_001));
    expect(prompt).toContain("20000 bytes");
    expect(prompt).toContain("regent_request with request_id r-1");
  });

  it("caps the Replies of one prompt at 16 KB in total", () => {
    const prompt = formatPrompt(
      [ending("r-1", "a".repeat(10_000)), ending("r-2", "b".repeat(10_000))],
      senders,
      "alpha",
      requests,
    );
    expect(prompt).toContain(`${"a".repeat(10_000)}\n`);
    expect(prompt).toContain(`${"b".repeat(6_000)}\n\n[regent: Reply truncated`);
    expect(prompt).not.toContain("b".repeat(6_001));
    expect(prompt).toContain("regent_request with request_id r-2");
  });

  it("never splits a character when it truncates", () => {
    const prompt = formatPrompt([ending("r-1", "é".repeat(10_000))], senders, "alpha", requests);
    expect(prompt).toContain(`${"é".repeat(8_000)}\n\n[regent: Reply truncated`);
    expect(prompt).not.toContain("�");
  });

  it("leaves a short Reply whole", () => {
    expect(formatPrompt([ending("r-1", "Done.")], senders, "alpha", requests)).toMatch(
      /Its Reply follows\.\]\n\nDone\.$/,
    );
  });
});
