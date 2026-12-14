/**
 * A Thread's recent hook runs, for `regent show`: read from the `hook.finished` events the hooks
 * module records, so they need no table of their own.
 */
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import * as Config from "../config/Config.ts";
import { eventDefinition } from "../engine/Event.ts";

export const HookRunView = Schema.Struct({
  /** A string, as history holds hook events Regent no longer has, such as `post-settle` (#891). */
  event: Schema.String,
  hook: Schema.String,
  /** The file that defines the hook. */
  source: Schema.String,
  outcome: Schema.Literals(["succeeded", "failed"]),
  /** Why it failed: the exit code or timeout, and the end of stderr. */
  detail: Schema.NullOr(Schema.String),
  finishedAt: Schema.String,
});
export type HookRunView = typeof HookRunView.Type;

const HookRunFields = {
  name: Schema.String,
  source: Schema.String,
  /** Its dotted key in `source`; absent in a run enqueued before hook layers. */
  key: Schema.optionalKey(Schema.String),
  threadId: Schema.NullOr(Schema.String),
  label: Schema.String,
  ok: Schema.Boolean,
  detail: Schema.optionalKey(Schema.String),
};

/** The event a hook run's end records, ok or not: the `hook.finished` command's payload, unchanged. */
export const HookFinished = eventDefinition("hook.finished", {
  payload: Schema.Struct({ event: Config.HookEvent, ...HookRunFields }),
});

/**
 * A stored run: its event may be one Regent no longer has. A row this build cannot decode, such as
 * one an older build wrote, is skipped.
 */
const decodeFinished = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ event: Schema.String, ...HookRunFields })),
);

/** The Thread's last `limit` hook runs, newest first. */
export const recentHookRuns = Effect.fn("hookHistory.recentHookRuns")(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  limit: number,
) {
  const rows = yield* sql<{ readonly payload_json: string; readonly occurred_at: number }>`
    SELECT payload_json, occurred_at FROM events
    WHERE thread_id = ${threadId} AND event_type = ${HookFinished.name}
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
