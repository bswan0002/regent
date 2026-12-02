/**
 * A Thread that nothing named a model for records the one its Harness reports running (#245):
 * a Headless process's Driver, Claude's `SessionStart` hook, or pi's Adapter handshake. The first
 * report wins, so a resumed session or a changed default never replaces it. The Threads module
 * projects the event; the reporters that run outside it build it here, a leaf module.
 */
import * as Schema from "effect/Schema";
import { eventDefinition, newEvent } from "../engine/Event.ts";

export const ThreadModelRecorded = eventDefinition("thread.model-recorded", {
  payload: Schema.Struct({ model: Schema.String }),
});

/** The events that record `model` for `thread`: none once it has a model, or is archived. */
export const recordModel = (
  thread: { readonly model: string | null; readonly archived_at: number | null } | undefined,
  model: string | undefined,
) =>
  thread === undefined || thread.archived_at !== null || thread.model !== null || !model
    ? []
    : [newEvent(ThreadModelRecorded, { model })];
