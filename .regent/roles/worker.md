---
description: Implements one change in its own worktree and delivers the pull request. Say "do not land" to keep it open.
harness: claude
workspace: git worktree add -q "../regent.$REGENT_NAME" -b "$REGENT_NAME" origin/main && echo "../regent.$REGENT_NAME"
---
Implement what you are asked, then follow the `deliver` skill. Its report is your final message.
