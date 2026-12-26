---
name: deliver
description: "Take a finished change in this repository through review to its pull request and, unless told not to, merge it. Use when a change is ready for review, or a task says to land or deliver it."
---

1. **Check.** `scripts/check.sh` passes, and you used the changed command yourself in a scratch `REGENT_HOME`. Commit, push, and open the pull request.

2. **Review.** Ask two reviewers at once, each with one axis, and end your turn. Give each the pull request, what was asked for, and its axis, and not your own opinion of the change.
   - **Correctness**: can it lose, repeat or misattribute a message, leave a process behind, or hurt the user's machine? They try to break it, not only read it.
   - **Fit**: does it do what was asked, and what could be deleted?

   ```sh
   regent new fit-12 -r reviewer && regent send fit-12 "..." --join
   regent new correct-12 -r reviewer && regent send correct-12 "..." --join
   ```

   If another tool started you, use its own way to start two independent reviewers.

3. **Answer every finding**: fixed, or in the pull request with the reason it stays. Reproduce a finding before you fix it. Fix what takes minutes and file the rest.

4. **Land.** Skip this when the task says not to land. CI covers Linux only, so first run `scripts/check.sh` on a Mac at the commit that lands, and put its result in the pull request. Then run `scripts/land.sh PR` as `regent run -- scripts/land.sh PR` and end your turn. It merges only the commit whose checks passed. When it fails, read why, fix, and run it again; after three failures, stop.

5. **Report** on the first line `merged SHA`, `open URL`, or `stuck: why`. Then what changed and what was left open.
