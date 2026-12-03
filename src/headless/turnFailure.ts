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
  /** The Harness's own name for the error, such as Claude's `rate_limit`, for display. */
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

/** A failed turn's failure as shown: one its source did not name is `unknown`. */
export const failureView = (failure: TurnFailure | undefined): FailureView => ({
  class: failure?.class ?? "unknown",
  resetsAt:
    failure?.resetsAt === undefined
      ? null
      : DateTime.formatIso(DateTime.makeUnsafe(failure.resetsAt)),
  label: failure?.label ?? null,
});
