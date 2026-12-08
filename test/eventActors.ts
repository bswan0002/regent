/** Reads who each stored event names as its actor, from a test Daemon's state database. */
// @effect-diagnostics nodeBuiltinImport:off -- Reads events from the state database.
import * as NodeSqlite from "node:sqlite";
import * as Effect from "effect/Effect";
import { statePaths } from "../src/paths.ts";

/** The `by` of each `eventType` event of `threadId`, oldest first. */
export const eventsBy = (stateDir: string, threadId: string, eventType: string) =>
  Effect.sync(() => {
    const reader = new NodeSqlite.DatabaseSync(statePaths(stateDir).database, { readOnly: true });
    try {
      return reader
        .prepare(
          "SELECT payload_json FROM events WHERE thread_id = ? AND event_type = ? ORDER BY sequence",
        )
        .all(threadId, eventType)
        .map((row) => (JSON.parse(String(row.payload_json)) as { by?: string }).by);
    } finally {
      reader.close();
    }
  });
