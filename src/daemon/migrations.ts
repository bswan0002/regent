/**
 * The static migration manifest. Keys are `<id>_<name>`; ids only grow.
 * Times are epoch milliseconds.
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

const engineFoundation = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Idempotency: one row per command id, accepted or rejected. A replay with the same
  // id and payload returns the stored result; a different payload is a conflict.
  yield* sql`
    CREATE TABLE command_receipts (
      command_id TEXT PRIMARY KEY,
      thread_id TEXT,
      command_type TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('accepted', 'rejected')),
      result_json TEXT,
      error_code TEXT,
      error_message TEXT,
      sequence INTEGER,
      accepted_at INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE events (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      command_id TEXT NOT NULL,
      thread_id TEXT,
      event_type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      occurred_at INTEGER NOT NULL
    )
  `;
  yield* sql`CREATE INDEX events_by_thread ON events (thread_id, sequence)`;
  yield* sql`CREATE INDEX events_by_command ON events (command_id, sequence)`;
  // Same shape as t3code's orchestration_v2_effect_outbox
  // (apps/server/src/persistence/Migrations/OrchestrationV2/Foundation.ts:102-120).
  yield* sql`
    CREATE TABLE effect_outbox (
      effect_id TEXT PRIMARY KEY,
      command_id TEXT NOT NULL,
      thread_id TEXT,
      effect_type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'succeeded', 'failed', 'cancelled')),
      attempt_count INTEGER NOT NULL DEFAULT 0,
      available_at INTEGER NOT NULL,
      lease_owner TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      completed_at INTEGER,
      last_error TEXT
    )
  `;
  yield* sql`CREATE INDEX effect_outbox_claimable ON effect_outbox (status, available_at)`;
  yield* sql`CREATE INDEX effect_outbox_by_thread ON effect_outbox (thread_id, status)`;
  // The Threads read model. Ticket #3 adds identity, Project, and Harness columns.
  yield* sql`
    CREATE TABLE threads (
      thread_id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      archived_at INTEGER
    )
  `;
});

export const migrations = {
  "1_engine_foundation": engineFoundation,
};
