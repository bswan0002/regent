/**
 * The Daemon's SQLite database: one file in the state directory, WAL mode.
 *
 * Pragmas and the "newer than this build" refusal follow t3code
 * `apps/server/src/persistence/Sqlite.ts` and `persistence/databaseMigrationHead.ts`
 * (commit 73c1866).
 */
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as NodeSqliteClient from "../sqlite/NodeSqliteClient.ts";
import { migrations } from "./migrations.ts";

const MIGRATIONS_TABLE = "regent_migrations";

export const BUILD_MIGRATION_HEAD = Math.max(
  ...Object.keys(migrations).map((key) => Number(key.split("_")[0])),
);

export class DatabaseTooNew extends Schema.TaggedError<DatabaseTooNew>()("DatabaseTooNew", {
  databasePath: Schema.String,
  databaseHead: Schema.Number,
  buildHead: Schema.Number,
}) {
  override get message(): string {
    return `The regent database at ${this.databasePath} has schema version ${this.databaseHead}, newer than the ${this.buildHead} this build knows. A newer regent wrote it. Run that regent version, or move the database aside to start fresh.`;
  }
}

export class DatabaseOpenError extends Schema.TaggedError<DatabaseOpenError>()("DatabaseOpenError", {
  databasePath: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Could not open the regent database at ${this.databasePath}: ${String(this.cause)}`;
  }
}

/** The highest migration the database records, read without changing the file. 0 when there is none. */
const recordedHead = (databasePath: string): number => {
  if (!NodeFS.existsSync(databasePath)) return 0;
  const db = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  try {
    const table = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(MIGRATIONS_TABLE);
    if (table === undefined) return 0;
    const row = db.prepare(`SELECT MAX(migration_id) AS head FROM ${MIGRATIONS_TABLE}`).get();
    return Number(row?.head ?? 0);
  } finally {
    db.close();
  }
};

const WAL_SIZE_LIMIT_BYTES = 128 * 1024 * 1024;

const runMigrations = Migrator.make({});

// The pragma block from t3code `Sqlite.ts` `makeLayerSetup`.
const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`PRAGMA busy_timeout = 5000;`;
  yield* sql`PRAGMA foreign_keys = ON;`;
  const tables = yield* sql<{ readonly count: number }>`SELECT COUNT(*) AS count FROM sqlite_schema WHERE type = 'table'`;
  if (tables[0]?.count === 0) yield* sql`PRAGMA auto_vacuum = INCREMENTAL;`;
  yield* sql`PRAGMA journal_mode = WAL;`;
  yield* sql`PRAGMA synchronous = NORMAL;`;
  // macOS fsync misses drive caches; F_FULLFSYNC flushes them at checkpoints and is ignored elsewhere.
  yield* sql`PRAGMA checkpoint_fullfsync = ON;`;
  yield* sql`PRAGMA temp_store = MEMORY;`;
  yield* sql.unsafe(`PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES};`);
  yield* runMigrations({ loader: Migrator.fromRecord(migrations), table: MIGRATIONS_TABLE });
});

/**
 * Opens the database for the scope, refusing one written by a newer build, then migrates it.
 * Run only while holding the ownership lock.
 */
export const open = (
  databasePath: string,
): Effect.Effect<SqlClient.SqlClient, DatabaseTooNew | DatabaseOpenError, Scope.Scope> =>
  Effect.gen(function* () {
    const databaseHead = yield* Effect.try({
      try: () => recordedHead(databasePath),
      catch: (cause) => new DatabaseOpenError({ databasePath, cause }),
    });
    if (databaseHead > BUILD_MIGRATION_HEAD) {
      return yield* new DatabaseTooNew({ databasePath, databaseHead, buildHead: BUILD_MIGRATION_HEAD });
    }
    // Reads and writes run on worker threads, so a slow disk delays them instead of freezing the socket.
    const context = yield* Layer.build(
      NodeSqliteClient.layer({ filename: databasePath, readerWorker: true, writerWorker: true }),
    ).pipe(
      Effect.mapError((cause: SqlError) => new DatabaseOpenError({ databasePath, cause })),
    );
    const sql = Context.get(context, SqlClient.SqlClient);
    yield* setup.pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.mapError((cause) => new DatabaseOpenError({ databasePath, cause })),
    );
    return sql;
  });
