/**
 * Enter in `regent tui` (#161): the user's `thread.attach` on the selected Thread, with the TUI's own
 * Rex block as the origin and focus moving to the Thread, as `regent attach` sends it.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { type AttachOpened, type AttachResult, whereTuiOpens } from "../attach/operations.ts";
import type { FleetThread } from "./fleetModel.ts";

/** What the status line says about an attach, and, while its layout opens its tab, what next. */
export interface AttachStatus {
  readonly message: string;
  /**
   * What the status line says once the layout has opened the tab, failed, or the attach ended
   * first (#537). Never rejects.
   */
  readonly opened?: Promise<string>;
}

export interface AttachFromTuiOptions {
  /** Dispatches `thread.attach` on the Thread over the daemon socket. */
  readonly dispatch: (
    threadId: string,
    payload: { readonly origin?: string; readonly focus: boolean },
  ) => Effect.Effect<AttachResult, { readonly message: string }>;
  /** The attach's `attach.opened` outcome (#534), or none if its stream ended without one. */
  readonly opened: (
    threadId: string,
    attachId: string,
  ) => Effect.Effect<Option.Option<typeof AttachOpened.event.Type>, { readonly message: string }>;
  /** The TUI's own Rex block (`REX_BLOCK`), or undefined outside Rex. */
  readonly origin: string | undefined;
}

const messageOf = (thread: FleetThread, result: AttachResult): string => {
  switch (result.outcome) {
    case "attaching":
      return `Opening ${thread.name} ${whereTuiOpens(result)}…`;
    case "pending":
      return `${thread.name} is already opening.`;
    case "focused":
      return `Focused ${thread.name}, already open in Rex.`;
    case "attached":
      return `${thread.name} is already open in a terminal Regent cannot focus.`;
  }
};

/** The status line once the attach's layout opened its tab, failed, or the attach ended (cleared). */
const openedMessage = (
  options: AttachFromTuiOptions,
  thread: FleetThread,
  attachId: string,
): Promise<string> =>
  Effect.runPromise(
    options.opened(thread.id, attachId).pipe(
      Effect.map(
        Option.match({
          onNone: () => "",
          onSome: (outcome) =>
            outcome.state === "opened"
              ? `Opened ${thread.name}.`
              : outcome.state === "failed"
                ? outcome.summary
                : "",
        }),
      ),
      Effect.catchCause(() => Effect.succeed("")),
    ),
  );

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
          Effect.map(
            (result): AttachStatus => ({
              message: messageOf(thread, result),
              ...(result.outcome === "attaching" && result.attachId !== undefined
                ? { opened: openedMessage(options, thread, result.attachId) }
                : {}),
            }),
          ),
          Effect.catch((error) =>
            Effect.succeed({ message: `Couldn't open ${thread.name}: ${error.message}` }),
          ),
        ),
    );
