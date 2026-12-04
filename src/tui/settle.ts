/**
 * `s` and `u` in `regent tui` (#514): the user's `thread.settle` and `thread.unsettle` on the
 * selected Thread, as `regent settle --if-idle` and `regent unsettle` send them. With `ifIdle`, a
 * busy Thread is left as it was and the result says why, so the status line can.
 */
import * as Effect from "effect/Effect";
import type { SettleResult, UnsettleResult } from "../threads/operations.ts";
import type { FleetThread } from "./fleetModel.ts";

/** What the status line says, and whether the Thread is now settled (for `s`) or live (for `u`). */
export interface SettleStatus {
  readonly message: string;
  readonly done: boolean;
}

export interface SettleFromTuiOptions {
  /** Dispatches `thread.settle` on the Thread over the daemon socket. */
  readonly settle: (
    threadId: string,
    payload: { readonly ifIdle: boolean },
  ) => Effect.Effect<SettleResult, { readonly message: string }>;
  /** Dispatches `thread.unsettle` on the Thread over the daemon socket. */
  readonly unsettle: (
    threadId: string,
  ) => Effect.Effect<UnsettleResult, { readonly message: string }>;
}

const settledStatus = (thread: FleetThread, result: SettleResult): SettleStatus => {
  switch (result.outcome) {
    case "settled":
      return { message: `Settled ${thread.name}.`, done: true };
    case "already-settled":
      return { message: `${thread.name} is already settled.`, done: true };
    case "busy":
      return {
        message: `Left ${thread.name} in play: ${result.busy.map((item) => item.reason).join(" ")}`,
        done: false,
      };
  }
};

/** Resolves with the status line's text, never rejecting. */
const run = <A>(
  thread: FleetThread,
  verb: string,
  effect: Effect.Effect<A, { readonly message: string }>,
  statusOf: (result: A) => SettleStatus,
): Promise<SettleStatus> =>
  Effect.runPromise(
    effect.pipe(
      Effect.map(statusOf),
      Effect.catch((error) =>
        Effect.succeed({
          message: `Couldn't ${verb} ${thread.name}: ${error.message}`,
          done: false,
        }),
      ),
    ),
  );

export const settleFromTui = (options: SettleFromTuiOptions) => ({
  settle: (thread: FleetThread) =>
    run(thread, "settle", options.settle(thread.id, { ifIdle: true }), (result) =>
      settledStatus(thread, result),
    ),
  unsettle: (thread: FleetThread) =>
    run(thread, "unsettle", options.unsettle(thread.id), (result) =>
      result.outcome === "unsettled"
        ? { message: `Unsettled ${thread.name}.`, done: true }
        : { message: `${thread.name} is not settled.`, done: true },
    ),
});
