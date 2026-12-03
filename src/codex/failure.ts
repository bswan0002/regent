/**
 * Codex's failures, classed as #418 maps them, and the reset time of a usage limit.
 *
 * A failed turn's `TurnError.codexErrorInfo` gives the class. The reset comes from Codex's
 * rate-limit snapshot, which `account/rateLimits/updated` keeps current in sparse updates.
 * Follows t3code's Codex usage-limit module (`apps/server/src/provider/codexUsageLimits.ts`,
 * commit 73c1866), MIT, see THIRD_PARTY_NOTICES.md: only the `codex` limit counts, an update
 * keeps the fields it omits, and the reset is the latest among the exhausted windows.
 * Deviations: no reset is parsed from Codex's error text (#418), and a reset already past is
 * none, so the Driver asks `account/rateLimits/read` for a fresh one.
 */
import * as Predicate from "effect/Predicate";
import type { FailureClass, TurnFailure } from "../headless/turnFailure.ts";

/** One window of a rate-limit snapshot. `resetsAt` is in epoch seconds. */
interface RateLimitWindow {
  readonly usedPercent: number;
  readonly resetsAt: number | undefined;
}

/** What regent keeps of Codex's `RateLimitSnapshot`. */
export interface RateLimitSnapshot {
  readonly primary?: RateLimitWindow | undefined;
  readonly secondary?: RateLimitWindow | undefined;
  readonly rateLimitReachedType?: string | undefined;
}

const field = (value: unknown, key: string): unknown =>
  Predicate.isObject(value) ? (value as Record<string, unknown>)[key] : undefined;

const finite = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

/** A window as Codex sent it: absent, `null` (cleared), or a window. */
const parseWindow = (value: unknown): RateLimitWindow | null | undefined => {
  if (value === undefined) return undefined;
  const usedPercent = finite(field(value, "usedPercent"));
  if (usedPercent === undefined) return null;
  return { usedPercent, resetsAt: finite(field(value, "resetsAt")) };
};

/**
 * Merges a snapshot Codex sent (`account/rateLimits/updated`, or `account/rateLimits/read`'s)
 * into the one kept. A snapshot of a model's own limit is ignored: it is not the Account's.
 */
export const mergeRateLimits = (
  previous: RateLimitSnapshot | undefined,
  update: unknown,
): RateLimitSnapshot | undefined => {
  if (!Predicate.isObject(update)) return previous;
  const limitId = field(update, "limitId");
  if (typeof limitId === "string" && limitId !== "codex") return previous;
  const merged: { -readonly [K in keyof RateLimitSnapshot]: RateLimitSnapshot[K] } = {
    ...previous,
  };
  for (const key of ["primary", "secondary"] as const) {
    const window = parseWindow(field(update, key));
    if (window !== undefined) merged[key] = window ?? undefined;
  }
  const reached = field(update, "rateLimitReachedType");
  if (reached !== undefined) {
    merged.rateLimitReachedType = typeof reached === "string" ? reached : undefined;
  }
  return merged;
};

/** The snapshot `account/rateLimits/read` answers with: the `codex` bucket, else the single one. */
export const readRateLimits = (response: unknown): unknown =>
  field(field(response, "rateLimitsByLimitId"), "codex") ?? field(response, "rateLimits");

/**
 * When the Account's limit resets, in epoch milliseconds: the latest reset among the windows
 * that are 100% used, since every one must reset first. None when no window is exhausted, when
 * one gives no reset, or when the reset is not after `now`.
 */
export const usageLimitResetAt = (
  snapshot: RateLimitSnapshot | undefined,
  now: number,
): number | undefined => {
  const exhausted = [snapshot?.primary, snapshot?.secondary].filter(
    (window): window is RateLimitWindow => window !== undefined && window.usedPercent >= 100,
  );
  if (exhausted.length === 0 || exhausted.some((window) => window.resetsAt === undefined)) {
    return undefined;
  }
  const latest = Math.max(...exhausted.map((window) => window.resetsAt! * 1000));
  return latest > now ? latest : undefined;
};

const CLASSES: Readonly<Record<string, FailureClass>> = {
  usageLimitExceeded: "usage-limit",
  rateLimitExceeded: "usage-limit",
  apiKeySpendLimitExceeded: "billing",
  projectSpendLimitExceeded: "billing",
  organizationSpendLimitExceeded: "billing",
  unauthorized: "credentials",
  contextWindowExceeded: "thread",
  modelNotFound: "thread",
  badRequest: "thread",
  serverOverloaded: "transient",
  internalServerError: "transient",
  httpConnectionFailed: "transient",
  responseStreamConnectionFailed: "transient",
  responseStreamDisconnected: "transient",
  responseTooManyFailedAttempts: "transient",
};

/** Codex's usage limit, reached because a workspace ran out of credits: money, not time. */
const CREDITS_DEPLETED = new Set([
  "workspace_owner_credits_depleted",
  "workspace_member_credits_depleted",
]);

/**
 * The failure a `codexErrorInfo` names: a string such as `usageLimitExceeded`, or an object
 * keyed by its variant, such as `{ responseTooManyFailedAttempts: { httpStatusCode } }`.
 */
export const codexFailure = (
  errorInfo: unknown,
  snapshot: RateLimitSnapshot | undefined,
): TurnFailure => {
  const label =
    typeof errorInfo === "string"
      ? errorInfo
      : Predicate.isObject(errorInfo)
        ? Object.keys(errorInfo)[0]
        : undefined;
  if (label === undefined) return { class: "unknown" };
  // Retries that ran out on HTTP 429 are a limit; on any other status, a transport failure.
  const status = finite(field(field(errorInfo, label), "httpStatusCode"));
  const failureClass =
    label === "responseTooManyFailedAttempts" && status === 429
      ? "usage-limit"
      : Object.hasOwn(CLASSES, label)
        ? CLASSES[label]!
        : "unknown";
  if (
    failureClass === "usage-limit" &&
    CREDITS_DEPLETED.has(snapshot?.rateLimitReachedType ?? "")
  ) {
    return { class: "billing", label: snapshot!.rateLimitReachedType! };
  }
  return { class: failureClass, label };
};
