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
