/** The pull requests module's operations that clients call (`engine/Operation.ts`). */
import * as Schema from "effect/Schema";
import { commandOperation } from "../engine/Operation.ts";

/**
 * Refreshes pull requests now (#798), past the cadence and the read cache: with a Thread, its
 * isolated workspace's, which a shared descendant names through its owner, and the pull request the
 * Thread links to (#948); without, every workspace's and link's, or with `project` that project's
 * (#803). A Thread wins over `project`. It returns once the refresh is queued; the Fleet shows what
 * it finds.
 */
export const PULL_REQUESTS_REFRESH = "pull-requests.refresh";

export const PullRequestsRefresh = commandOperation(PULL_REQUESTS_REFRESH, {
  payload: Schema.Struct({
    /** Without a Thread: only the workspaces of this project's Threads, as the TUI shows one. */
    project: Schema.optionalKey(Schema.String),
  }),
  result: Schema.Struct({
    /** The workspaces it refreshes, by their owning Thread; none for a Thread without one. */
    workspaces: Schema.Array(Schema.Struct({ threadId: Schema.String, name: Schema.String })),
    /** The linked pull requests it refreshes, by their Thread. Absent from an older Daemon. */
    links: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({ threadId: Schema.String, name: Schema.String, url: Schema.String }),
      ),
    ),
  }),
});

/**
 * Links a Thread to one pull request by its URL (#948), or with `url` null unlinks it. The Fleet
 * shows the linked pull request in place of its workspace's, read by URL, so linking needs no
 * checkout and writes nothing to GitHub. A link is the Thread's alone: two Threads in one
 * workspace can link different pull requests. It reads the pull request at once.
 */
export const PULL_REQUESTS_LINK = "pull-requests.link";

export const PullRequestsLink = commandOperation(PULL_REQUESTS_LINK, {
  payload: Schema.Struct({
    /** A pull request's URL; a page under it, such as its files, names it too. */
    url: Schema.NullOr(Schema.String),
  }),
  result: Schema.Struct({
    /** The link now, its URL written as the pull request's own page; null once unlinked. */
    link: Schema.NullOr(
      Schema.Struct({ repo: Schema.String, number: Schema.Number, url: Schema.String }),
    ),
    /** Whether the link changed: linking the same pull request again changes nothing. */
    changed: Schema.Boolean,
  }),
});
