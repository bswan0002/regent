---
name: implement-spec
description: Build a whole ticketed spec on one integration branch through worker Threads. Use when asked to implement a spec that /to-tickets split.
---

You have a spec, and the tickets `/to-tickets` split it into. The issue tracker is described in `docs/agents/issue-tracker.md`.

The goal is the whole spec built on one **integration branch**, reviewed, and up as one pull request to `main` that closes the spec and every ticket.

The tickets are not a list of steps. They are a **task graph** with blocking edges, so there is always a **frontier**: the open tickets whose blockers are all done.

Each ticket goes to a **worker** Thread, which implements it in its own worktree and opens a PR. Keep each worker's task sparse: give it **context pointers** to the spec, its ticket, research notes, and commits, not copies of them.

## Steps

1. Read the spec and tickets, and map the task graph.

2. (optional) If the tickets need exploration (codebase files, external documentation), delegate it first to an `explorer` Thread that saves its notes outside the repo, where every worker can read them. Workers then spend their context on implementation.

3. Create the integration branch from `main` and push it, without checking it out: `git push origin origin/main:refs/heads/<spec-slug>`. Workers build on it, and you merge into it through `gh`.

4. Delegate the frontier in one `regent_delegate` call: `role: "worker"`, one target per ticket, `wake: "each"`. Each target's task names its ticket, the spec, and the integration branch, and tells the worker to:
   - reset its worktree onto `origin/<spec-slug>` before starting;
   - implement the ticket with the `implement` skill;
   - open its PR against the integration branch (`gh pr create --base <spec-slug>`) with `Part of #<ticket>` rather than `Closes`, since only the final PR to `main` closes issues;
   - merge `origin/<spec-slug>` into its branch, and get CI green, before it replies.

   Then end your turn: each worker's Reply wakes you.

5. When a worker replies, merge its PR into the integration branch (`gh pr merge <n> --squash`) and archive the worker (`regent archive <name>`). A conflict or red CI goes back to that worker with `regent_send`.

6. If the merge moved the frontier, delegate the newly ready tickets as in step 4. End your turn until every ticket is merged.

7. Delegate the finish to one more worker: reset onto `origin/<spec-slug>`, run the `code-review` skill against `main`, fix everything it raises, and open the PR to `main` that closes the spec and every ticket.

8. Reply with that PR's URL, what each ticket delivered, and what the review fixed. Merging it is your requester's call.

Without Regent (no `regent_delegate`), run the same tasks as implementer subagents, each with a fresh context in its own worktree, and merge into the integration branch yourself.
