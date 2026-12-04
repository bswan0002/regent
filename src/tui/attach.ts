/**
 * Enter in `regent tui` (#161): the user's `thread.attach` on the selected Thread, with the TUI's own
 * Rex block as the origin and focus moving to the Thread, as `regent attach` sends it.
 */
import * as Effect from "effect/Effect";
import { type AttachResult, whereTuiOpens } from "../attach/operations.ts";
import type { FleetThread } from "./fleetModel.ts";
import { busy, err, ok, type Status } from "./statusLine.ts";

/** What the status line says about an attach, and whether its TUI is still opening. */
export interface AttachStatus {
  readonly status: Status;
  readonly opening: boolean;
}

export interface AttachFromTuiOptions {
  /** Dispatches `thread.attach` on the Thread over the daemon socket. */
  readonly dispatch: (
    threadId: string,
    payload: { readonly origin?: string; readonly focus: boolean },
  ) => Effect.Effect<AttachResult, { readonly message: string }>;
  /** The TUI's own Rex block (`REX_BLOCK`), or undefined outside Rex. */
  readonly origin: string | undefined;
}

const statusOf = (thread: FleetThread, result: AttachResult): AttachStatus => {
  switch (result.outcome) {
    case "attaching":
      return { status: busy(`Opening ${thread.name} ${whereTuiOpens(result)}…`), opening: true };
    case "pending":
      return { status: busy(`${thread.name} is already opening.`), opening: true };
    case "focused":
      return { status: ok(`Focused ${thread.name}, already open in Rex.`), opening: false };
    case "attached":
      return {
        status: err(`${thread.name} is already open in a terminal Regent cannot focus.`),
        opening: false,
      };
  }
};

/** Attaches the Thread, resolving with what the status line says; never rejects. */
export const attachFromTui =
  (options: AttachFromTuiOptions) =>
  (thread: FleetThread): Promise<AttachStatus> =>
    Effect.runPromise(
      options
        .dispatch(thread.id, {
          ...(options.origin === undefined ? {} : { origin: options.origin }),
          focus: true,
        })
        .pipe(
          Effect.map((result) => statusOf(thread, result)),
          Effect.catch((error) =>
            Effect.succeed({
              status: err(`Couldn't open ${thread.name}: ${error.message}`),
              opening: false,
            }),
          ),
        ),
    );
