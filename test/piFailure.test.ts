/** pi's error messages, classed by the provider limits pi will not retry (#423). */
import { describe, expect, it } from "vite-plus/test";
import { piFailure } from "../src/pi/failure.ts";

describe("piFailure", () => {
  it.each([
    // pi-ai's openai-codex transport, on a ChatGPT subscription's usage limit.
    "You have hit your ChatGPT usage limit (plus plan). Try again in ~118 min.",
    '429 {"error":{"type":"GoUsageLimitError","message":"Go plan limit"}}',
    '429 {"error":{"type":"FreeUsageLimitError"}}',
    "Monthly usage limit reached. Enable usage of your available balance to continue.",
    "Enable available balance to keep going",
    "OpenAI API error: subscription_sharing_usage_limit_exceeded\nCheck your ChatGPT usage: https://chatgpt.com/codex/settings/usage",
    "OpenAI API error: subscription_sharing_workplace_individual_usage_limit_exceeded",
    '429 {"error":{"code":"1308","message":"Usage limit reached for 5 hour."}}',
    '429 {"error":{"code": 1308}}',
  ])("classes a usage limit as usage-limit, with no reset: %s", (message) => {
    const failure = piFailure(message);
    expect(failure.class).toBe("usage-limit");
    expect(failure).not.toHaveProperty("resetsAt");
  });

  it.each([
    "429 You exceeded your current quota, please check your plan and billing details. (insufficient_quota)",
    "Insufficient_Quota",
    "Key is out of budget",
    "Quota exceeded for this project",
    "Your billing account is suspended",
  ])("classes quota or billing as billing: %s", (message) => {
    expect(piFailure(message).class).toBe("billing");
  });

  it.each([
    // Retryable by pi, so a final one means pi ran out of retries.
    '429 {"type":"error","error":{"type":"rate_limit_error","message":"Rate limited"}}',
    "503 overloaded",
    "prompt is too long: 213000 tokens > 200000 maximum",
    // A code that only contains 1308 is not Zhipu's limit.
    '400 {"error":{"code":"13080"}}',
    "",
  ])("classes anything else as unknown: %j", (message) => {
    expect(piFailure(message).class).toBe("unknown");
  });

  it("labels the failure with the first line of pi's message, cut short", () => {
    expect(
      piFailure(
        "OpenAI API error: subscription_sharing_usage_limit_exceeded\nCheck your ChatGPT usage",
      ),
    ).toEqual({
      class: "usage-limit",
      label: "OpenAI API error: subscription_sharing_usage_limit_exceeded",
    });
    const label = piFailure(`Unexpected ${"x".repeat(300)}`).label!;
    expect(label).toHaveLength(120);
    expect(label.endsWith("…")).toBe(true);
  });

  it("is unknown, with no label, when pi gave no message", () => {
    expect(piFailure(undefined)).toEqual({ class: "unknown" });
    expect(piFailure("  \n")).toEqual({ class: "unknown" });
  });
});
