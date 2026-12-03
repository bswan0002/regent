/**
 * Claude's error types, classed as #418 maps them. The `StopFailure` hook's `error` and the Agent
 * SDK's `SDKAssistantMessageError` share the type; a value Claude adds later is `unknown`.
 */
import type { FailureClass, TurnFailure } from "../headless/turnFailure.ts";

const CLASSES: Readonly<Record<string, FailureClass>> = {
  rate_limit: "usage-limit",
  authentication_failed: "credentials",
  oauth_org_not_allowed: "credentials",
  account_on_hold: "credentials",
  verification_required: "credentials",
  cloud_credential_error: "credentials",
  billing_error: "billing",
  model_not_found: "thread",
  invalid_request: "thread",
  max_output_tokens: "thread",
  server_error: "transient",
  overloaded: "transient",
};

/** The failure a Claude error names. Claude reports no reset time with it. */
export const claudeFailure = (error: string | undefined): TurnFailure =>
  error === undefined
    ? { class: "unknown" }
    : { class: Object.hasOwn(CLASSES, error) ? CLASSES[error]! : "unknown", label: error };

/** What the Agent SDK said about a failed Headless turn. */
export interface SdkTurnErrors {
  /** The `error` of the turn's last top-level assistant message that had one. */
  readonly error?: string | undefined;
  /** The result's `api_error_status`. */
  readonly apiErrorStatus?: number | null | undefined;
  /** `resetsAt` of the turn's last `rate_limit_event` with `status: rejected`, in epoch seconds. */
  readonly rejectedResetsAt?: number | undefined;
}

/**
 * A failed Headless turn's failure (#424). The assistant `error` gives the class, else the API
 * status does: a 429 with no `error` is a usage limit. A usage limit resets when the turn's last
 * rejected `rate_limit_event` says; an API key's 429 has none, so no reset time. `resetsAt` is in
 * epoch seconds (#419, docs/research/claude-usage-limit-facts-2.1.336.md).
 */
export const sdkTurnFailure = (turn: SdkTurnErrors): TurnFailure | undefined => {
  const status = turn.apiErrorStatus ?? undefined;
  const failure: TurnFailure | undefined =
    turn.error !== undefined
      ? claudeFailure(turn.error)
      : status === 429
        ? { class: "usage-limit" }
        : status !== undefined && status >= 500
          ? { class: "transient" }
          : undefined;
  return failure?.class === "usage-limit" && turn.rejectedResetsAt !== undefined
    ? { ...failure, resetsAt: turn.rejectedResetsAt * 1000 }
    : failure;
};
