/**
 * An OpenCode execution's error, classed for the Turn ledger (#418). OpenCode types its errors
 * (`session.execution.failed`'s `error.type`), so the class comes from the type, and a usage
 * limit's reset from its `retryAfterMs`.
 *
 * Follows t3code's `isUsageLimit` (`packages/provider-opencode/src/server/v2/adapter.ts:688-697`,
 * commit 73c1866), MIT, see THIRD_PARTY_NOTICES.md: `provider.quota` is a usage limit unless
 * OpenCode answered it with HTTP 402, an empty balance that never resets, and
 * `provider.rate-limit` is a usage limit. Deviations: `provider.free-limit` (OpenCode 2.4's free
 * models, seen live with a `retryAfterMs`) is a usage limit too; `provider.auth` is
 * `credentials`; and the 402 quota is `billing`, which t3code does not class.
 */
import type { FailureClass, TurnFailure } from "../headless/turnFailure.ts";

const LABEL_MAX_CHARS = 120;

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;

const classOf = (type: string, status: number | undefined): FailureClass => {
  if (type === "provider.quota") return status === 402 ? "billing" : "usage-limit";
  if (type === "provider.rate-limit" || type === "provider.free-limit") return "usage-limit";
  if (type === "provider.auth") return "credentials";
  if (/context|model|invalid|request/.test(type)) return "thread";
  if (/network|timeout|overloaded|unavailable|server/.test(type)) return "transient";
  return "unknown";
};

/** The failure an execution's `error` names, with when a usage limit resets, if OpenCode said. */
export const openCodeFailure = (error: unknown, now: number): TurnFailure => {
  const type = field(error, "type");
  if (typeof type !== "string") return { class: "unknown" };
  const status = field(error, "status");
  const failureClass = classOf(type, typeof status === "number" ? status : undefined);
  const message = field(error, "message");
  const line = typeof message === "string" ? message.trim().split("\n", 1)[0]!.trim() : type;
  const retryAfter = field(error, "retryAfterMs");
  return {
    class: failureClass,
    label: line.length > LABEL_MAX_CHARS ? `${line.slice(0, LABEL_MAX_CHARS - 1)}…` : line,
    ...(failureClass === "usage-limit" && typeof retryAfter === "number" && retryAfter > 0
      ? { resetsAt: now + retryAfter }
      : {}),
  };
};

/** An execution error's message, for the failed turn's detail. */
export const openCodeErrorDetail = (error: unknown): string | undefined => {
  const message = field(error, "message");
  const type = field(error, "type");
  if (typeof message === "string" && message.length > 0) {
    return typeof type === "string" ? `${type}: ${message}` : message;
  }
  return typeof type === "string" ? type : undefined;
};
