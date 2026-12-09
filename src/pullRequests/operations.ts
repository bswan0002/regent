/** The pull requests module's operations that clients call (`engine/Operation.ts`). */
import * as Schema from "effect/Schema";
import { commandOperation } from "../engine/Operation.ts";

/**
 * Refreshes pull requests now (#798), past the cadence and the read cache: with a Thread, its
 * isolated workspace's, which a shared descendant names through its owner; without, every
 * workspace's, or with `project` every one in that project. `regent pr refresh`, the TUI's `R`
 * and its menu, and a Thread's `gh pr` or `git push` send it.
 * It returns once the refresh is queued; the Fleet shows what it finds.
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
  }),
});
