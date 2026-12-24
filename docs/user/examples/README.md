# Examples

Workflows made of roles, hooks, layouts and skills. Regent ships none of them: copy what you want, and change it.

1. Copy `roles`, `hooks` and `layouts` into Regent's config directory: `$REGENT_CONFIG_DIR`, by default `~/.config/regent-blood`. Paths in a role are relative to it.
2. Copy `skills` to where your harness reads skills, such as `~/.claude/skills`, and `bin` to a directory on the PATH that your shell profile sets.
3. Replace each `<your ... model>`. The scripts need `jq`, and the layouts and the Advisor need Rex.

| Workflow | Files |
| --- | --- |
| A reviewer opens beside the Thread it reviews for, and closes when it has replied | `roles/reviewer.toml`, `hooks/follow-parent.sh`, `hooks/link-pr.sh`, `skills/request-review` |
| A worker's pull request starts its reviewer | `roles/worker.toml`, `hooks/review-pr.sh`, and the reviewer |
| Several UI checks at once | `roles/ui-check.toml`, then `regent create --role ui-check "Check A" "Check B"` |
| One review on each of three harnesses | `roles/ensemble-reviewer.toml`, `skills/ensemble-review` |
| An Advisor floats over the tab you are in | `roles/advisor.toml`, `hooks/archive-when-closed.sh`, `bin/regent-advisor`, `rex/advisor.lua` |

A worker's own Reply waits for a review that a hook started, as it does for one it asked for. It has to end its turn with something still open, such as `regent_wait` on its checks, or its Reply goes first and the review wakes it afterwards.

`regent detach` and `regent archive --if-idle` exit with 2 when they leave a Thread as it is, and with 1 when they fail. A hook that accepts 2 still reports a failure.
