/**
 * A settled Thread back in play (#511): `regent unsettle`, a delivery that wakes it, the user's
 * attach, or a prompt the user typed in its attached TUI (#526). The Threads module projects the
 * event and the Hooks module runs `post-unsettle` for it; the attach module and the Turn ledger,
 * which run outside the Threads module, build it here, a leaf module.
 */
import * as Schema from "effect/Schema";
import { type EventPayload, eventDefinition, newEvent } from "../engine/Event.ts";

export const ThreadUnsettled = eventDefinition("thread.unsettled", {
  payload: Schema.Struct({
    cause: Schema.Literals(["unsettle", "delivery", "attach", "prompt"]),
  }),
});

export type UnsettleCause = EventPayload<typeof ThreadUnsettled>["cause"];

/** The events that unsettle `thread` for `cause`: none unless it is settled and live. */
export const unsettle = (
  thread: { readonly settled_at: number | null; readonly archived_at: number | null } | undefined,
  cause: UnsettleCause,
) =>
  thread === undefined || thread.archived_at !== null || thread.settled_at === null
    ? []
    : [newEvent(ThreadUnsettled, { cause })];
