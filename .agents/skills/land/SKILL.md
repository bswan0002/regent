---
name: land
description: "Land your open PR: wait for green CI, squash-merge, and confirm it merged. Use when your PR is open and reviewed, or a task says to land it."
---

You land your own PR: you wait for its checks, fix what goes red, and merge it. Your Reply then carries evidence, never a promise: `merged <sha>`, or `stuck: <why>` with the PR left open. Your requester acts on that line alone. A task that says not to land ("don't land; Reply with the PR") skips this skill: Reply with the PR URL.

`land.sh` beside this file does the waiting and the merging, and is safe to run again at any point, including after a Daemon restart or an attach cuts your turn off. It merges only the head commit whose checks all passed, and keeps the branch for wt to remove with the worktree.

## Steps

1. Note the time: you give up 2 hours from now.

2. Start the wait: call `regent_wait` with `command: [".agents/skills/land/land.sh", "<pr>"]`, then end your turn. Regent runs it and holds your Reply until it ends, then wakes you with a Message carrying land.sh's exit code and the end of its output. Answer any Message that wakes you before then and end that turn too: the wait still holds your Reply. Without Regent (no `regent_wait`), run `LAND_WAIT=540 .agents/skills/land/land.sh <pr>` in the foreground with a Bash timeout of 600000 instead.

3. Act on the exit code, then go back to step 2 unless the code ends the loop:

   | Code | Means | You |
   | --- | --- | --- |
   | 0 | merged; it prints the merge commit | Reply (step 4). |
   | 75 | checks still running, or a `gh` call did not answer in time | Start the wait again. |
   | 1 | red; it names each failed check and its log URL | Read the log (`gh run view <run-id> --log-failed`), fix, commit, push. This is one red round. |
   | 3 | the PR conflicts with its base | `git fetch origin`, merge `origin/<base>` in (`gh pr view <pr> --json baseRefName`), resolve, run the tests the conflict touched, push. |
   | 4 | closed without merging | Reply stuck. |
   | 2 | `gh` failed or refused the merge; it prints `gh`'s reason | If the reason is transient (the head or base moved, a network error), start the wait again. Otherwise Reply stuck with the reason. |
   | none | the wait timed out, was lost, or was cancelled | Start the wait again, unless it was cancelled: then Reply stuck with the cancel's reason. |

   You're stuck, and Reply so, after a 4, an unresolvable 2, a third red round, a conflict you can't resolve with confidence, or 2 hours.

4. Reply. The first line is the evidence: `merged <sha>` with the commit land.sh printed, or `stuck: <why>` naming the exit code, the failed check or conflicting files, and what you tried. Then the PR URL, what changed, and what the ticket left open.
