/**
 * A settled Thread back in play (#511, #526, #637). The Threads module projects it, but the Turn
 * ledger stages it too, and the Threads module imports the ledger's module, so it lives in this
 * leaf.
 */
import * as Schema from "effect/Schema";
import { type EventPayload, eventDefinition, newEvent } from "../engine/Event.ts";
import type { NewEvent } from "../engine/Module.ts";

export const ThreadUnsettled = eventDefinition("thread.unsettled", {
  payload: Schema.Struct({
    cause: Schema.Literals(["unsettle", "delivery", "attach", "prompt", "unarchive"]),
  }),
});

export type UnsettleCause = EventPayload<typeof ThreadUnsettled>["cause"];

export const unsettle = (
  thread: { readonly settled_at: number | null; readonly archived_at: number | null } | undefined,
  cause: UnsettleCause,
): Array<NewEvent> =>
  thread === undefined || thread.archived_at !== null || thread.settled_at === null
    ? []
    : [newEvent(ThreadUnsettled, { cause })];
