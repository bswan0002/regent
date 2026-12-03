/**
 * The one table of allowed delivery transitions (#409, ADR-0017). Every command that moves a
 * delivery between statuses asks it first, keyed by the cause of the move, so no code path moves
 * a delivery out of a status the table does not list for that cause. A refused move is a no-op:
 * the command commits nothing for that delivery.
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
  /**
   * The send: the Driver is about to write the prompt to the Harness (`delivery.send`, #412).
   * The command also requires that the receiving process still holds the Lease.
   */
  send: { from: ["scheduled"], to: "sent", requeues: false },
  /** The Harness consumed the prompt and starts no turn for it (`DELIVERY_CONFIRM`, handled). */
  handled: { from: ["sent"], to: "done", requeues: false },
  /**
   * Evidence of reading: the turn it started began, the Harness read its steer, a turn ended
   * having read it, or a hook joined it to the prompt that started a turn.
   */
  read: { from: ["scheduled", "sent"], to: "done", requeues: false },
  /** The retries ran out on errors raised before the send. */
  "retries-exhausted": { from: ["scheduled"], to: "failed", requeues: false },
  /** Evidence of not reading: the Harness, or the TUI's Adapter, dropped it unread. */
  "input-dropped": { from: ["scheduled", "sent"], to: "cancelled", requeues: true },
  /**
   * Evidence of not reading: the Harness answered the write with a refusal (pi `success:false`,
   * a Codex error reply).
   */
  refused: { from: ["sent"], to: "cancelled", requeues: true },
  /** An Attach takes the session: what Headless never sent goes to the TUI. */
  attach: { from: ["scheduled"], to: "cancelled", requeues: true },
  /** A Thread stop cancels what is not yet claimed; a claimed one finishes and is interrupted. */
  stop: { from: ["scheduled"], to: "cancelled", requeues: true },
  /**
   * The session is lost (#14): the delivery's start found it so, its process could not resume
   * it, or settling found its record gone. The next start replaces it, seeded with the Thread's
   * record, so a new session never saw the delivery.
   */
  "session-lost": { from: ["scheduled", "sent"], to: "cancelled", requeues: true },
  /** The delivery's start found the Thread's directory missing (#242). */
  "directory-missing": { from: ["scheduled"], to: "cancelled", requeues: true },
  /** Its process exited with deliveries sent before it, which are settled first (#413). */
  settling: { from: ["scheduled"], to: "cancelled", requeues: true },
  /** Crash recovery: the effect that would have sent it was cancelled. */
  recovery: { from: ["scheduled"], to: "cancelled", requeues: true },
  /** The Thread is archived: its deliveries end with it, and its Messages fail. */
  archive: { from: ["scheduled", "sent"], to: "cancelled", requeues: false },
  /**
   * Settling (#413): the Harness's record shows it read the delivery, after its process was
   * gone.
   */
  "settled-read": { from: ["sent"], to: "done", requeues: false },
  /** Settling: the Harness's record shows it never read the delivery. */
  "settled-unread": { from: ["sent"], to: "cancelled", requeues: true },
  /**
   * Settling: the Harness's record can't tell, so the Messages go again, marked as a possible
   * repeat.
   */
  "settled-unknown": { from: ["sent"], to: "cancelled", requeues: true },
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
