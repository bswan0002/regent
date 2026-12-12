/**
 * A change in a pull request's state, which the `post-pr-change` hook runs on (#828): the one on a
 * Thread's branch was found, or moved between open, draft, merged, and closed.
 *
 * It is recorded apart from `pull-requests.synced`, which records every field a read reports. The
 * state before comes from the Thread's last record of the same pull request, not from the snapshot
 * stored now: that one is dropped when the branch is read without it, and finding it again
 * unchanged is no change.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { eventDefinition } from "../engine/Event.ts";
import { PullRequestState } from "./pullRequests.ts";

/** What a hook reads of the pull request, as it was when it changed. */
export const PullRequestChange = Schema.Struct({
  /** The pull request's repository, as `owner/name`. */
  repo: Schema.String,
  number: Schema.Number,
  url: Schema.String,
  title: Schema.String,
  state: PullRequestState,
  /** Null when Regent first sees it on the Thread's branch. */
  previousState: Schema.NullOr(PullRequestState),
  headBranch: Schema.String,
  baseBranch: Schema.String,
});
export type PullRequestChange = typeof PullRequestChange.Type;

export const PullRequestStateChanged = eventDefinition("pull-requests.state-changed", {
  payload: Schema.Struct({
    /** The owner of the isolated workspace. */
    threadId: Schema.String,
    pullRequest: PullRequestChange,
  }),
});

const decodeChanged = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PullRequestStateChanged.payload),
);

/** The Thread's latest change, for `regent hooks test`. */
export const lastStateChange = Effect.fn("pullRequests.lastStateChange")(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
) {
  const rows = yield* sql<{ readonly payload_json: string }>`
    SELECT payload_json FROM events
    WHERE thread_id = ${threadId} AND event_type = ${PullRequestStateChanged.name}
    ORDER BY sequence DESC LIMIT 1
  `;
  const row = rows[0];
  if (row === undefined) return undefined;
  return (yield* decodeChanged(row.payload_json).pipe(Effect.orDie)).pullRequest;
});
