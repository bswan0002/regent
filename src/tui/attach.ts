/**
 * Enter in `regent tui` (#161): the user's `thread.attach` on the selected Thread, with the TUI's own
 * Rex block as the origin and focus moving to the Thread, as `regent attach` sends it.
 */
import * as Effect from "effect/Effect";
import { type AttachResult, whereTuiOpens } from "../attach/operations.ts";
import type { FleetThread } from "./fleetModel.ts";
import { busy, err, ok, type Status } from "./statusLine.ts";

export interface AttachFromTuiOptions {
  /** Dispatches `thread.attach` on the Thread over the daemon socket. */
  readonly dispatch: (
    threadId: string,
    payload: { readonly origin?: string; readonly focus: boolean; readonly layout?: string },
  ) => Effect.Effect<AttachResult, { readonly message: string }>;
  /** The TUI's own Rex block (`REX_BLOCK`), or undefined outside Rex. */
  readonly origin: string | undefined;
}

/** What the status line says about an attach: busy while its Thread's TUI is still opening. */
const statusOf = (thread: FleetThread, result: AttachResult): Status => {
  switch (result.outcome) {
    case "attaching":
      return busy(`Opening ${thread.name} ${whereTuiOpens(result)}…`);
    case "pending":
      return busy(`${thread.name} is already opening.`);
    case "focused":
      return ok(`Focused ${thread.name}, already open in Rex.`);
    case "attached":
      return err(`${thread.name} is already open in a terminal Regent cannot focus.`);
  }
};

/**
 * Attaches the Thread, through the named layout when given one (`Open in ▸`, #782), resolving with
 * what the status line says; never rejects.
 */
export const attachFromTui =
  (options: AttachFromTuiOptions) =>
  (thread: FleetThread, layout?: string): Promise<Status> =>
    Effect.runPromise(
      options
        .dispatch(thread.id, {
          ...(options.origin === undefined ? {} : { origin: options.origin }),
          focus: true,
          ...(layout === undefined ? {} : { layout }),
        })
        .pipe(
          Effect.map((result) => statusOf(thread, result)),
          Effect.catch((error) =>
            Effect.succeed(err(`Couldn't open ${thread.name}: ${error.message}`)),
          ),
        ),
    );
