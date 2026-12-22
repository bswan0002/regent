/**
 * The stored pull requests (#792, #807) and links (#948), read by the Fleet and by the sweep. The
 * `pull_requests` and `pull_request_links` tables are written only by `PullRequestsModule`'s
 * projectors.
 */
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as Schema from "effect/Schema";
import {
  byRepoAndNumber,
  PullRequestState,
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

/** A Thread's link and the linked pull request's last read, as `pull_request_links` holds them. */
export interface LinkRow {
  readonly thread_id: string;
  readonly host: string;
  readonly repo: string;
  readonly number: number;
  readonly url: string;
  readonly title: string | null;
  readonly state: PullRequestState | null;
  readonly updated_at: string | null;
  readonly closed_at: string | null;
  readonly merged_at: string | null;
}

/** What a link's last read found, or undefined before its first. */
export const LinkSnapshotSchema = Schema.Struct({
  title: Schema.String,
  state: PullRequestState,
  updatedAt: Schema.NullOr(Schema.String),
  closedAt: Schema.NullOr(Schema.String),
  mergedAt: Schema.NullOr(Schema.String),
});
export type LinkSnapshot = typeof LinkSnapshotSchema.Type;

export const snapshotOfLink = (row: LinkRow): LinkSnapshot | undefined =>
  row.state === null || row.title === null
    ? undefined
    : {
        title: row.title,
        state: row.state,
        updatedAt: row.updated_at,
        closedAt: row.closed_at,
        mergedAt: row.merged_at,
      };

/** A link with its Thread's name and project, for a refresh to report. */
export type NamedLinkRow = LinkRow & { readonly name: string; readonly project: string | null };

/** The links of the Threads `threadIds` names; without it, every live Thread's, oldest first. */
export const pullRequestLinks = (
  sql: SqlClient.SqlClient,
  threadIds?: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<NamedLinkRow>, SqlError> =>
  threadIds === undefined
    ? sql<NamedLinkRow>`
        SELECT l.*, t.name, t.project FROM pull_request_links l
        JOIN threads t ON t.thread_id = l.thread_id
        WHERE t.archived_at IS NULL
        ORDER BY t.created_at, t.rowid
      `
    : threadIds.length === 0
      ? Effect.succeed([])
      : sql<NamedLinkRow>`
          SELECT l.*, t.name, t.project FROM pull_request_links l
          JOIN threads t ON t.thread_id = l.thread_id
          WHERE ${sql.in("l.thread_id", threadIds)}
        `;

/**
 * A Thread's pull requests as its view shows them: its linked one once read (#948), or else its
 * isolated workspace's, in repo and number order; and the URL it links to, read or not.
 */
export const pullRequestViews = Effect.fn("pullRequests.pullRequestViews")(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
) {
  return (yield* pullRequestsByThread(sql, [threadId]))(threadId);
});

export const pullRequestsByThread = Effect.fn("pullRequests.byThread")(function* (
  sql: SqlClient.SqlClient,
  ids: ReadonlyArray<string>,
) {
  const links = new Map((yield* pullRequestLinks(sql, ids)).map((link) => [link.thread_id, link]));
  const byThread = yield* storedPullRequests(sql, ids);
  return (threadId: string) => {
    const link = links.get(threadId);
    if (link !== undefined) {
      const snapshot = snapshotOfLink(link);
      const pullRequests: ReadonlyArray<PullRequestView> =
        snapshot === undefined
          ? []
          : [{ repo: link.repo, number: link.number, state: snapshot.state, url: link.url }];
      return { pullRequests, link: link.url };
    }

    const pullRequests: ReadonlyArray<PullRequestView> = [
      ...(byThread.get(threadId)?.values() ?? []),
    ]
      .sort(byRepoAndNumber)
      .map(viewOf);
    return { pullRequests, link: undefined };
  };
});
