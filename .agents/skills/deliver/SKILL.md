---
name: deliver
description: "Take a finished change in this repository through its pull request, two independent reviews and merge, then clean up. Use when a change is ready for review, or a task says to land or deliver it."
---

A task may say to stop at an open pull request. Leave it open too when the change is consequential: it is hard to undo, reaches outside this repository, or decides something the owner has not. Otherwise you land it yourself.

1. **Check.** The tests that your change touches pass, and a bug fix has a test that failed before it. You used the changed command yourself in a scratch `REGENT_HOME`. Commit, push, and open the pull request against the branch you started from. Its body is short: what changes and why, how you verified it, and what could go wrong.

2. **Review.** Start two fresh agents at once, with one axis each. Neither wrote the change or sees the other's findings. Give each the pull request, what was asked for and its axis, and not your own opinion. They change nothing, and prove a finding by running it or say that they only read it.
   - **Correctness**: can it lose, repeat or misattribute a message, leave a process behind, or hurt the user's machine? Try to break it.
   - **Design & Fit**: does it do what was asked and no more? Are its modules deep, its decisions in one place, its tests at the seam, its words the glossary's? What could be deleted?

   In Regent, that is one `regent_create` with two targets. End your turn, and one wake brings both Replies.

3. **Resolve every finding** with evidence. Reproduce it, then fix it, or say in the pull request why it stays. Fix what takes minutes and list the rest as left open. When a fix changes the design, ask the reviewer of that axis to look again.

4. **Check the final commit.** The required `Check` on GitHub covers Linux only. Run all of `scripts/check.sh` once on a Mac, at the exact commit that will land, and put the commit and the result in the pull request. That result stands for that commit: nobody runs it again. A new commit needs a new run, so finish every fix first.

5. **Land.** Hand `scripts/land.sh PR` to `regent_wait`, or `regent run -- scripts/land.sh PR` in a shell, and end your turn. It merges only the commit whose checks passed. When it fails, read why, fix, and run it again. After three failures, stop and report.

6. **Clean up** without being asked.
   - You: stop the processes that you started, by the pids that you recorded, delete your scratch directories, and archive your idle reviewers.
   - Whoever started you, after your report: archive your Thread with `regent archive NAME --if-idle`. That also removes its worktree when nothing would be lost.
   - Keep what explains a failure that is still open, such as a log or a scratch home, and say where it is.

7. **Report** on the first line `merged SHA`, `open URL`, or `stuck: why`. Then the pull request, what changed, what you checked, and what was left open.
