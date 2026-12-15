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
import { recordedPage } from "../src/chat/recorded.ts";
import { readThread } from "../src/threads/row.ts";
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
  it.live("turns birth leases headless, unbirths a birth cut before its turn, and drops born", () =>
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

        // Only 23: a later migration may add a column of its own.
        yield* run(upTo(23));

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

describe("30_human_identity", () => {
  it.live("renames the user from ben to human in rows, CHECKs, DEFAULTs, names, and JSON", () =>
    withClient((sql) =>
      Effect.gen(function* () {
        const run = (record: Record<string, Effect.Effect<void, unknown, SqlClient.SqlClient>>) =>
          migrate({ loader: Migrator.fromRecord(record), table: TABLE }).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
          );
        yield* run(upTo(29));
        // A Thread named ben, whose name is not the user.
        yield* sql`
          INSERT INTO threads (
            thread_id, project, name, harness, permission_mode, cwd, created_at, creator
          ) VALUES ('t1', 'p', 'ben', 'pi', 'auto', '/w', 0, 'ben')
        `;
        yield* sql`
          INSERT INTO turns (turn_id, thread_id, origin, status, started_at)
          VALUES ('typed', 't1', 'ben', 'completed', 0), ('sent', 't1', 'regent', 'open', 1)
        `;
        yield* sql`INSERT INTO inbox_holds (thread_id, held_at) VALUES ('t1', 0)`;
        yield* sql`
          INSERT INTO attachments (thread_id, attach_id, status, created_at, closing_by)
          VALUES ('t1', 'a1', 'running', 0, 'ben')
        `;
        yield* sql`
          INSERT INTO messages (
            message_id, thread_id, sender, body, requested_mode, outcome, status, created_at
          ) VALUES ('m1', 't1', 'ben', 'ben', 'auto', 'woke', 'delivered', 0)
        `;
        yield* sql`
          INSERT INTO batches (batch_id, requester, wake_policy, created_at)
          VALUES ('b1', 'ben', 'all', 0)
        `;
        yield* sql`
          INSERT INTO requests (
            request_id, kind, requester, responder, task, state, ended_by, batch_id, created_at
          ) VALUES
            ('r1', 'delegate', 'ben', 't1', 'Do it.', 'cancelled', 'ben', 'b1', 0),
            ('r2', 'question', 't1', 'ben', 'Which?', 'open', NULL, NULL, 0)
        `;
        yield* sql`
          INSERT INTO ben_messages (message_id, sender_thread_id, body, created_at)
          VALUES ('ben:c1', 't1', 'Hi.', 0), ('reply:r1', 't1', 'Done.', 0)
        `;
        yield* sql`
          INSERT INTO attention_items (item_id, kind, thread_id, cause_key, summary, hint, created_at)
          VALUES
            ('i1', 'message-to-ben', 't1', 'message-to-ben:ben:c1', 's', 'h', 0),
            ('i2', 'message-to-ben', 't1', 'message-to-ben:reply:r1', 's', 'h', 0)
        `;
        const received = JSON.stringify({
          messageId: "ben:c1",
          senderThreadId: "t1",
          body: "ben",
        });
        const created = JSON.stringify({
          name: "ben",
          creator: "ben",
          attach: { requestedBy: "ben", detachedBy: null },
          typedBy: { p1: "ben", p2: "other" },
          reason: "ben-stopped",
        });
        yield* sql`
          INSERT INTO events (command_id, thread_id, event_type, payload_json, occurred_at)
          VALUES
            ('c1', 'ben', 'ben.message-received', ${received}, 0),
            ('c2', 't1', 'thread.created', ${created}, 0),
            ('c3', NULL, 'ben.messages-read', '{"messageIds":["ben:c1","reply:r1"]}', 0)
        `;
        yield* sql`
          INSERT INTO effect_outbox (
            effect_id, command_id, thread_id, effect_type, payload_json, status, available_at,
            created_at, updated_at
          ) VALUES ('e1', 'c2', 't1', 'hook.run', ${created}, 'pending', 0, 0, 0)
        `;
        yield* sql`
          INSERT INTO command_receipts (
            command_id, thread_id, command_type, payload_hash, status, result_json, accepted_at
          ) VALUES
            ('c1', 't1', 'ben.receive', 'h', 'accepted',
             '{"messageId":"ben:c1","outcome":"delivered"}', 0),
            ('c4', NULL, 'question.ask', 'h', 'accepted', '{"questionId":"r2","to":"ben"}', 0)
        `;

        yield* run(migrations);

        expect(yield* sql`SELECT name, creator FROM threads`).toEqual([
          { name: "ben", creator: "human" },
        ]);
        expect(yield* sql`SELECT turn_id, origin FROM turns ORDER BY turn_id`).toEqual([
          { turn_id: "sent", origin: "regent" },
          { turn_id: "typed", origin: "human" },
        ]);
        expect(yield* sql`SELECT reason FROM inbox_holds`).toEqual([{ reason: "human-stopped" }]);
        expect(yield* sql`SELECT requested_by, closing_by FROM attachments`).toEqual([
          { requested_by: "human", closing_by: "human" },
        ]);
        expect(yield* sql`SELECT sender, body FROM messages`).toEqual([
          { sender: "human", body: "ben" },
        ]);
        expect(yield* sql`SELECT requester FROM batches`).toEqual([{ requester: "human" }]);
        expect(
          yield* sql`SELECT request_id, requester, responder, ended_by FROM requests ORDER BY request_id`,
        ).toEqual([
          { request_id: "r1", requester: "human", responder: "t1", ended_by: "human" },
          { request_id: "r2", requester: "t1", responder: "human", ended_by: null },
        ]);
        expect(yield* sql`SELECT message_id FROM human_messages ORDER BY message_id`).toEqual([
          { message_id: "human:c1" },
          { message_id: "reply:r1" },
        ]);
        expect(yield* sql`SELECT kind, cause_key FROM attention_items ORDER BY item_id`).toEqual([
          { kind: "message-to-human", cause_key: "message-to-human:human:c1" },
          { kind: "message-to-human", cause_key: "message-to-human:reply:r1" },
        ]);
        const events = yield* sql<{
          readonly thread_id: string | null;
          readonly event_type: string;
          readonly payload_json: string;
        }>`SELECT thread_id, event_type, payload_json FROM events ORDER BY sequence`;
        const renamedCreated = {
          name: "ben",
          creator: "human",
          attach: { requestedBy: "human", detachedBy: null },
          typedBy: { p1: "human", p2: "other" },
          reason: "human-stopped",
        };
        expect(
          events.map((event) => ({ ...event, payload_json: JSON.parse(event.payload_json) })),
        ).toEqual([
          {
            thread_id: "human",
            event_type: "human.message-received",
            payload_json: { messageId: "human:c1", senderThreadId: "t1", body: "ben" },
          },
          { thread_id: "t1", event_type: "thread.created", payload_json: renamedCreated },
          {
            thread_id: null,
            event_type: "human.messages-read",
            payload_json: { messageIds: ["human:c1", "reply:r1"] },
          },
        ]);
        const [effect] = yield* sql<{ readonly payload_json: string }>`
          SELECT payload_json FROM effect_outbox
        `;
        expect(JSON.parse(effect!.payload_json)).toEqual(renamedCreated);
        expect(
          yield* sql`SELECT command_type, result_json FROM command_receipts ORDER BY command_id`,
        ).toEqual([
          {
            command_type: "human.receive",
            result_json: '{"messageId":"human:c1","outcome":"delivered"}',
          },
          { command_type: "question.ask", result_json: '{"questionId":"r2","to":"human"}' },
        ]);

        // The rebuilt tables keep their indexes, and their CHECKs and DEFAULTs name the human.
        const rebuilt = yield* sql<{ readonly sql: string }>`
          SELECT sql FROM sqlite_schema
          WHERE type = 'table' AND name IN ('turns', 'inbox_holds', 'attachments')
        `;
        expect(rebuilt).toHaveLength(3);
        for (const table of rebuilt) expect(table.sql).not.toMatch(/'ben/);
        const turnIndexes = yield* sql<{ readonly name: string }>`PRAGMA index_list(turns)`;
        expect(turnIndexes.map((index) => index.name)).toContain("turns_by_thread");
        yield* sql`INSERT INTO inbox_holds (thread_id, held_at) VALUES ('t2', 0)`;
        yield* sql`
          INSERT INTO attachments (thread_id, attach_id, status, created_at)
          VALUES ('t2', 'a2', 'running', 0)
        `;
        expect(
          yield* sql`
            SELECT h.reason, a.requested_by FROM inbox_holds h
            JOIN attachments a ON a.thread_id = h.thread_id WHERE h.thread_id = 't2'
          `,
        ).toEqual([{ reason: "human-stopped", requested_by: "human" }]);
        const oldOrigin = yield* sql`
          INSERT INTO turns (turn_id, thread_id, origin, status, started_at)
          VALUES ('old', 't1', 'ben', 'open', 2)
        `.pipe(Effect.flip);
        expect(String(oldOrigin.cause)).toMatch(/ConstraintError/);
      }),
    ),
  );
});

describe("36_wait_timeouts", () => {
  it.live("takes a pending wait's timeout from its timer, and leaves one with no timer null", () =>
    withClient((sql) =>
      Effect.gen(function* () {
        const run = (record: Record<string, Effect.Effect<void, unknown, SqlClient.SqlClient>>) =>
          migrate({ loader: Migrator.fromRecord(record), table: TABLE }).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
          );
        yield* run(upTo(35));
        for (const id of ["wait-a", "wait-b"]) {
          yield* sql`
            INSERT INTO waits (wait_id, thread_id, command_json, cwd, dir, log_path, status_path,
              started_at)
            VALUES (${id}, 't1', '["make"]', '/w', '/d', '/d/output.log', '/d/status', 0)
          `;
        }
        yield* sql`
          INSERT INTO effect_outbox (effect_id, command_id, thread_id, effect_type, payload_json,
            status, available_at, created_at, updated_at)
          VALUES ('wait-timeout:wait-a', 'c1', 'waits:t1', 'wait.timeout',
            '{"waitId":"wait-a","timeoutMs":600000}', 'pending', 600000, 0, 0)
        `;

        yield* run(migrations);

        expect(yield* sql`SELECT wait_id, timeout_ms FROM waits ORDER BY wait_id`).toEqual([
          { wait_id: "wait-a", timeout_ms: 600000 },
          { wait_id: "wait-b", timeout_ms: null },
        ]);
      }),
    ),
  );
});

describe("47_thread_effort", () => {
  it.live("splits a Codex model's @effort into model and effort, and leaves other models", () =>
    withClient((sql) =>
      Effect.gen(function* () {
        const run = (record: Record<string, Effect.Effect<void, unknown, SqlClient.SqlClient>>) =>
          migrate({ loader: Migrator.fromRecord(record), table: TABLE }).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
          );
        yield* run(upTo(46));
        const threads: ReadonlyArray<readonly [string, string, string | null]> = [
          ["suffixed", "codex", "gpt-6-luna@low"],
          ["last-at", "codex", "org@gpt-6@high"],
          ["plain", "codex", "gpt-6-luna"],
          ["leading", "codex", "@low"],
          ["trailing", "codex", "gpt-6-luna@"],
          ["none", "codex", null],
          ["claude", "claude", "claude@x"],
        ];
        for (const [id, harness, model] of threads) {
          yield* sql`
            INSERT INTO threads (thread_id, project, name, harness, model, permission_mode, cwd,
              created_at)
            VALUES (${id}, 'p', ${id}, ${harness}, ${model}, 'auto', '/w', 0)
          `;
        }

        yield* run(migrations);

        expect(yield* sql`SELECT thread_id, model, effort FROM threads ORDER BY thread_id`).toEqual(
          [
            { thread_id: "claude", model: "claude@x", effort: null },
            { thread_id: "last-at", model: "org@gpt-6", effort: "high" },
            { thread_id: "leading", model: "@low", effort: null },
            { thread_id: "none", model: null, effort: null },
            { thread_id: "plain", model: "gpt-6-luna", effort: null },
            { thread_id: "suffixed", model: "gpt-6-luna", effort: "low" },
            { thread_id: "trailing", model: "gpt-6-luna@", effort: null },
          ],
        );
      }),
    ),
  );
});

describe("48_request_kind_create", () => {
  it.live("renames a Request's kind delegate to create, and keeps its rows and indexes", () =>
    withClient((sql) =>
      Effect.gen(function* () {
        const run = (record: Record<string, Effect.Effect<void, unknown, SqlClient.SqlClient>>) =>
          migrate({ loader: Migrator.fromRecord(record), table: TABLE }).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
          );
        yield* run(upTo(47));
        yield* sql`
          INSERT INTO requests (request_id, kind, requester, responder, task, state, created_at)
          VALUES ('r1', 'delegate', 'human', 't1', 'Do it.', 'open', 0),
            ('r2', 'question', 't1', 'human', 'Which?', 'open', 1)
        `;
        const indexesBefore = yield* sql`
          SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'requests'
          ORDER BY name
        `;

        yield* run(migrations);

        expect(yield* sql`SELECT request_id, kind FROM requests ORDER BY request_id`).toEqual([
          { request_id: "r1", kind: "create" },
          { request_id: "r2", kind: "question" },
        ]);
        expect(
          yield* sql`
            SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'requests'
            ORDER BY name
          `,
        ).toEqual(indexesBefore);
        const [schema] = yield* sql<{ readonly sql: string }>`
          SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'requests'
        `;
        expect(schema!.sql).toContain("CHECK (kind IN ('create', 'question'))");
      }),
    ),
  );
});

describe("55_drop_settled", () => {
  it.live("turns every settled Thread into a plain one, and keeps its history", () =>
    withClient((sql) =>
      Effect.gen(function* () {
        const run = (record: Record<string, Effect.Effect<void, unknown, SqlClient.SqlClient>>) =>
          migrate({ loader: Migrator.fromRecord(record), table: TABLE }).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
          );
        yield* run(upTo(54));
        yield* sql`
          INSERT INTO threads (
            thread_id, project, name, harness, permission_mode, cwd, created_at, parent,
            workspace_state, settled_at, archived_at
          ) VALUES
            ('lead', 'p', 'lead', 'pi', 'auto', '/w', 0, NULL, NULL, NULL, NULL),
            ('done', 'p', 'done', 'pi', 'auto', '/d', 1, 'lead', 'ready', 7, NULL),
            ('gone', 'p', 'gone', 'pi', 'auto', '/g', 2, 'lead', 'kept', 8, 9)
        `;
        yield* sql`
          INSERT INTO events (command_id, thread_id, event_type, payload_json, occurred_at)
          VALUES ('c1', 'done', 'thread.settled', '{}', 7),
            ('c2', 'done', 'thread.unsettled', '{"cause":"delivery"}', 8)
        `;
        const effect = (id: string, type: string, status: string, payload: string) => sql`
          INSERT INTO effect_outbox (
            effect_id, command_id, thread_id, effect_type, payload_json, status, available_at,
            created_at, updated_at
          ) VALUES (${id}, 'c1', 'hooks:done', ${type}, ${payload}, ${status}, 0, 0, 0)
        `;
        yield* effect("wake", "thread.unsettle-on-delivery", "pending", '{"threadId":"done"}');
        yield* effect("hook-settle", "hook.run", "pending", '{"event":"post-settle"}');
        yield* effect("hook-unsettle", "hook.run", "running", '{"event":"post-unsettle"}');
        yield* effect("chain", "hook.chain", "pending", '{"event":"post-settle"}');
        yield* effect("hook-ran", "hook.run", "succeeded", '{"event":"post-settle"}');
        yield* effect("hook-end", "hook.run", "pending", '{"event":"post-request-end"}');
        // Another module's payload may hold an `event` of its own, or be no object.
        yield* effect("other", "headless.deliver", "pending", '{"event":"post-settle"}');

        yield* run(migrations);

        expect(
          yield* sql`
            SELECT thread_id, parent, workspace_state, archived_at FROM threads ORDER BY created_at
          `,
        ).toEqual([
          { thread_id: "lead", parent: null, workspace_state: null, archived_at: null },
          { thread_id: "done", parent: "lead", workspace_state: "ready", archived_at: null },
          { thread_id: "gone", parent: "lead", workspace_state: "kept", archived_at: 9 },
        ]);
        const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(threads)`;
        expect(columns.map((column) => column.name)).not.toContain("settled_at");
        const indexes = yield* sql<{ readonly name: string }>`PRAGMA index_list(threads)`;
        expect(indexes.map((index) => index.name)).toEqual(
          expect.arrayContaining(["threads_by_parent", "threads_live_name"]),
        );
        expect(
          yield* sql`SELECT event_type, payload_json, occurred_at FROM events ORDER BY sequence`,
        ).toEqual([
          { event_type: "thread.settled", payload_json: "{}", occurred_at: 7 },
          {
            event_type: "thread.unsettled",
            payload_json: '{"cause":"delivery"}',
            occurred_at: 8,
          },
        ]);
        expect(yield* sql`SELECT effect_id, status FROM effect_outbox ORDER BY rowid`).toEqual([
          { effect_id: "wake", status: "cancelled" },
          { effect_id: "hook-settle", status: "cancelled" },
          { effect_id: "hook-unsettle", status: "cancelled" },
          { effect_id: "chain", status: "cancelled" },
          { effect_id: "hook-ran", status: "succeeded" },
          { effect_id: "hook-end", status: "pending" },
          { effect_id: "other", status: "pending" },
        ]);
      }),
    ),
  );
});

describe("58_thread_position", () => {
  it.live("keeps the order every client showed: by creation, then by insertion", () =>
    withClient((sql) =>
      Effect.gen(function* () {
        const run = (record: Record<string, Effect.Effect<void, unknown, SqlClient.SqlClient>>) =>
          migrate({ loader: Migrator.fromRecord(record), table: TABLE }).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
          );
        yield* run(upTo(57));
        yield* sql`
          INSERT INTO threads (
            thread_id, project, name, harness, permission_mode, cwd, created_at, parent, archived_at
          ) VALUES
            ('late', 'p', 'late', 'pi', 'auto', '/w', 5, NULL, NULL),
            ('lead', 'p', 'lead', 'pi', 'auto', '/w', 1, NULL, NULL),
            ('tied', 'p', 'tied', 'pi', 'auto', '/w', 5, 'lead', NULL),
            ('gone', 'p', 'gone', 'pi', 'auto', '/w', 3, 'lead', 9)
        `;
        yield* run(migrations);
        expect(yield* sql`SELECT thread_id, position FROM threads ORDER BY position`).toEqual([
          { thread_id: "lead", position: 1 },
          { thread_id: "gone", position: 2 },
          { thread_id: "late", position: 3 },
          { thread_id: "tied", position: 4 },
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

describe("52_chat_history", () => {
  it.live(
    "withholds unverified Codex finals from Chat across swaps without touching correspondence, other harnesses or new turns",
    () =>
      withClient((sql) =>
        Effect.gen(function* () {
          const run = (record: Record<string, Effect.Effect<void, unknown, SqlClient.SqlClient>>) =>
            migrate({ loader: Migrator.fromRecord(record), table: TABLE }).pipe(
              Effect.provideService(SqlClient.SqlClient, sql),
            );
          yield* run(upTo(51));
          for (const [id, current, original] of [
            ["codex", "codex", null],
            ["pi", "pi", null],
            ["mixed", "claude", "pi"],
            ["returned", "codex", "codex"],
          ] as const) {
            yield* sql`
              INSERT INTO threads (
                thread_id, project, name, harness, launch_harness, model, permission_mode, cwd, created_at, session_ref
              ) VALUES (${id}, 'p', ${id}, ${current}, ${original}, 'm', 'auto', '/w', 0, ${id})
            `;
          }
          const event = (thread: string, type: string, payload: object) => sql`
            INSERT INTO events (command_id, thread_id, event_type, payload_json, occurred_at)
            VALUES ('test', ${thread}, ${type}, ${JSON.stringify(payload)}, 123)
          `;
          const turn = (thread: string, turnId: string, status = "completed") =>
            Effect.gen(function* () {
              yield* event(thread, "turn.started", { turnId });
              yield* sql`
                INSERT INTO turns (
                  turn_id, thread_id, origin, status, started_at, ended_at, final_text, session_ref
                ) VALUES (${turnId}, ${thread}, 'regent', ${status}, 123, 123, ${turnId}, ${thread})
              `;
            });
          const swap = (thread: string, harness: string) =>
            event(thread, "harness-swap.swapped", { to: { harness } });
          yield* turn("pi", "ordinary");
          yield* turn("codex", "private-old");
          yield* turn("codex", "private-failed", "failed");
          yield* sql`
            INSERT INTO human_messages (message_id, sender_thread_id, body, created_at)
            VALUES ('readable', 'codex', 'Real Message', 123),
              ('reply:request-a', 'codex', 'Delivered Reply', 123)
          `;
          yield* sql`
            INSERT INTO requests (
              request_id, kind, requester, responder, task, state, reply_turn_id, created_at
            ) VALUES ('request-a', 'create', 'human', 'codex', 'Work', 'replied', 'private-old', 123)
          `;
          yield* turn("mixed", "pre-swap");
          yield* swap("mixed", "codex");
          yield* turn("mixed", "private-intermediate");
          yield* swap("mixed", "claude");
          yield* turn("mixed", "post-swap");
          yield* turn("returned", "private-first");
          yield* swap("returned", "pi");
          yield* turn("returned", "visible");
          yield* swap("returned", "codex");
          yield* turn("returned", "private-last");
          yield* run(upTo(52));
          // A reviewer might have used the first preview before finals carried item ids.
          yield* turn("codex", "preview-only");
          yield* run(migrations);
          yield* turn("codex", "checked-new");
          const page = (id: string) =>
            Effect.gen(function* () {
              const thread = yield* readThread(sql, id);
              return (yield* recordedPage(sql, thread!)).items;
            });
          expect((yield* page("pi")).map((row) => row.text)).toEqual(["ordinary"]);
          const codex = yield* page("codex");
          expect(codex.map((row) => row.text)).toEqual([
            "",
            "checked-new",
            "Real Message",
            "Delivered Reply",
          ]);
          expect(codex.at(-1)).not.toHaveProperty("finalId");
          expect(codex[0]).toMatchObject({ kind: "notice", status: "failed" });
          expect((yield* page("mixed")).map((row) => row.text)).toEqual(["pre-swap", "post-swap"]);
          expect((yield* page("returned")).map((row) => row.text)).toEqual(["visible"]);
          expect(
            yield* sql`SELECT COUNT(*) AS n FROM turns WHERE final_text LIKE 'private-%'`,
          ).toEqual([{ n: 5 }]);
        }),
      ),
  );
});
