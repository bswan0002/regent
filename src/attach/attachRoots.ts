/**
 * The builds attached TUIs run from (#590). The daemon records the root it launches each attach's
 * TUI from; the TUI loads its adapter from there until it exits, even after the daemon restarts
 * onto another build, and pi's process title hides that path from `ps`. `regent upgrade` keeps
 * those builds.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Reads a stopped daemon's database, which only node:sqlite opens without the daemon.
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

/**
 * The root of each attach whose TUI may run: one launched, or one a wrapper claimed (#521), whose
 * report of the TUI's start can be lost. Null where a daemon from before #590 launched it.
 */
export const attachRoots = (sql: SqlClient.SqlClient) =>
  sql<{ readonly root: string | null }>`
    SELECT a.root FROM attachments a
    WHERE a.root IS NOT NULL OR a.status = 'running' OR a.token_hash IS NOT NULL
      OR EXISTS (
        SELECT 1 FROM leases l
        WHERE l.thread_id = a.thread_id AND l.generation = a.attach_id
          AND l.token_hash IS NOT NULL
      )
  `.pipe(Effect.map((rows) => rows.map((row) => row.root)));

/** Whether a stopped daemon's database records an attach, read without changing the file. */
export const recordsAttaches = (databasePath: string): boolean => {
  if (!NodeFS.existsSync(databasePath)) return false;
  const db = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  try {
    const table = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'attachments'")
      .get();
    return (
      table !== undefined && db.prepare("SELECT 1 FROM attachments LIMIT 1").get() !== undefined
    );
  } finally {
    db.close();
  }
};
