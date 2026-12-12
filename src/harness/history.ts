/** A page of the harness's own session. The Daemon supplies the session, never the client. */
import * as Effect from "effect/Effect";
import type { TranscriptSpec } from "./HarnessDefinition.ts";

export interface NativeHistoryItem {
  /** Stable within one session. Two messages can have the same text and timestamp. */
  readonly id: string;
  readonly at: number;
  readonly kind: "user" | "assistant" | "tool" | "notice";
  readonly text: string;
  readonly turnId?: string;
  readonly toolId?: string;
  readonly deliveryId?: string;
}

export interface NativeHistoryPage {
  /** Oldest first. A page can cross only tool results or invisible rows and have no items. */
  readonly items: ReadonlyArray<NativeHistoryItem>;
  /** Pass back unchanged for the preceding page, even if this one is empty. */
  readonly before?: string;
  readonly warning?: string;
}

export type NativeHistoryReader = (
  spec: TranscriptSpec,
  before?: string,
) => Effect.Effect<NativeHistoryPage>;

/** Load native storage code only on a history read. Never send paths or native errors to the UI. */
export const historyReader =
  (
    read: (spec: TranscriptSpec, before?: string) => Promise<NativeHistoryPage>,
  ): NativeHistoryReader =>
  (spec, before) =>
    Effect.tryPromise({
      try: () => read(spec, before),
      catch: () => "Native history unavailable",
    }).pipe(Effect.catch((warning) => Effect.succeed({ items: [], warning })));
