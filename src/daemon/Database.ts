/**
 * The Daemon's SQLite database: one file in the state directory, WAL mode.
 *
 * Pragmas and the "newer than this build" refusal follow t3code
 * `apps/server/src/persistence/Sqlite.ts` and `persistence/databaseMigrationHead.ts`
 * (commit 73c1866).
 */
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import * as SqliteMigrator from "@effect/sql-sqlite-node/SqliteMigrator";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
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

const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`PRAGMA busy_timeout = 5000;`;
  yield* sql`PRAGMA foreign_keys = ON;`;
  yield* sql`PRAGMA journal_mode = WAL;`;
  yield* sql`PRAGMA synchronous = NORMAL;`;
  yield* sql`PRAGMA temp_store = MEMORY;`;
  yield* SqliteMigrator.run({ loader: SqliteMigrator.fromRecord(migrations), table: MIGRATIONS_TABLE });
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
    const context = yield* Layer.build(SqliteClient.layer({ filename: databasePath })).pipe(
      Effect.mapError((cause: SqlError) => new DatabaseOpenError({ databasePath, cause })),
    );
    const sql = Context.get(context, SqlClient.SqlClient);
    yield* setup.pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.mapError((cause) => new DatabaseOpenError({ databasePath, cause })),
    );
    return sql;
  });
