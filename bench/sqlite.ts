/**
 * node --max-semi-space-size=1 bench/sqlite.ts
 * Run the same read transaction either on the writer or on a single WAL reader.
 * Each sample begins after an insert, while its full-sync commit is outstanding.
 */
// @effect-diagnostics nodeBuiltinImport:off -- A local benchmark using a disposable database.
// @effect-diagnostics globalConsole:off -- Prints the measured percentiles.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as SqlClient from "effect/sql/SqlClient";
import * as Sqlite from "../src/sqlite/NodeSqliteClient.ts";

const measure = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`PRAGMA journal_mode = WAL`;
  yield* sql`PRAGMA synchronous = FULL`;
  yield* sql`PRAGMA fullfsync = ON`;
  yield* sql`CREATE TABLE samples (id INTEGER PRIMARY KEY, value TEXT)`;
  const read = Sqlite.readOnly(
    sql.withTransaction(sql<{ id: number }>`SELECT COALESCE(MAX(id),0) AS id FROM samples`),
  );
  yield* read;
  const times: number[] = [];
  let concurrent = 0;
  for (let n = 1; n <= 220; n++) {
    const inserted = yield* Deferred.make<void>();
    const writer = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`INSERT INTO samples VALUES (${n}, 'event')`;
          yield* Deferred.succeed(inserted, undefined);
        }),
      )
      .pipe(Effect.forkScoped);
    yield* Deferred.await(inserted);
    const start = performance.now();
    const rows = yield* read;
    const ms = performance.now() - start;
    yield* Fiber.join(writer);
    if (n > 20) {
      if (rows[0]?.id === n - 1) concurrent++;
      times.push(ms);
    }
  }
  if ((yield* read)[0]?.id !== 220) return yield* Effect.die("missing commits");
  times.sort((a, b) => a - b);
  return { samples: times.length, concurrent, p50: times[99], p95: times[189], p99: times[197] };
});

for (const readerWorkers of [0, 1, 1, 0]) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rg-read-"));
  try {
    const result = await Effect.runPromise(
      measure.pipe(
        Effect.provide(
          Sqlite.layer({
            filename: NodePath.join(dir, "test.sqlite"),
            readerWorkers,
            writerWorker: true,
          }),
        ),
        Effect.scoped,
        Effect.timeout("60 seconds"),
      ),
    );
    console.log(JSON.stringify({ readers: readerWorkers, ...result }));
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}
