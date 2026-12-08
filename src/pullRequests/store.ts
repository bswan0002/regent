/**
 * The stored pull request associations (#792), read by the Fleet and by the refresh. The
 * `pull_requests` table is written only by `PullRequestsModule`'s projector.
 */
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import {
  byRepoAndNumber,
  type PullRequestState,
  type PullRequestView,
  type StoredPullRequest,
} from "./pullRequests.ts";

interface PullRequestRow {
  readonly thread_id: string;
  readonly host: string;
  readonly repo: string;
  readonly number: number;
  readonly state: PullRequestState;
  readonly url: string;
  readonly closed_at: string | null;
}

const storedOf = (row: PullRequestRow): StoredPullRequest => ({
  host: row.host,
  repo: row.repo,
  number: row.number,
  state: row.state,
  url: row.url,
  ...(row.closed_at === null ? {} : { closedAt: row.closed_at }),
});

/** Each Thread's stored pull requests, by Thread id, in repo and number order. */
export const storedPullRequests = (sql: SqlClient.SqlClient, threadIds: ReadonlyArray<string>) =>
  (threadIds.length === 0
    ? Effect.succeed([] as ReadonlyArray<PullRequestRow>)
    : sql<PullRequestRow>`
        SELECT thread_id, host, repo, number, state, url, closed_at FROM pull_requests
        WHERE ${sql.in("thread_id", threadIds)}
      `
  ).pipe(
    Effect.map((rows) => {
      const byThread = new Map<string, Array<StoredPullRequest>>();
      for (const row of rows) {
        const list = byThread.get(row.thread_id) ?? [];
        list.push(storedOf(row));
        byThread.set(row.thread_id, list);
      }
      for (const list of byThread.values()) list.sort(byRepoAndNumber);
      return byThread as ReadonlyMap<string, ReadonlyArray<StoredPullRequest>>;
    }),
  );

/** A Thread's pull requests as its view shows them. */
export const pullRequestViews = (sql: SqlClient.SqlClient, threadId: string) =>
  storedPullRequests(sql, [threadId]).pipe(
    Effect.map((byThread) =>
      (byThread.get(threadId) ?? []).map(({ repo, number, state, url }): PullRequestView => ({
        repo,
        number,
        state,
        url,
      })),
    ),
  );
