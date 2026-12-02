/**
 * Hook history reads `hook.finished` events through their definition, and skips a stored row it
 * cannot decode, so a Daemon upgraded from an older build still lists Hook runs (#253).
 */
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import { migrations } from "../src/daemon/migrations.ts";
import { HookFinished, recentHookRuns } from "../src/hooks/hookHistory.ts";
import * as NodeSqliteClient from "../src/sqlite/NodeSqliteClient.ts";
import { tempStateDir } from "./harness.ts";

const migrated = Effect.gen(function* () {
  const context = yield* Layer.build(
    NodeSqliteClient.layer({ filename: NodePath.join(yield* tempStateDir, "test.sqlite") }),
  );
  const sql = Context.get(context, SqlClient.SqlClient);
  yield* Migrator.make({})({ loader: Migrator.fromRecord(migrations) }).pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
  );
  return sql;
});

describe("Hook history", () => {
  it.effect("skips a stored hook.finished row it cannot decode", () =>
    Effect.gen(function* () {
      const sql = yield* migrated;
      const run = (payload: unknown, at: number) => sql`
        INSERT INTO events (command_id, thread_id, event_type, payload_json, occurred_at)
        VALUES (${`c-${at}`}, 't-1', ${HookFinished.name}, ${JSON.stringify(payload)}, ${at})
      `;
      yield* run(
        {
          event: "post-create",
          name: "greet",
          source: "/config/hooks.toml",
          threadId: "t-1",
          label: "p/t",
          ok: true,
        },
        1_000,
      );
      // As an older build might have written it: no `ok`, and an event this build lacks.
      yield* run({ event: "post-retired", name: "old", source: "/config/hooks.toml" }, 2_000);

      const runs = yield* recentHookRuns(sql, "t-1", 10);

      expect(runs).toEqual([
        {
          event: "post-create",
          hook: "greet",
          source: "/config/hooks.toml",
          outcome: "succeeded",
          detail: null,
          finishedAt: "1970-01-01T00:00:01.000Z",
        },
      ]);
    }).pipe(Effect.scoped),
  );
});
