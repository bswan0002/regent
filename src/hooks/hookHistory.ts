/**
 * A Thread's recent Hook runs, for `regent show`: read from the `hook.finished` events the Hooks
 * module records, so they need no table of their own.
 */
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import * as Config from "../config/Config.ts";

/** The event a Hook run's end records, ok or not. */
export const HOOK_FINISHED = "hook.finished";

export const HookRunView = Schema.Struct({
  event: Config.HookEvent,
  hook: Schema.String,
  /** The file that defines the Hook. */
  source: Schema.String,
  outcome: Schema.Literals(["succeeded", "failed"]),
  /** Why it failed: the exit code or timeout, and the end of stderr. */
  detail: Schema.NullOr(Schema.String),
  finishedAt: Schema.String,
});
export type HookRunView = typeof HookRunView.Type;

/** The `hook.finished` command's payload, which its event records unchanged. */
export const HookFinishedPayload = Schema.Struct({
  event: Config.HookEvent,
  name: Schema.String,
  source: Schema.String,
  /** Its dotted key in `source`; absent in a run enqueued before Hook layers. */
  key: Schema.optionalKey(Schema.String),
  threadId: Schema.NullOr(Schema.String),
  label: Schema.String,
  ok: Schema.Boolean,
  detail: Schema.optionalKey(Schema.String),
});

const decodeFinished = Schema.decodeUnknownEffect(Schema.fromJsonString(HookFinishedPayload));

/** The Thread's last `limit` Hook runs, newest first. */
export const recentHookRuns = Effect.fn("hookHistory.recentHookRuns")(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  limit: number,
) {
  const rows = yield* sql<{ readonly payload_json: string; readonly occurred_at: number }>`
    SELECT payload_json, occurred_at FROM events
    WHERE thread_id = ${threadId} AND event_type = ${HOOK_FINISHED}
    ORDER BY sequence DESC LIMIT ${limit}
  `;
  const runs: Array<HookRunView> = [];
  for (const row of rows) {
    const finished = yield* decodeFinished(row.payload_json).pipe(Effect.option);
    if (finished._tag === "None") continue;
    const run = finished.value;
    runs.push({
      event: run.event,
      hook: run.name,
      source: run.source,
      outcome: run.ok ? "succeeded" : "failed",
      detail: run.detail ?? null,
      finishedAt: DateTime.formatIso(DateTime.makeUnsafe(row.occurred_at)),
    });
  }
  return runs;
});
