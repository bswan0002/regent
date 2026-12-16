/**
 * Pull requests on a Thread's isolated workspace (#792, #807), or linked to a Thread by URL (#948):
 * what a badge shows, what the Daemon stores of each, and when the sweep reads one again. Pure
 * functions.
 *
 * Ported from t3code at commit 73c1866 (MIT, see THIRD_PARTY_NOTICES.md):
 * - `apps/server/src/orchestration-v2/PullRequestSyncReactor.ts`: the cadence (`isDue` and its
 *   constants: an open pull request each sweep, a quiet one every 5 minutes, a missing one, a
 *   recently closed one and a merged one without a merge time every 15, and none once merged or
 *   closed a day), and `snapshotFieldsEqual`, which decides whether a read changed anything.
 * - `apps/server/src/orchestration-v2/ThreadPullRequestService.ts`: `samePullRequest` and
 *   `pullRequestPredatesThread`.
 */
import * as Schema from "effect/Schema";
import { isApiHost, parsePullRequestUrl } from "./remotes.ts";

/** A pull request's state as the badge shows it: a draft is an open pull request marked draft. */
export const PullRequestState = Schema.Literals(["open", "draft", "merged", "closed"]);
export type PullRequestState = typeof PullRequestState.Type;

/** The state a badge shows for GitHub's: a draft is an open pull request marked draft. */
export const badgeState = (pr: {
  readonly state: "open" | "closed" | "merged";
  readonly isDraft: boolean;
}): PullRequestState => (pr.state === "open" ? (pr.isDraft ? "draft" : "open") : pr.state);

/** What a Thread's view carries for each pull request on its workspace's branches. */
export const PullRequestView = Schema.Struct({
  /** The pull request's repository, as `owner/name`. */
  repo: Schema.String,
  number: Schema.Number,
  state: PullRequestState,
  /** An https pull request URL, checked before it is stored (`isPullRequestUrl`). */
  url: Schema.String,
});
export type PullRequestView = typeof PullRequestView.Type;

/** Whether `url` is an https pull request's URL on a plain host, so a link to it goes nowhere else. */
export const isPullRequestUrl = (url: string): boolean => {
  try {
    const parsed = new URL(url);
    // The URL as written is the URL as parsed, so what is checked is what is linked.
    return (
      parsed.href === url &&
      parsed.protocol === "https:" &&
      isApiHost(parsed.host) &&
      parsed.username === "" &&
      parsed.password === "" &&
      /^\/[\w.-]+\/[\w.-]+\/pull\/\d+$/u.test(parsed.pathname) &&
      parsed.search === "" &&
      parsed.hash === ""
    );
  } catch {
    return false;
  }
};

/** A Thread's link to one pull request by URL (#948): which one, and where it is. */
export interface PullRequestLink {
  readonly host: string;
  /** `owner/name`. */
  readonly repo: string;
  readonly number: number;
  /** The pull request's page, `https://<host>/<owner>/<name>/pull/<number>`. */
  readonly url: string;
}

/**
 * The link a pull request URL names, or undefined when it names none: a page under the pull
 * request, such as its files, links to the pull request itself.
 */
export const linkOf = (value: string): PullRequestLink | undefined => {
  const parsed = parsePullRequestUrl(value);
  if (parsed === null) return undefined;
  const url = `https://${parsed.host}/${parsed.owner}/${parsed.name}/pull/${parsed.number}`;
  if (!isPullRequestUrl(url)) return undefined;
  return { host: parsed.host, repo: `${parsed.owner}/${parsed.name}`, number: parsed.number, url };
};

/**
 * A branch's pull request as the Daemon stores it, one per checkout of an isolated workspace: the
 * snapshot of its last successful read, and the head it was read against (`LastKnownHead`).
 */
export interface StoredPullRequest {
  /** The checkout's path: each checkout's branch has its own pull request. */
  readonly checkout: string;
  readonly host: string;
  /** `owner/name` of the repository the pull request is in. */
  readonly repo: string;
  readonly number: number;
  readonly url: string;
  readonly title: string;
  readonly state: PullRequestState;
  /** When GitHub last changed it, ISO 8601: a quiet one is read less often. */
  readonly updatedAt: string | null;
  readonly closedAt: string | null;
  readonly mergedAt: string | null;
  /** The head the read found it on, so a last-known result is checked before it is reused. */
  readonly upstreamRef: string | null;
  readonly headBranch: string;
  readonly remoteName: string | null;
  readonly headRemoteUrlKey: string | null;
}

/** Repo, then number: the order a Thread's pull requests are shown in. */
export const byRepoAndNumber = (
  a: Pick<StoredPullRequest, "repo" | "number">,
  b: Pick<StoredPullRequest, "repo" | "number">,
) => a.repo.localeCompare(b.repo) || a.number - b.number;

/** What a badge shows of a stored pull request. */
export const viewOf = ({ repo, number, state, url }: StoredPullRequest): PullRequestView => ({
  repo,
  number,
  state,
  url,
});

/** Whether two reads saw the same pull request: repository and number, and URL. */
export const samePullRequest = (
  left: Pick<StoredPullRequest, "host" | "repo" | "number" | "url"> | undefined,
  right: Pick<StoredPullRequest, "host" | "repo" | "number" | "url"> | undefined,
): boolean => {
  if (left === undefined || right === undefined) return left === right;
  return (
    left.host === right.host &&
    left.repo.toLowerCase() === right.repo.toLowerCase() &&
    left.number === right.number &&
    left.url === right.url
  );
};

/**
 * Whether a stored snapshot differs from a fresh one in any field a read reports, as t3code's
 * `snapshotFieldsEqual` decides before it dispatches a sync. The head it was read against counts
 * too: it is what a last-known result is checked against.
 */
export const snapshotsEqual = (
  a: StoredPullRequest | undefined,
  b: StoredPullRequest | undefined,
) =>
  a === undefined || b === undefined
    ? a === b
    : a.checkout === b.checkout &&
      samePullRequest(a, b) &&
      a.title === b.title &&
      a.state === b.state &&
      a.updatedAt === b.updatedAt &&
      a.closedAt === b.closedAt &&
      a.mergedAt === b.mergedAt &&
      a.upstreamRef === b.upstreamRef &&
      a.headBranch === b.headBranch &&
      a.remoteName === b.remoteName &&
      a.headRemoteUrlKey === b.headRemoteUrlKey;

/**
 * Whether a merged or closed pull request was already merged or closed when the Thread was made: a
 * branch name reused by a new workspace must not take its old pull request.
 */
export const pullRequestPredatesThread = (
  pullRequest: Pick<StoredPullRequest, "state" | "closedAt" | "mergedAt">,
  createdAtMs: number,
): boolean => {
  const terminalAt =
    pullRequest.state === "merged"
      ? pullRequest.mergedAt
      : pullRequest.state === "closed"
        ? pullRequest.closedAt
        : null;
  return terminalAt != null && Date.parse(terminalAt) < createdAtMs;
};

const SLOW_SYNC_INTERVAL_MS = 15 * 60 * 1_000;
// One nobody has updated for QUIET_AFTER_MS is read on the quiet cadence instead of each sweep.
const QUIET_AFTER_MS = 30 * 60 * 1_000;
const QUIET_SYNC_INTERVAL_MS = 5 * 60 * 1_000;
// A pull request closed this long ago is rarely reopened, so the sweep stops reading it, as it
// does merged ones. A requested refresh still reads it at once.
const CLOSED_FINAL_AFTER_MS = 24 * 60 * 60 * 1_000;

const isOpen = (state: PullRequestState) => state === "open" || state === "draft";

/**
 * Whether the sweep reads a stored pull request now: t3code's `isDue` for one link, after a
 * requested refresh and a failure's backoff are ruled out by the caller.
 */
export const isDue = (input: {
  readonly snapshot: Pick<StoredPullRequest, "state" | "updatedAt" | "closedAt" | "mergedAt">;
  /** When the host last answered for it, epoch milliseconds; undefined since a restart. */
  readonly lastSyncedAt: number | undefined;
  /** The host answered not found, or cannot be read (no CLI, signed out). */
  readonly missing: boolean;
  readonly now: number;
}): boolean => {
  const { snapshot, now } = input;
  const sinceLastMs =
    input.lastSyncedAt === undefined ? Number.POSITIVE_INFINITY : now - input.lastSyncedAt;
  if (input.missing) return sinceLastMs >= SLOW_SYNC_INTERVAL_MS;
  // Merged snapshots without mergedAt cannot settle; reread slowly until supplied.
  const isFinal =
    snapshot.state === "merged"
      ? snapshot.mergedAt != null
      : snapshot.state === "closed" &&
        now - Date.parse(snapshot.closedAt ?? "") >= CLOSED_FINAL_AFTER_MS;
  if (isFinal) return false;
  if (isOpen(snapshot.state)) {
    const quiet =
      snapshot.updatedAt != null && now - Date.parse(snapshot.updatedAt) >= QUIET_AFTER_MS;
    return !quiet || sinceLastMs >= QUIET_SYNC_INTERVAL_MS;
  }
  return sinceLastMs >= SLOW_SYNC_INTERVAL_MS;
};
