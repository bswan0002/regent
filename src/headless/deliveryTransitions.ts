/**
 * The one table of allowed delivery transitions (#409, ADR-0017). Every command that moves a
 * delivery between statuses asks it first, keyed by the cause of the move, so no code path can
 * move a delivery the table does not allow. A refused move is a no-op: the command commits
 * nothing for that delivery.
 *
 * Prior art: Cyclops keeps one transition table for its notification attempts
 * (`cyclops-proto/src/notification.rs:175-213`, see `docs/research/prior-art-cyclops.md`,
 * idea 1). t3code has no counterpart: it keeps no delivery record.
 */
import type { DeliveryRow } from "./readModel.ts";

export type DeliveryStatus = DeliveryRow["status"];

interface Transition {
  readonly from: ReadonlyArray<DeliveryStatus>;
  readonly to: DeliveryStatus;
  /** The delivery's Messages go back to the Inbox, in their arrival slots. */
  readonly requeues: boolean;
  /** A ticket that replaces this row with settling on evidence, and deletes it. */
  readonly temporaryUntil?: string;
}

export const DELIVERY_TRANSITIONS = {
  /** The Harness accepted the prompt (`DELIVERY_CONFIRM`, started or queued). */
  accepted: { from: ["scheduled"], to: "sent", requeues: false },
  /** The Harness consumed the prompt and starts no turn for it (`DELIVERY_CONFIRM`, handled). */
  handled: { from: ["scheduled"], to: "done", requeues: false },
  /**
   * Evidence of reading: the turn it started began, the Harness read its steer, a turn ended
   * having read it, or a hook joined it to the prompt that started a turn.
   */
  read: { from: ["scheduled", "sent"], to: "done", requeues: false },
  /** The retries ran out on errors raised before the Harness took it. */
  "retries-exhausted": { from: ["scheduled"], to: "failed", requeues: false },
  /** Evidence of not reading: the Harness, or the TUI's Adapter, dropped it unread. */
  "input-dropped": { from: ["scheduled", "sent"], to: "cancelled", requeues: true },
  /** An Attach takes the session: what Headless never sent goes to the TUI. */
  attach: { from: ["scheduled"], to: "cancelled", requeues: true },
  /** A Thread stop cancels what is not yet claimed; a claimed one finishes and is interrupted. */
  stop: { from: ["scheduled"], to: "cancelled", requeues: true },
  /** The delivery's start found the session lost (#14). */
  "session-lost": { from: ["scheduled"], to: "cancelled", requeues: true },
  /** The delivery's start found the Thread's directory missing (#242). */
  "directory-missing": { from: ["scheduled"], to: "cancelled", requeues: true },
  /** Crash recovery: the effect that would have sent it was cancelled. */
  recovery: { from: ["scheduled"], to: "cancelled", requeues: true },
  /** The Thread is archived: its deliveries end with it, and its Messages fail. */
  archive: { from: ["scheduled", "sent"], to: "cancelled", requeues: false },
  /** The process that held a sent delivery exited, so it goes again, read or not. */
  "blind-requeue-on-exit": {
    from: ["sent"],
    to: "cancelled",
    requeues: true,
    temporaryUntil: "#413",
  },
  /** Crash recovery puts a sent delivery back, read or not. */
  "blind-requeue-on-recovery": {
    from: ["sent"],
    to: "cancelled",
    requeues: true,
    temporaryUntil: "#413",
  },
  /** A Detach puts back what the TUI's Adapter was handed, read or not. */
  "blind-requeue-on-detach": {
    from: ["sent"],
    to: "cancelled",
    requeues: true,
    temporaryUntil: "#414",
  },
} as const satisfies Record<string, Transition>;

export type DeliveryCause = keyof typeof DELIVERY_TRANSITIONS;

/** A cause that puts a delivery's Messages back in the Inbox. */
export type RequeueCause = {
  [Cause in DeliveryCause]: (typeof DELIVERY_TRANSITIONS)[Cause]["requeues"] extends true
    ? Cause
    : never;
}[DeliveryCause];

/** Whether `cause` may move a delivery that is now `status`. */
export const allows = (cause: DeliveryCause, status: DeliveryStatus): boolean =>
  (DELIVERY_TRANSITIONS[cause].from as ReadonlyArray<DeliveryStatus>).includes(status);

/** The first of `causes` that may move a delivery that is now `status`. */
export const causeFor = <Cause extends DeliveryCause>(
  causes: ReadonlyArray<Cause>,
  status: DeliveryStatus,
): Cause | undefined => causes.find((cause) => allows(cause, status));
