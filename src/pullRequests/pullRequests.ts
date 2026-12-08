/**
 * Pull requests on a Thread's isolated workspace (#792): what the Daemon learns from GitHub, how it
 * matches a pull request to a workspace, and what counts as a change worth telling the Fleet. Pure
 * functions, so the matching and the change filter are tested without a Daemon or a `gh`.
 *
 * Prior art: t3code matches a pull request to a Thread by its verified head repository and head
 * ref (`GitManager.ts`, branch identity and PR selection, commit 73c1866), and compares a fresh
 * read with the stored one before it dispatches (`ThreadPullRequestService.ts:403-410`,
 * `samePullRequest`). regent follows both.
 */
import * as Schema from "effect/Schema";

/** A pull request's state as the badge shows it: a draft is an open pull request marked draft. */
export const PullRequestState = Schema.Literals(["open", "draft", "merged", "closed"]);
export type PullRequestState = typeof PullRequestState.Type;

/** What a Thread's view carries for each pull request on its workspace's branch. */
export const PullRequestView = Schema.Struct({
  /** The base repository on GitHub, as `owner/name`. */
  repo: Schema.String,
  number: Schema.Number,
  state: PullRequestState,
  /** An https github.com pull request URL, checked before it is stored (`isPullRequestUrl`). */
  url: Schema.String,
});
export type PullRequestView = typeof PullRequestView.Type;

/** A GitHub repository: its host and `owner/name`. */
export interface RepoId {
  readonly host: string;
  readonly repo: string;
}

/** Only github.com for now: the badge's link is checked to be a github.com pull request. */
const GITHUB_HOST = "github.com";

/**
 * The GitHub repository a remote URL names, or undefined for one on another host or in another
 * form. Takes `https://github.com/o/r(.git)`, `git@github.com:o/r(.git)`, and
 * `ssh://git@github.com/o/r(.git)`.
 */
export const repoOfRemote = (url: string): RepoId | undefined => {
  const trimmed = url.trim();
  const match =
    /^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/(?:[^@/]+@)?|git@)([^/:]+)(?::\d+)?[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/u.exec(
      trimmed,
    );
  if (match === null) return undefined;
  const host = match[1]!.toLowerCase();
  if (host !== GITHUB_HOST) return undefined;
  return { host, repo: `${match[2]}/${match[3]}` };
};

/** Whether `url` is an https github.com pull request's URL, so a link to it goes nowhere else. */
export const isPullRequestUrl = (url: string): boolean => {
  try {
    const parsed = new URL(url);
    // The URL as written is the URL as parsed, so what is checked is what is linked.
    return (
      parsed.href === url &&
      parsed.protocol === "https:" &&
      parsed.hostname === GITHUB_HOST &&
      parsed.port === "" &&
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

/** A pull request as GitHub's REST API returns it, the fields regent reads. */
export const GitHubPull = Schema.Struct({
  number: Schema.Number,
  html_url: Schema.String,
  state: Schema.String,
  draft: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  merged_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** When it was closed or merged, ISO 8601: a closed one is watched for a day (#798). */
  closed_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** When anyone last changed it, ISO 8601: a quiet one is read less often (#798). */
  updated_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
  head: Schema.Struct({
    ref: Schema.String,
    /** Null once a fork's repository is deleted. */
    repo: Schema.NullOr(Schema.Struct({ full_name: Schema.String })),
  }),
  base: Schema.Struct({ repo: Schema.Struct({ full_name: Schema.String }) }),
});
export type GitHubPull = typeof GitHubPull.Type;

const stateOf = (pull: GitHubPull): PullRequestState =>
  pull.state === "open"
    ? pull.draft === true
      ? "draft"
      : "open"
    : pull.merged_at != null
      ? "merged"
      : "closed";

/** Whether the state is final for a badge: a merged pull request never opens again. */
const isOpenState = (state: PullRequestState) => state === "open" || state === "draft";

const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * A checkout's verified identity: the base repository its pull requests target, and the head
 * repository and ref its branch is pushed to.
 */
export interface HeadIdentity {
  readonly base: RepoId;
  readonly headRepo: string;
  readonly headRef: string;
}

/** The pull requests among `open` whose head is the checkout's verified head. */
export const matchesOf = (
  identity: HeadIdentity,
  open: ReadonlyArray<GitHubPull>,
): ReadonlyArray<GitHubPull> =>
  open.filter(
    (pull) =>
      pull.head.repo !== null &&
      sameName(pull.head.repo.full_name, identity.headRepo) &&
      pull.head.ref === identity.headRef &&
      sameName(pull.base.repo.full_name, identity.base.repo),
  );

/** A stored association: a Thread's workspace and one pull request, with its last-known state. */
export interface StoredPullRequest extends PullRequestView {
  readonly host: string;
  /** When a closed one was closed, ISO 8601, for the cadence (#798); absent while open. */
  readonly closedAt?: string | null;
}

const viewOf = (base: RepoId, pull: GitHubPull): StoredPullRequest | undefined => {
  if (!isPullRequestUrl(pull.html_url)) return undefined;
  const state = stateOf(pull);
  return {
    host: base.host,
    repo: pull.base.repo.full_name,
    number: pull.number,
    state,
    url: pull.html_url,
    ...(state === "closed" && pull.closed_at != null ? { closedAt: pull.closed_at } : {}),
  };
};

/** A repository's key: host and lower-cased `owner/name`, as GitHub compares them. */
export const repoKey = (base: RepoId) => `${base.host}/${base.repo.toLowerCase()}`;

/** A pull request's key: its repository's, then `#N`. */
export const keyOf = (pull: Pick<StoredPullRequest, "host" | "repo" | "number">) =>
  `${repoKey(pull)}#${pull.number}`;

/** Repo, then number: the order a Thread's pull requests are stored and shown in. */
export const byRepoAndNumber = (a: StoredPullRequest, b: StoredPullRequest) =>
  a.repo.localeCompare(b.repo) || a.number - b.number;

/**
 * Whether two sets differ in what a badge or the detail shows (state, number, URL), the only
 * changes the Daemon records and so the only ones it sends the Fleet.
 */
export const semanticallyEqual = (
  a: ReadonlyArray<StoredPullRequest>,
  b: ReadonlyArray<StoredPullRequest>,
): boolean => {
  const encode = (pulls: ReadonlyArray<StoredPullRequest>) =>
    JSON.stringify(
      [...pulls].sort(byRepoAndNumber).map((pull) => [keyOf(pull), pull.state, pull.url] as const),
    );
  return encode(a) === encode(b);
};

/** What one GitHub read gave: its value, or why it failed. A failure keeps what is stored. */
export type ReadResult<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly reason: string };

type OpenLists = (base: RepoId) => ReadResult<ReadonlyArray<GitHubPull>> | undefined;

/**
 * Where a stored open pull request stands in its base repository's open list: `listed` with the
 * list's entry, `missing` from a list that was read, or `unknown` when the list was not read.
 */
const inList = (
  stored: StoredPullRequest,
  openLists: OpenLists,
):
  | { readonly kind: "listed"; readonly pull: GitHubPull }
  | { readonly kind: "missing" }
  | { readonly kind: "failed" } => {
  const list = openLists({ host: stored.host, repo: stored.repo });
  if (list === undefined) return { kind: "missing" };
  if (!list.ok) return { kind: "failed" };
  const pull = list.value.find(
    (each) => each.number === stored.number && sameName(each.base.repo.full_name, stored.repo),
  );
  return pull === undefined ? { kind: "missing" } : { kind: "listed", pull };
};

/**
 * The stored pull requests to recheck by number: open ones that a list read without them, or
 * whose list was not read. One whose list failed keeps its last-known state, so it is not read.
 */
export const toRecheck = (
  stored: ReadonlyArray<StoredPullRequest>,
  openLists: OpenLists,
): ReadonlyArray<StoredPullRequest> =>
  stored.filter((pull) => isOpenState(pull.state) && inList(pull, openLists).kind === "missing");

/**
 * Whether the workspace's verified identities for `base` all name another head than `pull`'s. With
 * none verified for `base`, nothing contradicts it.
 */
const contradicted = (
  pull: GitHubPull,
  base: RepoId,
  identities: ReadonlyArray<HeadIdentity>,
): boolean => {
  const forBase = identities.filter((identity) => repoKey(identity.base) === repoKey(base));
  return (
    forBase.length > 0 && forBase.every((identity) => matchesOf(identity, [pull]).length === 0)
  );
};

/**
 * A workspace's pull requests after one refresh, from what was stored and what GitHub said.
 *
 * - A checkout whose head matches an open pull request in its base repository's open list gets it.
 * - A stored open pull request still in its list takes the list's state; one missing from it is
 *   rechecked by number (`rechecked`), so a merge or close shows. One whose list or recheck
 *   failed keeps its last-known state, as does a stored merged or closed one: a reopen shows in
 *   the list. One a successful read shows on another head than the verified one is dropped.
 */
export const refreshed = (input: {
  readonly stored: ReadonlyArray<StoredPullRequest>;
  readonly identities: ReadonlyArray<HeadIdentity>;
  readonly openLists: OpenLists;
  readonly rechecked: (pull: StoredPullRequest) => ReadResult<GitHubPull> | undefined;
}): ReadonlyArray<StoredPullRequest> => {
  const found = new Map<string, StoredPullRequest>();
  for (const identity of input.identities) {
    const list = input.openLists(identity.base);
    if (list === undefined || !list.ok) continue;
    for (const pull of matchesOf(identity, list.value)) {
      const view = viewOf(identity.base, pull);
      if (view !== undefined) found.set(keyOf(view), view);
    }
  }
  for (const stored of input.stored) {
    const key = keyOf(stored);
    if (found.has(key)) continue;
    if (!isOpenState(stored.state)) {
      found.set(key, stored);
      continue;
    }
    const base = { host: stored.host, repo: stored.repo };
    const place = inList(stored, input.openLists);
    const again = place.kind === "missing" ? input.rechecked(stored) : undefined;
    const fresh =
      place.kind === "listed"
        ? place.pull
        : again !== undefined && again.ok
          ? again.value
          : undefined;
    // A read that verifies the workspace's head elsewhere retires the association.
    if (fresh !== undefined && contradicted(fresh, base, input.identities)) continue;
    found.set(key, (fresh === undefined ? undefined : viewOf(base, fresh)) ?? stored);
  }
  return [...found.values()].sort(byRepoAndNumber);
};

/**
 * The adaptive cadence (#798), after t3code's `PullRequestSyncReactor.ts` (commit 73c1866,
 * lines 46-56 and `isDue` at 460-485): an open pull request someone changed in the last
 * `QUIET_AFTER_MS` is read each minute, a quiet one every five; a closed one every fifteen for a
 * day in case it reopens, then no more; a merged one never. A Thread's turn end, its `gh pr` or
 * `git push`, and a manual refresh read at once, whatever the cadence says.
 *
 * Deviation: regent reads a base repository's open list, not each pull request, so the cadence is
 * the repository's: the shortest interval any of its watched pull requests asks for. A workspace
 * on the repository with no pull request there yet asks for `DISCOVERY_INTERVAL_MS`, so one opened
 * outside an agent's turn still shows; t3code learns of new pull requests from commands only.
 */
export const ACTIVE_INTERVAL_MS = 60 * 1000;
const QUIET_AFTER_MS = 30 * 60 * 1000;
export const QUIET_INTERVAL_MS = 5 * 60 * 1000;
export const CLOSED_INTERVAL_MS = 15 * 60 * 1000;
const CLOSED_FINAL_AFTER_MS = 24 * 60 * 60 * 1000;
export const DISCOVERY_INTERVAL_MS = 5 * 60 * 1000;

/** What a watched pull request asks of its repository's cadence. */
export const intervalOf = (
  pull: StoredPullRequest,
  /** When GitHub says it last changed, epoch milliseconds, if a read has said. */
  updatedAt: number | undefined,
  now: number,
): number | undefined => {
  switch (pull.state) {
    case "open":
    case "draft":
      // Unknown, as after a restart, counts as recent until a read says otherwise.
      return updatedAt !== undefined && now - updatedAt >= QUIET_AFTER_MS
        ? QUIET_INTERVAL_MS
        : ACTIVE_INTERVAL_MS;
    case "closed": {
      // Without a close time it is old enough to stop; the migration gave every closed one a time.
      const closedAt = pull.closedAt == null ? Number.NaN : Date.parse(pull.closedAt);
      return now - closedAt < CLOSED_FINAL_AFTER_MS ? CLOSED_INTERVAL_MS : undefined;
    }
    case "merged":
      return undefined;
  }
};

/**
 * Whether a repository is due a read: it has an interval, from its pull requests or a workspace
 * still waiting for one, and that long has passed since its last read.
 */
export const isDue = (input: {
  readonly intervals: ReadonlyArray<number | undefined>;
  readonly lastReadAt: number | undefined;
  readonly now: number;
}): boolean => {
  const asked = input.intervals.filter((each): each is number => each !== undefined);
  if (asked.length === 0) return false;
  return input.lastReadAt === undefined || input.now - input.lastReadAt >= Math.min(...asked);
};

/** The shell tools whose input is a command line: Claude's, pi's, and Codex's. */
const SHELL_TOOLS = new Set(["bash", "command", "shell", "exec_command"]);

/**
 * `gh pr …` or `git push` where a shell starts a command: at the start, after a separator, or
 * after a quote or a JSON-escaped newline, as a tool's input carries a command in JSON or Codex's
 * `sh -lc '…'`. After
 * t3code's `PUSH_COMMAND` (`PullRequestSyncReactor.ts:77-81`).
 */
const PULL_REQUEST_COMMAND =
  /(?:^|[\s;&|({`"']|\\n)(?:[\w./-]*\/)?(?:gh\s+pr|git(?:\s+-[cC]\s+\S+)*\s+push)(?=$|[\s;&|)`"'\\])/u;

/**
 * Whether a tool call ran a command that can open, change, or close a pull request (#798), from
 * its tool's name and the summary of its input a driver reports.
 */
export const ranPullRequestCommand = (tool: string, summary: string): boolean =>
  SHELL_TOOLS.has(tool.toLowerCase()) && PULL_REQUEST_COMMAND.test(summary);
