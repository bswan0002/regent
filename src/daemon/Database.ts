/**
 * The daemon's SQLite database: one file in the state directory, WAL mode.
 *
 * Follows t3code `apps/server/src/persistence/Sqlite.ts` (worker-thread client, pragma block,
 * statistics reset, damaged-database message) and `persistence/databaseMigrationHead.ts`
 * (the "newer than this build" refusal), and `persistence/Migrations.ts`
 * `assertV2MigrationsCanRun` (the refusal of a history the Migrator would skip a migration of),
 * commit 73c1866.
 *
 * Deviations:
 * - Migrations run through `effect/sql/Migrator` in one transaction, without t3code's
 *   history-divergence warning.
 * - The skipped-migration refusal covers every migration, where t3code's covers only its V2 ones,
 *   and it runs before the database opens, beside the "newer than this build" one.
 * - `synchronous = FULL` with `fullfsync`, where t3code uses NORMAL: acknowledged commits
 *   survive a power cut (docs/research/async-sqlite.md).
 * - `auto_vacuum = INCREMENTAL` is set as in t3code, but regent has no counterpart yet to
 *   t3code's `DatabaseStorage.ts` job that runs `incremental_vacuum`. Freed pages are reused
 *   for new rows rather than returned to the disk.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Reads the schema head synchronously before the SQLite client opens, as t3code's databaseMigrationHead.ts does.
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "../sqlite/NodeSqliteClient.ts";
import { migrations } from "./migrations.ts";

const MIGRATIONS_TABLE = "regent_migrations";

const BUILD_MIGRATIONS = Object.keys(migrations).map((key) => {
  const [id, ...name] = key.split("_");
  return { id: Number(id), name: name.join("_") };
});

const BUILD_MIGRATION_HEAD = Math.max(...BUILD_MIGRATIONS.map(({ id }) => id));

export class DatabaseTooNew extends Schema.TaggedError<DatabaseTooNew>()("DatabaseTooNew", {
  databasePath: Schema.String,
  databaseHead: Schema.Number,
  buildHead: Schema.Number,
}) {
  override get message(): string {
    return `The Regent database at ${this.databasePath} has schema version ${this.databaseHead}, newer than the ${this.buildHead} this build knows. A newer Regent wrote it. Run that Regent version, or move the database aside to start fresh.`;
  }
}

/**
 * The database ran a migration numbered above one of this build's, but not that one: the Migrator
 * runs only ids above the highest one recorded, so it would never run it (#455).
 */
export class DatabaseSkipsMigrations extends Schema.TaggedError<DatabaseSkipsMigrations>()(
  "DatabaseSkipsMigrations",
  {
    databasePath: Schema.String,
    databaseHead: Schema.Number,
    /** `<id>_<name>`, with what the database ran under that id instead, if anything. */
    skipped: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `The Regent database at ${this.databasePath} has run migrations up to ${this.databaseHead} but not ${this.skipped.join(", ")}, which this build has. Regent runs only migrations numbered above the highest one a database has run, so it would never run them: a migration was numbered below one that had already run. Run a build whose migrations are numbered in order, or move the database aside to start fresh.`;
  }
}

export class DatabaseDamaged extends Schema.TaggedError<DatabaseDamaged>()("DatabaseDamaged", {
  databasePath: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `The Regent database at ${this.databasePath} is damaged or is not a SQLite database, so the daemon cannot start. To recover, move that file and any -wal and -shm files next to it out of the folder, or replace them with a backup. Regent creates a new database on the next start.`;
  }
}

// SQLITE_CORRUPT and SQLITE_NOTADB; node:sqlite reports extended codes whose low byte is the primary code.
const DAMAGED_SQLITE_CODES = new Set([11, 26]);

const isDamagedDatabase = (error: unknown): boolean => {
  const seen = new Set<unknown>();
  let cause: unknown = error;
  while (Predicate.isObject(cause) && !seen.has(cause)) {
    seen.add(cause);
    if (typeof cause.errcode === "number" && DAMAGED_SQLITE_CODES.has(cause.errcode & 0xff))
      return true;
    cause = cause.cause;
  }
  return false;
};

const openError = (databasePath: string) => (cause: unknown) =>
  isDamagedDatabase(cause)
    ? new DatabaseDamaged({ databasePath, cause })
    : new DatabaseOpenError({ databasePath, cause });

/** The writer worker died. It is never replaced, so the daemon must end and a fresh one start. */
export class DatabaseWriterExited extends Schema.TaggedError<DatabaseWriterExited>()(
  "DatabaseWriterExited",
  {
    databasePath: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `The Regent daemon's database writer for ${this.databasePath} stopped (${this.detail}), so no write can succeed. The daemon is ending; the next Regent command starts a fresh one.`;
  }
}

export class DatabaseOpenError extends Schema.TaggedError<DatabaseOpenError>()(
  "DatabaseOpenError",
  {
    databasePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Could not open the Regent database at ${this.databasePath}: ${String(this.cause)}`;
  }
}

/** The migrations the database records, read without changing the file. */
const recordedMigrations = (
  databasePath: string,
): ReadonlyArray<{ readonly id: number; readonly name: string }> => {
  if (!NodeFS.existsSync(databasePath)) return [];
  const db = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  try {
    const table = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(MIGRATIONS_TABLE);
    if (table === undefined) return [];
    return db
      .prepare(`SELECT migration_id, name FROM ${MIGRATIONS_TABLE}`)
      .all()
      .map((row) => ({ id: Number(row.migration_id), name: String(row.name) }));
  } finally {
    db.close();
  }
};

/**
 * Refuses a database this build cannot migrate: one a newer build wrote, or one whose history
 * skips a migration this build has. Returns the database's highest migration, 0 when it has none.
 */
const checkHistory = Effect.fnUntraced(function* (databasePath: string) {
  const recorded = yield* Effect.try({
    try: () => recordedMigrations(databasePath),
    catch: openError(databasePath),
  });
  const databaseHead = Math.max(0, ...recorded.map(({ id }) => id));
  if (databaseHead > BUILD_MIGRATION_HEAD) {
    return yield* new DatabaseTooNew({
      databasePath,
      databaseHead,
      buildHead: BUILD_MIGRATION_HEAD,
    });
  }
  const recordedNames = new Map(recorded.map(({ id, name }) => [id, name]));
  const skipped = BUILD_MIGRATIONS.flatMap(({ id, name }) => {
    if (id > databaseHead) return [];
    const ran = recordedNames.get(id);
    if (ran === name) return [];
    return [
      ran === undefined ? `${id}_${name}` : `${id}_${name} (it ran ${id}_${ran} in its place)`,
    ];
  });
  if (skipped.length > 0) {
    return yield* new DatabaseSkipsMigrations({ databasePath, databaseHead, skipped });
  }
  return databaseHead;
});

/**
 * What an acknowledged commit survives. `power-cut` syncs the WAL to the drive on every commit:
 * the daemon's setting. `crash` leaves the sync to checkpoints, as SQLite's `synchronous = NORMAL`
 * does in WAL mode, so a commit survives a daemon crash but not a power cut. Tests use it: their
 * temporary databases have no power cut to survive, and with `fullfsync` on a busy Mac each
 * commit's sync took 16-20 ms (#266).
 */
export type Durability = "power-cut" | "crash";

const WAL_SIZE_LIMIT_BYTES = 128 * 1024 * 1024;

const runMigrations = Migrator.make({});

// t3code `Sqlite.ts` `makeLayerSetup`. These go to the writer connection; the reader and
// checkpoint workers set their own busy timeout and checkpoint sync.
const setup = Effect.fnUntraced(function* (durability: Durability) {
  const sql = yield* SqlClient.SqlClient;
  // Wait for a briefly held lock rather than fail with SQLITE_BUSY.
  yield* sql`PRAGMA busy_timeout = 5000;`;
  yield* sql`PRAGMA foreign_keys = ON;`;
  // Only an empty database can switch modes without an offline VACUUM.
  const tables = yield* sql<{
    readonly count: number;
  }>`SELECT COUNT(*) AS count FROM sqlite_schema WHERE type = 'table'`;
  if (tables[0]?.count === 0) yield* sql`PRAGMA auto_vacuum = INCREMENTAL;`;
  yield* sql`PRAGMA journal_mode = WAL;`;
  // FULL syncs the WAL on every commit, so a commit the daemon has acknowledged (a turn
  // boundary a hook reported, say) survives a power cut, not only a daemon crash. Writes run
  // in the writer worker, so the ~4 ms sync does not block the event loop. NORMAL, in WAL mode,
  // still keeps every commit through a daemon crash.
  if (durability === "power-cut") {
    yield* sql`PRAGMA synchronous = FULL;`;
    // macOS fsync misses drive caches; F_FULLFSYNC flushes them on commit and at checkpoints.
    // Both are ignored elsewhere.
    yield* sql`PRAGMA fullfsync = ON;`;
    yield* sql`PRAGMA checkpoint_fullfsync = ON;`;
  } else {
    yield* sql`PRAGMA synchronous = NORMAL;`;
  }
  // Keep statement journals and sort spills off the disk.
  yield* sql`PRAGMA temp_store = MEMORY;`;
  // PASSIVE checkpoints keep the WAL at its peak size until the last connection closes.
  yield* sql.unsafe(`PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES};`);
  yield* runMigrations({ loader: Migrator.fromRecord(migrations), table: MIGRATIONS_TABLE });
  // Stale statistics from a small table make the planner scan once it grows; use indexes by default.
  const statTables = yield* sql`SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'`;
  if (statTables.length > 0) {
    yield* sql`DELETE FROM sqlite_stat1;`;
    yield* sql`ANALYZE sqlite_schema;`;
  }
});

/**
 * Opens the database for the scope, refusing one written by a newer build or one whose history
 * skips a migration of this build's, then migrates it.
 * Run only while holding the ownership lock.
 */
export const open: (
  databasePath: string,
  /** Called once if the writer worker dies while the database is open. */
  onWriterExit: (error: DatabaseWriterExited) => void,
  durability?: Durability,
) => Effect.Effect<
  SqlClient.SqlClient,
  DatabaseTooNew | DatabaseSkipsMigrations | DatabaseDamaged | DatabaseOpenError,
  Scope.Scope
> = Effect.fn("Database.open")(function* (databasePath, onWriterExit, durability = "power-cut") {
  yield* checkHistory(databasePath);
  // Reads and writes run on worker threads, so a slow disk delays them instead of freezing the socket.
  const context = yield* Layer.build(
    NodeSqliteClient.layer({
      filename: databasePath,
      // A single WAL reader avoids queuing interactive reads behind full-sync
      // commits. bench/sqlite.ts measures this against sharing the writer.
      readerWorkers: 1,
      writerWorker: true,
      onWriterExit: (detail) => onWriterExit(new DatabaseWriterExited({ databasePath, detail })),
    }),
  ).pipe(Effect.mapError(openError(databasePath)));
  const sql = Context.get(context, SqlClient.SqlClient);
  yield* setup(durability).pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
    Effect.mapError(openError(databasePath)),
  );
  return sql;
});

/**
 * Checks that this build can open the database at `databasePath` and migrate it, without
 * changing it, so `regent daemon restart` refuses before it stops the running daemon (#210).
 * With migrations to apply, they run on a copy at `scratchPath`, which is removed after.
 * After t3code's `servicePreflight.ts`, which runs the staged build against the database
 * before an update stops the old server; regent's CLI is that build, so it checks in process.
 */
export const preflight: (
  databasePath: string,
  scratchPath: string,
) => Effect.Effect<
  void,
  DatabaseTooNew | DatabaseSkipsMigrations | DatabaseDamaged | DatabaseOpenError
> = Effect.fn("Database.preflight")(function* (databasePath, scratchPath) {
  // A state directory no daemon has used yet: the next daemon creates the database (#555).
  if (!NodeFS.existsSync(databasePath)) return;
  const databaseHead = yield* checkHistory(databasePath);
  if (databaseHead === BUILD_MIGRATION_HEAD) return;
  const removeScratch = Effect.sync(() => {
    for (const suffix of ["", "-wal", "-shm"]) {
      NodeFS.rmSync(`${scratchPath}${suffix}`, { force: true });
    }
  });
  yield* Effect.try({
    try: () => {
      // A consistent copy, taken while the running daemon keeps writing.
      const db = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
      try {
        db.prepare("VACUUM INTO ?").run(scratchPath);
      } finally {
        db.close();
      }
    },
    catch: openError(databasePath),
  }).pipe(
    Effect.andThen(
      Effect.scoped(open(scratchPath, () => {})).pipe(
        Effect.mapError((error) =>
          error._tag === "DatabaseTooNew" || error._tag === "DatabaseSkipsMigrations"
            ? error
            : openError(databasePath)(error.cause),
        ),
      ),
    ),
    Effect.ensuring(removeScratch),
  );
});
