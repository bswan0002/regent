/** A page of the harness's own session. The Daemon supplies the session, never the client. */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { TranscriptSpec } from "./HarnessDefinition.ts";

export interface NativeHistoryItem {
  /** Stable within one session. Two messages can have the same text and timestamp. */
  readonly id: string;
  readonly at: number;
  readonly kind: "user" | "assistant" | "tool" | "notice";
  readonly text: string;
  /** Set on a prompt only where the harness recorded that a person sent it. */
  readonly author?: "human";
  /**
   * For a prompt saved without its sender: the turn it opened, if any, started between these
   * times, so the Turn ledger can say whether a person did.
   */
  readonly openedTurnBetween?: readonly [from: number, to: number];
  /**
   * On a prompt, the id the Driver's `input-evidence` names it by, where this history also holds
   * prompts regent sent. Two prompts with one id can't be told apart by it.
   */
  readonly inputId?: string;
  readonly turnId?: string;
  readonly toolId?: string;
  readonly clipped?: boolean;
  /** A location in a legacy transcript, without an id shared by the Driver. */
  readonly unkeyed?: true;
}

export interface NativeHistoryPage {
  /** Oldest first. A page can cross only tool results or invisible rows and have no items. */
  readonly items: ReadonlyArray<NativeHistoryItem>;
  /** Pass back unchanged for the preceding page, even if this one is empty. */
  readonly before?: string;
  readonly warning?: string;
  /** Fingerprint of the snapshot source. Never expose the underlying path. */
  readonly source?: string;
  /** A rewind, undo or stale cursor invalidates even a detached reading window. */
  readonly invalidated?: true;
}

export type NativeHistoryReader = (
  spec: TranscriptSpec,
  before?: string,
) => Effect.Effect<NativeHistoryPage>;

export class HistoryBusy extends Schema.TaggedError<HistoryBusy>()("HistoryBusy", {}) {}

const isHistoryBusy = Schema.is(HistoryBusy);

// Preserve an existing snapshot only for a known transient failure. A bad schema,
// wrong session or stale cursor could otherwise expose a withdrawn answer.
const busy = (cause: unknown) => {
  if (isHistoryBusy(cause)) return true;
  if (typeof cause !== "object" || cause === null) return false;
  if ("errcode" in cause && typeof cause.errcode === "number")
    return [5, 6].includes(cause.errcode & 0xff); // SQLITE_BUSY or SQLITE_LOCKED
  return (
    "code" in cause &&
    typeof cause.code === "string" &&
    ["EAGAIN", "EBUSY", "EMFILE", "ENFILE", "EINTR"].includes(cause.code)
  );
};

/** Load native storage code only on a history read. Never send paths or native errors to the UI. */
export const historyReader =
  (
    read: (spec: TranscriptSpec, before?: string) => Promise<NativeHistoryPage>,
  ): NativeHistoryReader =>
  (spec, before) =>
    Effect.tryPromise({
      try: () => read(spec, before),
      catch: (cause): NativeHistoryPage =>
        busy(cause)
          ? { items: [], warning: "Native history busy" }
          : { items: [], invalidated: true, warning: "Native history unavailable" },
    }).pipe(Effect.catch(Effect.succeed));
