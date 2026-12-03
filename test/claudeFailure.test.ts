/**
 * Claude's error types, classed as #418's table maps them (#420). The hooks' `StopFailure.error`
 * and the Agent SDK's assistant `error` share the type.
 */
import { describe, expect, it } from "vite-plus/test";
import { claudeFailure } from "../src/claude/failure.ts";

describe("claudeFailure", () => {
  it.each([
    ["rate_limit", "usage-limit"],
    ["authentication_failed", "credentials"],
    ["oauth_org_not_allowed", "credentials"],
    ["account_on_hold", "credentials"],
    ["verification_required", "credentials"],
    ["cloud_credential_error", "credentials"],
    ["billing_error", "billing"],
    ["model_not_found", "thread"],
    ["invalid_request", "thread"],
    ["max_output_tokens", "thread"],
    ["server_error", "transient"],
    ["overloaded", "transient"],
    ["unknown", "unknown"],
    ["some_future_error", "unknown"],
  ])("classes %s as %s, labelled with Claude's own name", (error, failureClass) => {
    expect(claudeFailure(error)).toEqual({ class: failureClass, label: error });
  });

  it("is unknown, with no label, when Claude named no error", () => {
    expect(claudeFailure(undefined)).toEqual({ class: "unknown" });
  });
});
