---
name: implement-spec
description: Build a whole ticketed spec in one run, on one integration branch.
---

You have a spec, and the tickets `/to-tickets` split it into. The issue tracker is described in `docs/agents/issue-tracker.md`.

The goal is the whole spec built on one **integration branch**, reviewed, and up as one pull request to `main` that closes the spec and every ticket.

The tickets are not a list of steps. They are a **task graph** with blocking edges, so there is always a **frontier**. Every ticket stays open on GitHub until the final PR, so track each ticket's state yourself: _ready_, _delegated_, or _merged_ (its PR merged into the integration branch). A merged ticket counts as done for the tickets it blocks. The frontier is the ready tickets whose blockers are all merged.

Each ticket goes to a **worker** Thread, which implements it in its own worktree and opens a PR. Keep each worker's task sparse: give it **context pointers** to the spec, its ticket, research notes, and commits, not copies of them.

## Steps

1. Read the spec and tickets, map the task graph, and mark every ticket ready.

2. (optional) If the tickets need exploration (codebase files, external documentation), delegate it first to an `explorer` Thread that saves its notes outside the repo, where every worker can read them. Workers then spend their context on implementation.

3. Create the integration branch from `main` and push it, without checking it out: `git push origin origin/main:refs/heads/<spec-slug>`. Workers build on it and land their PRs into it.

4. Delegate the frontier in one `regent_delegate` call: `role: "worker"`, one target per ticket, `wake: "each"`. Each target's task names its ticket, the spec, and the integration branch, and tells the worker to:
   - reset its worktree onto `origin/<spec-slug>` before starting;
   - implement the ticket with the `implement` skill;
   - open its PR against the integration branch (`gh pr create --base <spec-slug>`) with `Part of #<ticket>` rather than `Closes`, since only the final PR to `main` closes issues;
   - land the PR into the integration branch with the `land` skill, and Reply `merged <sha>` or `stuck: <why>`.

   Mark those tickets delegated, then end your turn: each worker's Reply wakes you.

5. When a worker Replies `merged`, mark its ticket merged and archive the worker with `regent archive --if-idle <name>`; if that exits 2 because the worker is busy, archive it when its next Reply arrives, and if because the human typed in its TUI lately, leave it to them. When a worker Replies `stuck`, delegate its PR to a fresh worker (merge in `origin/<spec-slug>`, land it with the `land` skill, Reply), so its Reply wakes you; the ticket stays delegated until that PR merges.

6. If the merge moved the frontier, delegate it as in step 4. End your turn until every ticket is merged.

7. Delegate the finish to one more worker: reset onto `origin/<spec-slug>`, run the `code-review` skill against `main`, fix everything it raises, open the PR to `main` that closes the spec and every ticket, and Reply with its URL, leaving the PR open.

8. Start a wait on that PR's CI: call `regent_wait` with `command: [".agents/skills/land/land.sh", "--no-merge", "<pr>"]`, then end your turn. Its end wakes you with land.sh's exit code and output, whose codes the `land` skill's table explains: 0 is green. On 1 (red) or 3 (conflict), delegate the fix to a worker that pushes to the PR's branch and Replies, then start the wait again; on 75, a lost wait, or a transient 2, start it again. On anything else, Reply as in step 9 with why its CI is not green.

9. Once the checks are green, Reply with the PR's URL, what each ticket delivered, and what the review fixed. Merging it is your requester's call.

Without Regent (no `regent_delegate`), run the same tasks as implementer subagents, each with a fresh context in its own worktree, landing its own PR.
