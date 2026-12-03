/**
 * pi's `errorMessage`, classed by the provider limits pi 1.8.0 will not retry (#418's one text
 * exception): pi-ai's `NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN` (`utils/retry.js`, MIT, see
 * THIRD_PARTY_NOTICES.md), and the ChatGPT limit text of its openai-codex transport. A limit pi
 * retries, such as Anthropic's `rate_limit_error`, is `unknown` when retries run out.
 */
import type { FailureClass, TurnFailure } from "../headless/turnFailure.ts";

const anyOf = (patterns: ReadonlyArray<string>) => new RegExp(patterns.join("|"), "i");

const CLASSES: ReadonlyArray<readonly [FailureClass, RegExp]> = [
  [
    "usage-limit",
    anyOf([
      // OpenCode Go and free-tier subscription limits.
      "GoUsageLimitError",
      "FreeUsageLimitError",
      "Monthly usage limit reached",
      "available balance",
      // Sign in with ChatGPT: the subscription's limit, and a Business workspace's per-user one.
      "subscription_sharing_usage_limit_exceeded",
      "subscription_sharing_workplace_individual_usage_limit_exceeded",
      // Zhipu/Z.ai's plan limit, code 1308.
      '"code"\\s*:\\s*"?1308(?![0-9])',
      // openai-codex's text for any final 429, which pi does not retry: a throttle too.
      "You have hit your ChatGPT usage limit",
    ]),
  ],
  ["billing", anyOf(["insufficient_quota", "out of budget", "quota exceeded", "billing"])],
];

const LABEL_MAX_CHARS = 120;

/** The first line of pi's message, cut short for display. */
const label = (message: string) => {
  const line = message.trim().split("\n", 1)[0]!.trim();
  return line.length > LABEL_MAX_CHARS ? `${line.slice(0, LABEL_MAX_CHARS - 1)}…` : line;
};

/** The failure pi's final `errorMessage` names, labelled with its first line. */
export const piFailure = (errorMessage: string | undefined): TurnFailure => {
  if (errorMessage === undefined || errorMessage.trim().length === 0) return { class: "unknown" };
  const matched = CLASSES.find(([, regex]) => regex.test(errorMessage));
  return { class: matched?.[0] ?? "unknown", label: label(errorMessage) };
};
