/**
 * A settled Thread back in play (#511, #526, #637). The Threads module projects it, but the Turn
 * ledger stages it too, and the Threads module imports the ledger's module, so it lives in this
 * leaf.
 */
import * as Schema from "effect/Schema";
import { type EventPayload, eventDefinition, newEvent } from "../engine/Event.ts";
import type { NewEvent } from "../engine/Module.ts";
import { isSettled, type ThreadRow } from "./row.ts";

export const ThreadUnsettled = eventDefinition("thread.unsettled", {
  payload: Schema.Struct({
    cause: Schema.Literals(["unsettle", "delivery", "attach", "prompt", "unarchive"]),
  }),
});

export type UnsettleCause = EventPayload<typeof ThreadUnsettled>["cause"];

export const unsettle = (
  thread: Pick<ThreadRow, "settled_at" | "archived_at"> | undefined,
  cause: UnsettleCause,
): Array<NewEvent> => (isSettled(thread) ? [newEvent(ThreadUnsettled, { cause })] : []);
