/**
 * Codex's `codexErrorInfo` variants, classed as #418's table maps them, and the reset a
 * rate-limit snapshot gives (#422). The driver's use of both is in `codexDriver.test.ts`.
 */
import { describe, expect, it } from "vite-plus/test";
import { codexFailure, mergeRateLimits } from "../src/codex/failure.ts";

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
    expect(codexFailure(info, undefined, 0)).toEqual({ class: failureClass, label: info });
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
    expect(codexFailure(info, undefined, 0)).toEqual({
      class: failureClass,
      label: Object.keys(info)[0],
    });
  });

  it("is unknown, with no label, when Codex named no error info", () => {
    expect(codexFailure(null, undefined, 0)).toEqual({ class: "unknown" });
  });

  it("classes a limit reached by depleted credits as billing, and a usage cap as a limit", () => {
    const depleted = mergeRateLimits(undefined, {
      rateLimitReachedType: "workspace_owner_credits_depleted",
    });
    expect(codexFailure("usageLimitExceeded", depleted, 0)).toEqual({
      class: "billing",
      label: "workspace_owner_credits_depleted",
    });
    const capped = mergeRateLimits(depleted, {
      rateLimitReachedType: "workspace_owner_usage_limit_reached",
    });
    expect(codexFailure("usageLimitExceeded", capped, 0).class).toBe("usage-limit");
    // A null in a rolling update means unknown, not cleared.
    const unknown = mergeRateLimits(depleted, { rateLimitReachedType: null });
    expect(codexFailure("usageLimitExceeded", unknown, 0).class).toBe("billing");
  });
});

describe("a usage limit's reset", () => {
  const now = 1_000_000_000_000;
  const resetOf = (...updates: ReadonlyArray<unknown>) =>
    codexFailure("usageLimitExceeded", updates.reduce(mergeRateLimits, undefined), now).resetsAt;

  it("is none when no window is exhausted", () => {
    expect(resetOf({ primary: { usedPercent: 99, resetsAt: 1_100_000_000 } })).toBeUndefined();
  });

  it("is the latest among the exhausted windows, in epoch milliseconds", () => {
    expect(
      resetOf({
        primary: { usedPercent: 100, resetsAt: 1_100_000_000 },
        secondary: { usedPercent: 100, resetsAt: 1_200_000_000 },
      }),
    ).toBe(1_200_000_000_000);
  });

  it("is none when an exhausted window has no reset, or its reset has passed", () => {
    expect(
      resetOf({
        primary: { usedPercent: 100, resetsAt: 1_100_000_000 },
        secondary: { usedPercent: 100, resetsAt: null },
      }),
    ).toBeUndefined();
    expect(resetOf({ primary: { usedPercent: 100, resetsAt: 900_000_000 } })).toBeUndefined();
  });

  it("keeps a window an update leaves out or sends as null, and takes a newer one", () => {
    const exhausted = { primary: { usedPercent: 100, resetsAt: 1_100_000_000 } };
    expect(resetOf(exhausted, { primary: null }, { secondary: null })).toBe(1_100_000_000_000);
    expect(resetOf(exhausted, { primary: { usedPercent: 3, resetsAt: 1_200_000_000 } })).toBe(
      undefined,
    );
  });

  it("goes only with a usage limit", () => {
    const snapshot = mergeRateLimits(undefined, {
      primary: { usedPercent: 100, resetsAt: 1_100_000_000 },
    });
    expect(codexFailure("unauthorized", snapshot, now)).toEqual({
      class: "credentials",
      label: "unauthorized",
    });
  });
});
