/**
 * Codex's `codexErrorInfo` variants, classed as #418's table maps them, and the reset a
 * rate-limit snapshot gives (#422). The Driver's use of both is in `codexDriver.test.ts`.
 */
import { describe, expect, it } from "vite-plus/test";
import { codexFailure, mergeRateLimits, usageLimitResetAt } from "../src/codex/failure.ts";

describe("codexFailure", () => {
  it.each([
    ["usageLimitExceeded", "usage-limit"],
    ["rateLimitExceeded", "usage-limit"],
    ["apiKeySpendLimitExceeded", "billing"],
    ["projectSpendLimitExceeded", "billing"],
    ["organizationSpendLimitExceeded", "billing"],
    ["unauthorized", "credentials"],
    ["contextWindowExceeded", "thread"],
    ["modelNotFound", "thread"],
    ["badRequest", "thread"],
    ["serverOverloaded", "transient"],
    ["internalServerError", "transient"],
    ["other", "unknown"],
    ["someFutureError", "unknown"],
  ])("classes %s as %s, labelled with Codex's own name", (info, failureClass) => {
    expect(codexFailure(info, undefined)).toEqual({ class: failureClass, label: info });
  });

  it.each([
    [{ responseTooManyFailedAttempts: { httpStatusCode: 429 } }, "usage-limit"],
    [{ responseTooManyFailedAttempts: { httpStatusCode: 500 } }, "transient"],
    [{ responseTooManyFailedAttempts: { httpStatusCode: null } }, "transient"],
    [{ httpConnectionFailed: { httpStatusCode: 429 } }, "transient"],
    [{ responseStreamConnectionFailed: { httpStatusCode: null } }, "transient"],
    [{ responseStreamDisconnected: { httpStatusCode: 502 } }, "transient"],
    [{ activeTurnNotSteerable: { turnKind: "review" } }, "unknown"],
  ])("classes %j as %s, labelled with its variant", (info, failureClass) => {
    expect(codexFailure(info, undefined)).toEqual({
      class: failureClass,
      label: Object.keys(info)[0],
    });
  });

  it("is unknown, with no label, when Codex named no error info", () => {
    expect(codexFailure(null, undefined)).toEqual({ class: "unknown" });
  });

  it("classes a limit reached by depleted credits as billing, and a usage cap as a limit", () => {
    const depleted = mergeRateLimits(undefined, {
      rateLimitReachedType: "workspace_owner_credits_depleted",
    });
    expect(codexFailure("usageLimitExceeded", depleted)).toEqual({
      class: "billing",
      label: "workspace_owner_credits_depleted",
    });
    const capped = mergeRateLimits(depleted, {
      rateLimitReachedType: "workspace_owner_usage_limit_reached",
    });
    expect(codexFailure("usageLimitExceeded", capped).class).toBe("usage-limit");
    // A null clears what an earlier update said.
    const cleared = mergeRateLimits(depleted, { rateLimitReachedType: null });
    expect(codexFailure("usageLimitExceeded", cleared).class).toBe("usage-limit");
  });
});

describe("usageLimitResetAt", () => {
  const now = 1_000_000_000_000;

  it("gives none when no window is exhausted", () => {
    const snapshot = mergeRateLimits(undefined, {
      primary: { usedPercent: 99, resetsAt: 1_100_000_000 },
    });
    expect(usageLimitResetAt(snapshot, now)).toBeUndefined();
  });

  it("gives none when an exhausted window has no reset, or its reset has passed", () => {
    expect(
      usageLimitResetAt(
        mergeRateLimits(undefined, {
          primary: { usedPercent: 100, resetsAt: 1_100_000_000 },
          secondary: { usedPercent: 100, resetsAt: null },
        }),
        now,
      ),
    ).toBeUndefined();
    expect(
      usageLimitResetAt(
        mergeRateLimits(undefined, { primary: { usedPercent: 100, resetsAt: 900_000_000 } }),
        now,
      ),
    ).toBeUndefined();
  });

  it("forgets a window an update clears", () => {
    const exhausted = mergeRateLimits(undefined, {
      primary: { usedPercent: 100, resetsAt: 1_100_000_000 },
    });
    expect(usageLimitResetAt(exhausted, now)).toBe(1_100_000_000_000);
    expect(usageLimitResetAt(mergeRateLimits(exhausted, { primary: null }), now)).toBeUndefined();
  });
});
