/**
 * Migrations that change rows a live database may hold, run against a database migrated to the
 * migration before them; and the CI check that keeps new migrations numbered above main's (#455).
 */
// @effect-diagnostics nodeBuiltinImport:off -- Fixtures create a real database file in a temporary directory, and the order check reads the manifest's source.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import { manifestKeys, misnumbered } from "../scripts/check-migration-order.ts";
import { migrations } from "../src/daemon/migrations.ts";
import * as NodeSqliteClient from "../src/sqlite/NodeSqliteClient.ts";

const migrate = Migrator.make({});
const TABLE = "test_migrations";

/** The migrations up to and including `last`, by number. */
const upTo = (last: number) =>
  Object.fromEntries(
    Object.entries(migrations).filter(([name]) => Number(name.split("_")[0]) <= last),
  );

const withClient = <A, E>(use: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const dir = yield* Effect.acquireRelease(
      Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rg-migrate-"))),
      (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
    );
    const context = yield* Layer.build(
      NodeSqliteClient.layer({ filename: NodePath.join(dir, "test.sqlite") }),
    );
    return yield* use(Context.get(context, SqlClient.SqlClient));
  }).pipe(Effect.scoped);

describe("22_retire_born", () => {
  it.live("turns birth Leases Headless, unbirths a birth cut before its turn, and drops born", () =>
    withClient((sql) =>
      Effect.gen(function* () {
        const run = (record: Record<string, Effect.Effect<void, unknown, SqlClient.SqlClient>>) =>
          migrate({ loader: Migrator.fromRecord(record), table: TABLE }).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
          );
        yield* run(upTo(21));
        for (const id of ["cut", "turned", "plain"]) {
          yield* sql`
            INSERT INTO threads (
              thread_id, project, name, harness, model, permission_mode, cwd, created_at, born,
              session_ref, session_left_at
            ) VALUES (${id}, 'p', ${id}, 'claude', 'm', 'auto', '/w', 0, 'tui', ${`s-${id}`}, 5)
          `;
        }
        for (const id of ["cut", "turned"]) {
          yield* sql`
            INSERT INTO leases (thread_id, holder_kind, generation, pid, process_start, acquired_at)
            VALUES (${id}, 'birth', ${`g-${id}`}, 1, 'start', 0)
          `;
        }
        yield* sql`
          INSERT INTO turns (turn_id, thread_id, origin, status, started_at)
          VALUES ('t1', 'turned', 'regent', 'open', 0)
        `;

        yield* run(migrations);

        expect(yield* sql`SELECT thread_id, holder_kind FROM leases ORDER BY thread_id`).toEqual([
          { thread_id: "cut", holder_kind: "headless" },
          { thread_id: "turned", holder_kind: "headless" },
        ]);
        expect(
          yield* sql`SELECT thread_id, session_ref, session_left_at FROM threads ORDER BY thread_id`,
        ).toEqual([
          { thread_id: "cut", session_ref: null, session_left_at: null },
          { thread_id: "plain", session_ref: "s-plain", session_left_at: 5 },
          { thread_id: "turned", session_ref: "s-turned", session_left_at: 5 },
        ]);
        const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(threads)`;
        expect(columns.map((column) => column.name)).not.toContain("born");
      }),
    ),
  );
});

describe("23_harness_model", () => {
  it.live("lets a Thread have no model, keeping every row, column, and index", () =>
    withClient((sql) =>
      Effect.gen(function* () {
        const run = (record: Record<string, Effect.Effect<void, unknown, SqlClient.SqlClient>>) =>
          migrate({ loader: Migrator.fromRecord(record), table: TABLE }).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
          );
        yield* run(upTo(22));
        const columnsBefore = yield* sql<{ readonly name: string }>`PRAGMA table_info(threads)`;
        yield* sql`
          INSERT INTO threads (
            thread_id, project, name, harness, model, permission_mode, cwd, created_at, parent,
            workspace_state, workspace_reason
          ) VALUES ('old', 'p', 'old', 'pi', 'm', 'auto', '/w', 0, 'up', 'kept', 'why')
        `;

        yield* run(migrations);

        const columns = yield* sql<{ readonly name: string; readonly notnull: number }>`
          PRAGMA table_info(threads)
        `;
        expect(columns.map((column) => column.name)).toEqual(
          columnsBefore.map((column) => column.name),
        );
        expect(columns.find((column) => column.name === "model")?.notnull).toBe(0);
        expect(
          yield* sql`SELECT thread_id, model, parent, workspace_state, workspace_reason FROM threads`,
        ).toEqual([
          {
            thread_id: "old",
            model: "m",
            parent: "up",
            workspace_state: "kept",
            workspace_reason: "why",
          },
        ]);
        yield* sql`
          INSERT INTO threads (thread_id, project, name, harness, permission_mode, cwd, created_at)
          VALUES ('new', 'p', 'new', 'pi', 'auto', '/w', 1)
        `;
        const indexes = yield* sql<{ readonly name: string }>`PRAGMA index_list(threads)`;
        expect(indexes.map((index) => index.name).sort()).toEqual(
          expect.arrayContaining(["threads_by_parent", "threads_live_name"]),
        );
      }),
    ),
  );
});

describe("25_turn_failures", () => {
  it.live("classes the turns that failed before it unknown, and leaves the others unclassed", () =>
    withClient((sql) =>
      Effect.gen(function* () {
        const run = (record: Record<string, Effect.Effect<void, unknown, SqlClient.SqlClient>>) =>
          migrate({ loader: Migrator.fromRecord(record), table: TABLE }).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
          );
        yield* run(upTo(24));
        yield* sql`
          INSERT INTO threads (thread_id, project, name, harness, permission_mode, cwd, created_at)
          VALUES ('a', 'p', 'a', 'claude', 'auto', '/w', 0)
        `;
        for (const [id, status] of [
          ["failed", "failed"],
          ["done", "completed"],
        ]) {
          yield* sql`
            INSERT INTO turns (turn_id, thread_id, origin, status, started_at)
            VALUES (${id}, 'a', 'regent', ${status}, 0)
          `;
        }

        yield* run(migrations);

        expect(
          yield* sql`
            SELECT turn_id, failure_class, failure_resets_at, failure_label FROM turns
            ORDER BY turn_id
          `,
        ).toEqual([
          { turn_id: "done", failure_class: null, failure_resets_at: null, failure_label: null },
          {
            turn_id: "failed",
            failure_class: "unknown",
            failure_resets_at: null,
            failure_label: null,
          },
        ]);
      }),
    ),
  );
});

describe("the migration order check", () => {
  it("reads every migration key from the manifest's source", () => {
    const source = NodeFS.readFileSync(
      NodePath.join(import.meta.dirname, "../src/daemon/migrations.ts"),
      "utf8",
    );
    expect(manifestKeys(source)).toEqual(Object.keys(migrations));
  });

  it("passes migrations numbered above every migration on main", () => {
    expect(misnumbered(["1_a", "2_b"], ["1_a", "2_b", "3_c", "4_d"])).toEqual([]);
  });

  it("fails a migration numbered at or below main's highest, naming the renumber", () => {
    // A branch took 27 while main merged 28, or took the 27 that main gave another migration.
    expect(misnumbered(["26_a", "28_c"], ["26_a", "27_b", "28_c"])).toEqual([
      "src/daemon/migrations.ts adds 27_b, but main already has migrations up to 28, so a database that ran 28 never runs it. Renumber it above 28.",
    ]);
    expect(misnumbered(["26_a", "27_c"], ["26_a", "27_b", "27_c"])).toEqual([
      "src/daemon/migrations.ts adds 27_b, but main already has migrations up to 27, so a database that ran 27 never runs it. Renumber it above 27.",
    ]);
  });
});
