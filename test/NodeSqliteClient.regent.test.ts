/**
 * Behaviour regent adds to t3code's SQLite client (see the deviations in
 * `src/sqlite/NodeSqliteClient.ts`). t3code's own tests stay in `NodeSqliteClient.test.ts`.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Fixtures create real database files in a temporary directory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "../src/sqlite/NodeSqliteClient.ts";

const withFileClient = <A, E>(use: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const dir = yield* Effect.acquireRelease(
      Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rg-sql-"))),
      (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
    );
    const context = yield* Layer.build(
      NodeSqliteClient.layer({ filename: NodePath.join(dir, "test.sqlite"), writerWorker: true }),
    );
    const sql = Context.get(context, SqlClient.SqlClient);
    return yield* use(sql);
  }).pipe(Effect.scoped);

describe("NodeSqliteClient (regent changes)", () => {
  it.live("rolls back a transaction whose COMMIT failed, so the next transaction can begin", () =>
    withFileClient((sql) =>
      Effect.gen(function* () {
        yield* sql`PRAGMA journal_mode = WAL`;
        yield* sql`PRAGMA foreign_keys = ON`;
        yield* sql`CREATE TABLE parent (id INTEGER PRIMARY KEY)`;
        yield* sql`CREATE TABLE child (
          id INTEGER PRIMARY KEY,
          parent_id INTEGER REFERENCES parent (id) DEFERRABLE INITIALLY DEFERRED
        )`;

        // The deferred foreign key is checked at COMMIT, which fails.
        const failed = yield* Effect.exit(
          sql.withTransaction(sql`INSERT INTO child (id, parent_id) VALUES (1, 99)`),
        );
        expect(failed._tag).toBe("Failure");

        yield* sql.withTransaction(sql`INSERT INTO parent (id) VALUES (1)`);
        const rows = yield* sql<{ readonly parents: number; readonly children: number }>`
          SELECT (SELECT COUNT(*) FROM parent) AS parents, (SELECT COUNT(*) FROM child) AS children
        `;
        expect(rows[0]).toEqual({ parents: 1, children: 0 });
      }),
    ),
  );
});
