---
name: ensemble-review
description: Has Claude Code, Codex, and pi review the same pull request at once, then merges their findings into one report. Use when a missed problem would cost more than three reviews.
---

# Ensemble review

1. Create the reviewers with the `regent_create` tool: role `ensemble-reviewer`, the task "Review pull request <its URL>. Its branch is <branch>; compare it with <base branch>.", `wake` `all`, and these three targets:
   - `{"overrides": {"harness": "claude", "model": "<your Claude model>", "effort": "high"}}`
   - `{"overrides": {"harness": "codex", "model": "<your Codex model>", "effort": "high"}}`
   - `{"overrides": {"harness": "pi", "model": "<your pi model>", "effort": "high"}}`
2. Note which child runs on which harness: the tool's result lists each one. Go on with other work, or end your turn. The three Replies come to you together, as one Message.
3. Merge the Replies into one report, in this order:
   1. **Agreements**: problems that two or more reviewers found.
   2. **Disagreements**: where reviewers contradict each other, read the code yourself and say which is right.
   3. **Single findings**: check each problem that only one reviewer found against the code. It is either the most valuable finding or a mistake. Keep it only if it is real, and list what you dropped.
4. After each problem, name the harness of each reviewer that found it.
