/**
 * A Thread that nothing named a model for records the one its harness reports running (#245):
 * a headless process's driver, Claude's `SessionStart` hook, or pi's adapter handshake. The first
 * report wins, so a resumed session or a changed default never replaces it. The Threads module
 * projects the event; the reporters that run outside it build it here, a leaf module.
 */
import * as Schema from "effect/Schema";
import { eventDefinition, newEvent } from "../engine/Event.ts";
import type { NewEvent } from "../engine/Module.ts";
import { isLive, type ThreadRow } from "./row.ts";

export const ThreadModelRecorded = eventDefinition("thread.model-recorded", {
  payload: Schema.Struct({ model: Schema.String }),
});

/** The events that record `model` for `thread`: none once it has a model, or is archived. */
export const recordModel = (
  thread: Pick<ThreadRow, "model" | "archived_at"> | undefined,
  model: string | undefined,
): Array<NewEvent> =>
  !isLive(thread) || thread.model !== null || !model
    ? []
    : [newEvent(ThreadModelRecorded, { model })];
