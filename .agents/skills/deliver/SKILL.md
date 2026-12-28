---
name: deliver
description: "Take a finished change in this repository through its pull request, two independent reviews and merge, then clean up. Use when a change is ready for review, or a task says to land or deliver it."
---

A task may say to stop at an open pull request. Leave it open too when the change is consequential: it is hard to undo, reaches outside this repository, or decides something the owner has not. Otherwise you land it yourself.

1. **Check.** The tests that your change touches pass, and a bug fix has a test that failed before it. A new or changed end-to-end test passes `scripts/test.sh --repeat 30 NAME`, which runs copies of it side by side, as one green run can hide a race. You used the changed command yourself in a scratch `REGENT_HOME`. If it changes what the TUI draws, look at the pictures of `scripts/shots.sh --against COMMIT`, with the hash you started from: every frame that differs is one you meant to change, and a refactor changes none. CI's `frames` job shows the same to your reviewers. If it touches the Fleet, also run `python3 tests/live.py claude --tools`, which reads an approval there. It needs no account, and CI leaves it out. Commit, push, and open the pull request against the branch you started from. Its body is short: what changes and why, how you verified it, and what could go wrong.

2. **Review.** Start two fresh agents at once, with one axis each. Neither wrote the change or sees the other's findings. Give each the pull request, what was asked for and its axis, and not your own opinion. They change nothing, and prove a finding by running it or say that they only read it.
   - **Correctness**: can it lose, repeat or misattribute a message, leave a process behind, or hurt the user's machine? Try to break it. In the TUI, act on what is hidden, cut off, stale or not drawn yet: type ahead, resize between two keys, use a tiny pane, and change the Threads from another client.
   - **Design & Fit**: does it do what was asked and no more? Are its modules deep, its decisions in one place, its tests at the seam, its words the glossary's? What could be deleted?

   In Regent, that is one `regent_create` with two targets. End your turn, and one wake brings both Replies. Both axes need a finished review: replace a reviewer that failed or was cancelled.

3. **Resolve every finding** with evidence. Reproduce it, then fix it, or say in the pull request why it stays. Fix what takes minutes and list the rest as left open. Then have the reviewer of that axis check the fixes, unless they change only wording.

4. **Check the final commit.** The required `Check` on GitHub covers Linux only. Finish every fix, then run all of `scripts/check.sh` once on a Mac, in a clean worktree at the head of the pull request. It must pass. Put the commit and the result in the pull request. That result stands for that commit: nobody runs it again, and a new commit needs a new run.

5. **Land.** Hand this to `regent_wait` with the full hash of the commit that you ran on the Mac, and end your turn. Outside a Regent Thread, run it in the foreground:

   ```sh
   scripts/land.sh PR COMMIT
   ```

   It waits for `Check`, squash-merges exactly that commit, and prints `merged SHA`. When it also lists open pull requests that change the same files, send the Thread that works on each, found by its branch, one note with the merged commit and those files. Use `steer`, as a queued note waits for the end of its turn. It refuses if the head has moved: go back to step 2 for what is new. When a check fails, read why. A fix is a new commit, so it goes back through steps 3 and 4. After three failures, stop and report.

6. **Clean up** as AGENTS.md says: your processes, your scratch directories and your reviewers. Whoever started you archives your Thread.

7. **Report** on the first line `merged SHA`, `open URL`, or `stuck: why`. Then the pull request, what changed, what you checked, and what was left open.
