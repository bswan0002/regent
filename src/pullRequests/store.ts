/**
 * The stored pull requests (#792, #807), read by the Fleet and by the sweep. The `pull_requests`
 * table is written only by `PullRequestsModule`'s projector.
 */
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import {
  byRepoAndNumber,
  type PullRequestState,
  type PullRequestView,
  type StoredPullRequest,
  viewOf,
} from "./pullRequests.ts";

interface PullRequestRow {
  readonly thread_id: string;
  readonly checkout: string;
  readonly host: string;
  readonly repo: string;
  readonly number: number;
  readonly url: string;
  readonly title: string;
  readonly state: PullRequestState;
  readonly updated_at: string | null;
  readonly closed_at: string | null;
  readonly merged_at: string | null;
  readonly upstream_ref: string | null;
  readonly head_branch: string;
  readonly remote_name: string | null;
  readonly head_remote_url_key: string | null;
}

const storedOf = (row: PullRequestRow): StoredPullRequest => ({
  checkout: row.checkout,
  host: row.host,
  repo: row.repo,
  number: row.number,
  url: row.url,
  title: row.title,
  state: row.state,
  updatedAt: row.updated_at,
  closedAt: row.closed_at,
  mergedAt: row.merged_at,
  upstreamRef: row.upstream_ref,
  headBranch: row.head_branch,
  remoteName: row.remote_name,
  headRemoteUrlKey: row.head_remote_url_key,
});

/** Each Thread's stored pull requests, by Thread id, then by checkout. */
export const storedPullRequests = (sql: SqlClient.SqlClient, threadIds: ReadonlyArray<string>) =>
  (threadIds.length === 0
    ? Effect.succeed([] as ReadonlyArray<PullRequestRow>)
    : sql<PullRequestRow>`
        SELECT * FROM pull_requests WHERE ${sql.in("thread_id", threadIds)}
      `
  ).pipe(
    Effect.map((rows) => {
      const byThread = new Map<string, Map<string, StoredPullRequest>>();
      for (const row of rows) {
        const byCheckout = byThread.get(row.thread_id) ?? new Map<string, StoredPullRequest>();
        byCheckout.set(row.checkout, storedOf(row));
        byThread.set(row.thread_id, byCheckout);
      }
      return byThread as ReadonlyMap<string, ReadonlyMap<string, StoredPullRequest>>;
    }),
  );

/** A Thread's pull requests as its view shows them, in repo and number order. */
export const pullRequestViews = (sql: SqlClient.SqlClient, threadId: string) =>
  storedPullRequests(sql, [threadId]).pipe(
    Effect.map((byThread): ReadonlyArray<PullRequestView> =>
      [...(byThread.get(threadId)?.values() ?? [])].sort(byRepoAndNumber).map(viewOf),
    ),
  );
