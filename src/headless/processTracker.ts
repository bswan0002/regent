/**
 * One headless process's turn, delivery, and steer bookkeeping, as a pure step (#250). Each
 * difference between the two turn sources is a fact on `Source`, as in `TurnLedger.ts`.
 *
 * Deviation from t3code at commit 73c1866: its `ProviderSessionManager` keeps handles and
 * bookkeeping in one record (`LiveSessionEntry`, `busyTurns`). regent extracts the bookkeeping so
 * that orderings are table tests: a step cannot be interleaved, so a race between the event pump
 * and a steer is an order of inputs.
 */
import type { DriverEvent, TurnOutcome } from "./Driver.ts";
import {
  InputDropped,
  report,
  type Report,
  SteerLate,
  SteerRead,
  TurnEnded,
  TurnResult,
  TurnStarted,
} from "./reports.ts";

/** What one turn source does that the other does not. */
export interface Source {
  /**
   * The Turn ledger hears of turns from hooks, not from this process's reports: a turn's start
   * goes unreported, and its end goes as the cross-check of what the hooks recorded
   * (`turn.result`, ADR-0007). The ledger can also open a turn before this process's events do.
   */
  readonly ledgerFromHooks: boolean;
  /**
   * A turn's end clears a pending delivery the harness already accepted, as read in that turn
   * (#268). pi works through its queued follow-ups before it goes idle, so its turn end has read
   * the prompt. Claude's SDK starts a separate turn for each queued message, so the prompt is
   * still unread when the current turn ends, and the next turn's start clears it.
   */
  readonly clearsAcceptedPendingAtTurnEnd: boolean;
}

/** A driver whose turn events are the Turn ledger's: pi and Codex. */
export const DRIVER_TURNS: Source = {
  ledgerFromHooks: false,
  clearsAcceptedPendingAtTurnEnd: true,
};

/** A driver whose Turn ledger comes from hooks: Claude. */
export const HOOK_TURNS: Source = {
  ledgerFromHooks: true,
  clearsAcceptedPendingAtTurnEnd: false,
};

export interface State {
  readonly generation: string;
  readonly source: Source;
  /** How many turns the process has started. */
  readonly turns: number;
  /**
   * The process's own view of its turn, kept beside the Turn ledger: the ledger hears of a turn
   * only once a report commits (for Claude, from hooks on another channel), and a process
   * mid-turn must not be stopped as idle while that report is in flight or was lost.
   */
  readonly openTurnId: string | undefined;
  /** The delivery whose prompt started the open turn. */
  readonly turnDeliveryId: string | undefined;
  /** Prompt refs the harness echoes, to the delivery each prompt carried. */
  readonly promptDeliveries: ReadonlyMap<string, string>;
  /** Steers the harness holds for the running turn and has not read, to their delivery. */
  readonly pendingSteers: ReadonlyMap<string, string>;
  /** Refs the harness read or dropped before the write returned with them. */
  readonly earlyReads: ReadonlySet<string>;
  readonly earlyDrops: ReadonlySet<string>;
  /** How the last turn ended, so an interrupt can tell it stopped the turn from it ending. */
  readonly lastTurn: { readonly turnId: string; readonly outcome: TurnOutcome } | undefined;
  /** When the last turn ended or the last prompt went in, for the pending-work cap. */
  readonly lastActiveAt: number;
  /**
   * A delivery being prompted, or accepted but whose turn has not started yet: a prompt written
   * that no report has told the ledger of, so only the process knows it is on its way.
   */
  readonly pendingDeliveryId: string | undefined;
  /** Whether the harness has accepted the pending delivery's prompt. */
  readonly pendingAccepted: boolean;
}

type Disposition = "started" | "queued" | "handled";

export type Input =
  | Extract<DriverEvent, { readonly type: "turn-started" | "steer-read" | "input-dropped" }>
  | (Extract<DriverEvent, { readonly type: "turn-ended" }> & { readonly now: number })
  /** A delivery's prompt is about to be written: the turn it starts may begin before the write returns. */
  | { readonly type: "prompt-writing"; readonly deliveryId: string }
  | {
      readonly type: "prompt-written";
      readonly deliveryId: string;
      readonly disposition: Disposition;
      readonly ref: string | undefined;
      readonly now: number;
    }
  | { readonly type: "prompt-failed"; readonly deliveryId: string }
  | {
      readonly type: "steer-returned";
      readonly deliveryId: string;
      readonly disposition: Disposition;
      readonly ref: string;
      readonly now: number;
    };

export type Output =
  | Report
  | { readonly type: "arm-idle" }
  | { readonly type: "cancel-idle" }
  /** Tell the Interrupter the running turn ended. */
  | { readonly type: "turn-ended" };

export const initial = (options: {
  readonly generation: string;
  readonly source: Source;
  readonly now: number;
}): State => ({
  generation: options.generation,
  source: options.source,
  turns: 0,
  openTurnId: undefined,
  turnDeliveryId: undefined,
  promptDeliveries: new Map(),
  pendingSteers: new Map(),
  earlyReads: new Set(),
  earlyDrops: new Set(),
  lastTurn: undefined,
  lastActiveAt: options.now,
  pendingDeliveryId: undefined,
  pendingAccepted: false,
});

/** The id the process's next turn gets. */
export const nextTurnId = (state: State) => `${state.generation}:${state.turns + 1}`;

/** No turn is open and no prompt is on its way. */
export const isQuiet = (state: State) =>
  state.openTurnId === undefined && state.pendingDeliveryId === undefined;

/**
 * An interrupt the harness acknowledged found the turn it aimed at already ended by itself: the
 * turn ended, and not as interrupted.
 */
export const endedBeforeInterrupt = (state: State, turnId: string) =>
  state.lastTurn?.turnId === turnId && state.lastTurn.outcome !== "interrupted";

type Draft = {
  -readonly [K in keyof State]: State[K] extends ReadonlyMap<infer K2, infer V>
    ? Map<K2, V>
    : State[K] extends ReadonlySet<infer V>
      ? Set<V>
      : State[K];
};

export const step = (
  state: State,
  input: Input,
): { readonly state: State; readonly outputs: ReadonlyArray<Output> } => {
  const next: Draft = {
    ...state,
    promptDeliveries: new Map(state.promptDeliveries),
    pendingSteers: new Map(state.pendingSteers),
    earlyReads: new Set(state.earlyReads),
    earlyDrops: new Set(state.earlyDrops),
  };
  const outputs: Array<Output> = [];
  apply(next, input, outputs);
  return { state: next, outputs };
};

const apply = (s: Draft, input: Input, out: Array<Output>): void => {
  const { generation } = s;
  switch (input.type) {
    case "turn-started": {
      if (s.openTurnId !== undefined) return;
      out.push({ type: "cancel-idle" });
      const turnId = nextTurnId(s);
      const deliveryId = s.pendingDeliveryId;
      s.turns++;
      s.openTurnId = turnId;
      s.turnDeliveryId = deliveryId;
      s.pendingDeliveryId = undefined;
      s.pendingAccepted = false;
      if (s.source.ledgerFromHooks) return;
      out.push(
        report(TurnStarted, `${turnId}:started`, {
          turnId,
          ...(deliveryId === undefined ? {} : { deliveryId }),
          ...(input.byHuman === true && deliveryId === undefined ? { byHuman: true } : {}),
        }),
      );
      return;
    }
    case "turn-ended": {
      const turnId = s.openTurnId;
      if (turnId === undefined) return;
      s.openTurnId = undefined;
      s.lastActiveAt = input.now;
      s.lastTurn = { turnId, outcome: input.outcome };
      out.push({ type: "turn-ended" });
      const promptRefs = input.promptRefs ?? [];
      settleSteersAtTurnEnd(s, turnId, promptRefs, out);
      const deliveryIds = new Set<string>();
      if (s.turnDeliveryId !== undefined) deliveryIds.add(s.turnDeliveryId);
      s.turnDeliveryId = undefined;
      for (const ref of promptRefs) {
        const deliveryId = s.promptDeliveries.get(ref);
        if (deliveryId === undefined) continue;
        deliveryIds.add(deliveryId);
        s.promptDeliveries.delete(ref);
      }
      if (s.source.clearsAcceptedPendingAtTurnEnd && s.pendingAccepted) {
        s.pendingDeliveryId = undefined;
        s.pendingAccepted = false;
      }
      // A prompt queued during this turn starts its own turn next: stay warm for it. Armed before
      // the end is reported, so a Thread that reads idle always has its idle timer running; the
      // timer re-checks everything under the Thread's lock when it fires.
      if (s.pendingDeliveryId === undefined) out.push({ type: "arm-idle" });
      out.push(
        s.source.ledgerFromHooks
          ? report(TurnResult, `${turnId}:result`, {
              generation,
              outcome: input.outcome,
              deliveryIds: [...deliveryIds],
              ...(input.finalText === undefined ? {} : { finalText: input.finalText }),
              ...(input.detail === undefined ? {} : { detail: input.detail }),
              ...(input.failure === undefined ? {} : { failure: input.failure }),
            })
          : report(TurnEnded, `${turnId}:ended`, {
              turnId,
              outcome: input.outcome,
              ...(input.finalText === undefined ? {} : { finalText: input.finalText }),
              ...(input.finalItemId === undefined ? {} : { finalItemId: input.finalItemId }),
              ...(input.byHuman === true ? { byHuman: true } : {}),
              ...(input.failure === undefined ? {} : { failure: input.failure }),
            }),
      );
      return;
    }
    case "steer-read": {
      const deliveryId = s.pendingSteers.get(input.ref);
      if (deliveryId === undefined) {
        // The event pump runs on its own fiber, so the echo can win the race with the steer call.
        s.earlyReads.add(input.ref);
        return;
      }
      s.pendingSteers.delete(input.ref);
      out.push(report(SteerRead, `${generation}:steer-read:${input.ref}`, { deliveryId }));
      return;
    }
    case "input-dropped": {
      const deliveryId = s.pendingSteers.get(input.ref) ?? s.promptDeliveries.get(input.ref);
      if (deliveryId === undefined) {
        s.earlyDrops.add(input.ref);
        return;
      }
      s.pendingSteers.delete(input.ref);
      s.promptDeliveries.delete(input.ref);
      if (s.pendingDeliveryId === deliveryId) {
        s.pendingDeliveryId = undefined;
        s.pendingAccepted = false;
      }
      out.push(report(InputDropped, `${generation}:dropped:${input.ref}`, { deliveryId }));
      return;
    }
    case "prompt-writing":
      out.push({ type: "cancel-idle" });
      s.pendingDeliveryId = input.deliveryId;
      s.pendingAccepted = false;
      return;
    case "prompt-failed":
      if (s.pendingDeliveryId === input.deliveryId) s.pendingDeliveryId = undefined;
      return;
    case "prompt-written":
      // As with a steer, the harness can drop it before the write's answer is read.
      if (input.ref !== undefined && s.earlyDrops.delete(input.ref)) {
        if (s.pendingDeliveryId === input.deliveryId) s.pendingDeliveryId = undefined;
        s.lastActiveAt = input.now;
        out.push(
          report(InputDropped, `${generation}:dropped:${input.ref}`, {
            deliveryId: input.deliveryId,
          }),
        );
        if (s.openTurnId === undefined) out.push({ type: "arm-idle" });
        return;
      }
      if (s.pendingDeliveryId === input.deliveryId) s.pendingAccepted = true;
      if (input.ref !== undefined) s.promptDeliveries.set(input.ref, input.deliveryId);
      s.lastActiveAt = input.now;
      if (input.disposition === "handled") {
        s.pendingDeliveryId = undefined;
        if (s.openTurnId === undefined) out.push({ type: "arm-idle" });
      }
      return;
    case "steer-returned": {
      s.lastActiveAt = input.now;
      const { ref, deliveryId } = input;
      switch (input.disposition) {
        case "queued":
          if (s.earlyReads.delete(ref)) {
            out.push(report(SteerRead, `${generation}:steer-read:${ref}`, { deliveryId }));
          } else if (s.earlyDrops.delete(ref)) {
            out.push(report(InputDropped, `${generation}:dropped:${ref}`, { deliveryId }));
          } else {
            s.pendingSteers.set(ref, deliveryId);
          }
          return;
        case "started":
          // The turn ended in the harness before the steer arrived: it started its own.
          out.push({ type: "cancel-idle" });
          s.pendingDeliveryId = deliveryId;
          s.pendingAccepted = true;
          s.promptDeliveries.set(ref, deliveryId);
          return;
        case "handled":
          return;
      }
    }
  }
};

/**
 * At a turn's end, settles the steers the harness still held for it. One the turn consumed
 * (Claude lists it in the result) was read. Any other is late: the harness runs it as its next
 * prompt, so it becomes a queued delivery (amendment 3 of #1; t3code `ClaudeAdapterV2.ts:10360-10375`).
 */
const settleSteersAtTurnEnd = (
  s: Draft,
  turnId: string,
  promptRefs: ReadonlyArray<string>,
  out: Array<Output>,
) => {
  const consumed = new Set(promptRefs);
  for (const [ref, deliveryId] of s.pendingSteers) {
    s.pendingSteers.delete(ref);
    if (consumed.has(ref)) {
      out.push(report(SteerRead, `${s.generation}:steer-read:${ref}`, { deliveryId }));
      continue;
    }
    s.promptDeliveries.set(ref, deliveryId);
    out.push(report(SteerLate, `${turnId}:steer-late:${ref}`, { deliveryId }));
  }
};
