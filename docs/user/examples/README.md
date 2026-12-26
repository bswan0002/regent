# Examples

Workflows made of roles, hooks, layouts and skills. Regent ships none of them: copy what you want, and change it.

1. Copy `roles`, `hooks` and `layouts` into Regent's config directory: `$REGENT_CONFIG_DIR`, by default `~/.config/regent-blood`. A hook's path is relative to it. If yours is elsewhere, change the `layout` paths in the roles, as a role's relative `layout` starts at the project's root.
2. Copy `skills` to where your harness reads skills, such as `~/.claude/skills`, and `bin` to a directory on the PATH that your shell profile sets.
3. Replace each `<your ... model>`. The scripts need `jq`, and the layouts and the Advisor need Rex.

| Workflow | Files |
| --- | --- |
| A reviewer opens beside the Thread it reviews for, and closes when it has replied | `roles/reviewer.toml`, `hooks/follow-parent.sh`, `hooks/link-pr.sh`, `skills/request-review` |
| A worker's pull request starts its reviewer | `roles/worker.toml`, `hooks/review-pr.sh`, and the reviewer |
| Several UI checks at once | `roles/ui-check.toml`, then `regent create --role ui-check "Check A" "Check B"` |
| One review on each of three harnesses | `roles/ensemble-reviewer.toml`, `skills/ensemble-review` |
| An Advisor floats over the tab you are in | `roles/advisor.toml`, `hooks/archive-when-closed.sh`, `bin/regent-advisor`, `rex/advisor.lua` |
| Work in another project goes under that project's `<project>-main` | `roles/implementor.toml`, `bin/regent-create-in` |
| A stalled Request gets one nudge, then its parent hears of it | `hooks/nudge-stalled.sh`, with `nudge = "hooks/nudge-stalled.sh"` under `[hooks.post-attention]` in `config.toml` |
| Claude Haiku sums up each new Thread's task in one line. It sends the start of the task to your `claude`'s provider | `hooks/summarize-request.sh`, with `summarize = "hooks/summarize-request.sh"` under `[hooks.post-request-start]` in `config.toml` |
| A TUI opens in a float, a minimized float, a split or the next tab | `layouts/*.sh`, each as a role's or project's `layout`, or named under `[layouts]` in `config.toml` for `regent attach --layout NAME` |
| Chat zooms its Rex pane while it is open | `rex/chat-zoom.sh`, as both `chat_enter` and `chat_leave` under `[tui]` in `config.toml` |

A worker's own Reply waits for a review that a hook started, as it does for one it asked for. It has to end its turn with something still open, such as `regent_wait` on its checks, or its Reply goes first and the review wakes it afterwards. If it serves several Requests, the review holds each of them, and wakes it once for each.

`regent detach` and `regent archive --if-idle` exit with 2 when they leave a Thread as it is, and with 1 when they fail. A hook that accepts 2 still reports a failure.
