/**
 * Why a turn failed, as its Harness reported it (#418). Each Driver and turn source classes its
 * Harness's own error; the Turn ledger records the class on the turn. A failed turn whose source
 * named no failure is `unknown`.
 */
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

export const FailureClass = Schema.Literals([
  "usage-limit",
  "credentials",
  "billing",
  /** A failure only the Thread can fix: an unknown model, an invalid request, a full context. */
  "thread",
  "transient",
  "unknown",
]);
export type FailureClass = typeof FailureClass.Type;

export const TurnFailure = Schema.Struct({
  class: FailureClass,
  /** When the limit resets, in epoch milliseconds, if the Harness said. */
  resetsAt: Schema.optionalKey(Schema.Number),
  /**
   * The Harness's own name for the error, for display: Claude's `rate_limit`, or the first line
   * of pi's message, which names no type.
   */
  label: Schema.optionalKey(Schema.String),
});
export type TurnFailure = typeof TurnFailure.Type;

/** A turn's failure as `regent show` and Peek report it: the reset time as an ISO string. */
export const FailureView = Schema.Struct({
  class: FailureClass,
  resetsAt: Schema.NullOr(Schema.String),
  label: Schema.NullOr(Schema.String),
});
export type FailureView = typeof FailureView.Type;

/**
 * A failed turn's failure as shown, from an event's payload or a turn's columns: a failed turn
 * whose source named no failure is `unknown`.
 */
export const failureView = (failure: {
  readonly class?: FailureClass | null;
  readonly resetsAt?: number | null;
  readonly label?: string | null;
}): FailureView => ({
  class: failure.class ?? "unknown",
  resetsAt:
    failure.resetsAt == null ? null : DateTime.formatIso(DateTime.makeUnsafe(failure.resetsAt)),
  label: failure.label ?? null,
});

/**
 * How far ahead a reported reset may be and still be trusted (#418): one past it pauses the
 * Account with no automatic resume.
 */
const RESET_HORIZON_MS = 8 * 24 * 60 * 60_000;

/** Whether a reset the Harness reported at `at` is ahead of it, and within the horizon. */
export const isKnownReset = (resetsAt: number, at: number): boolean =>
  resetsAt > at && resetsAt - at <= RESET_HORIZON_MS;
