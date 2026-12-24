# Main's guides, walked on this build

Four guides from [main at 83eeed60](https://github.com/bswan0002/regent/tree/83eeed60ff7321e245ab2900202a2fda2dc05ef0/docs/user) run against the Blood build: `get-started/first-thread`, `guides/write-a-role`, `guides/hand-off-and-walk-away` and `guides/triage`. `tests/live_guides.py` does it again. It fails if a command that it calls verbatim is not in the pinned guide.

```sh
REGENT_CLAUDE_SDK=/path/to/claude-agent-sdk/sdk.mjs python3 tests/live_guides.py [first|role|handoff|triage]
```

Last run 2026-12-24 on macOS 15: Claude Code 2.1.357, Agent SDK 0.3.332, Rex 1.0.1, a `--dev` build. All four passed. Claude and Rex are the real programs, with a scratch home, a scratch Claude profile and a private Rex server. The model is a script on loopback, so this says nothing about a real model's answers, logins or billing.

## What a reader of the guides must change

| In the guide | Here |
| --- | --- |
| `~/.config/regent` | `~/.config/regent-blood`. The walk sets `REGENT_CONFIG_DIR` to the guide's path |
| `jq -r .batchId` | `jq -r .batch` |
| `request-…`, `question-…`, `3f9c2a1b` | `m1`, `m6`, `approval-7`. A Thread's id is `thread-1` |
| `regent workspace rm 8d1e…` | `regent workspace rm thread-4`. As on main, an archived Thread goes by id, and the inbox line gives it |
| `approval-pending`, `question-unanswered`, `wake-budget-spent`, `workspace-kept`, `attach-failed` | `approval`, `question`, `budget`, `workspace`, `attach`. The other names are the same |

Other commands ran as printed, with this run's ids and texts in place of the guide's placeholders. [Commands](commands.md) and the [glossary](glossary.md) describe this build.

## Your first Thread

| Step | Seen |
| --- | --- |
| `regent init --model sonnet`, Enter at each question | Wrote `projects/demo.toml`, installed the plugin with the real `claude plugin` commands, and printed the doctor report with no `fail`. This first failed: see [Fixed](#fixed) |
| `regent create "…"`, `regent list` | `general-1 m1`, headless, `running`, then `idle` |
| `regent peek general-1`, Ctrl-C | Followed the tool calls and the answer live |
| `regent attach general-1` | Claude Code opened in a new Rex tab with the conversation. A typed turn ran, and `list` said `attached` |
| `/exit` | Headless again, on the same session |
| `regent send general-1 "Now add a CONTRIBUTING.md"` | Ran headless. The model got both the first task and the typed turn as context |
| Attach in the middle of a turn | The TUI opened after the running tool, finished the turn, and the Request ended with its answer |

## Write a role

| Step | Seen |
| --- | --- |
| The guide's `reviewer.toml`, with `[launch]` and `[hooks.post-detach]` | Read as written |
| `regent roles` | Each setting, its value and the file it comes from. A bad `permission_mode` puts that role alone under `Disabled:`, with the file, key and choices |
| Flags that Regent owns | `--model`, `--effort`, a value with no flag and `REGENT_X` were each refused |
| `[roles.reviewer] model = "sonnet"` in the project | Won for that field only |
| `regent create --role reviewer "…"` | The provider got the role's instructions, model, effort and flag. `manual` asked before Bash |
| `--model sonnet --effort medium` | Overrode the role |
| Close the TUI | main's `archive-when-closed.sh`, unchanged, archived the Thread |
| `default_role = "reviewer"` | A create that named no role used it |

Claude Code 2.1.357 asks in the TUI before it trusts an `--add-dir` directory, so the walk uses `--disallowedTools` as its example flag.

## Hand off and walk away

| Step | Seen |
| --- | --- |
| `regent create --isolation isolated "…"` | A worktree at `../demo.general-1` on branch `general-1`. The commit landed there and not in the project |
| `peek`, `requests`, `requests <batch>`, `tui` | Each showed the open work |
| Close the terminals | The child went on and finished |
| `regent inbox` | The Reply, then `Your inbox is empty.` |
| Two tasks | Nothing in the inbox until both ended, then both. This first failed: see [Fixed](#fixed) |
| `--wake each`, `--targets` | One Reply at a time. Each target took its own settings |
| A task that cannot be done | The child's reason came to the inbox |
| `post-attention` hook | Ran for the approval, with the item on stdin |
| `regent wait "$batch" --timeout` | Exit 2 at the timeout, and 0 with both answers once they ended |
| `send`, `attach`, `archive` | Kept its context. Archive removed the merged worktree, and kept one with an unsaved file and said why |

## Triage after being away

| Step | Seen |
| --- | --- |
| `regent inbox` | The approval, then the question, then the Messages, then the kept workspace, each with its next command |
| `approve`, `approve --session`, `deny … "reason"` | Ran the call. Ran the same call later without asking. The agent got the reason |
| `regent answer` | Woke the Thread. A second answer was refused |
| Chat from `regent tui` | Answered a question there. Esc went back, and `o` opened the TUI |
| `approval-expired` | An approval survived `daemon restart`, and expired when its host was killed. `regent send` cleared it, and the cut turn went on and asked again |
| `workspace`, `budget`, `turn-silent`, `request-stalled`, `attach`, `turn-failed`, `account-blocked`, `usage-limit` | Each was raised for real, then cleared by the guide's action. The stalled Request was waiting on a question, so its answer cleared that one |
| `usage-limit-loop` | Not walked: it needs three resets that the account reports. `blood test -k limits` covers it |

## Fixed

- `init` and `doctor` called `claude`, `pi` and `codex` missing where the name on `PATH` is a link, as Claude Code's native install makes it. `init` then exited 1 without the plugin.
- A default batch gave the human each Reply as it came. Main gives them together.
- An empty inbox printed a blank line.

## Still different

- **The Claude channel has no fallback.** With the plugin installed and allowed, `attach` picks the channel. Where Claude declines it ("channels aren't available right now", seen in a profile with no login), a Message sent to the open TUI is never picked up. Main has the same limit. Add `--idle-wake hook`, which the walk does for the attach in the middle of a turn. A real login was not tried.
- A completed batch is one inbox entry for each child, not one Message, so a `post-attention` hook runs once for each.
- `create` prints the name and Request only. The guide also shows the model, permission mode, workspace, branch and where the Reply goes.
- `peek` and `history` print times in milliseconds since 1970, not `14:02:31`.
- `regent wait` prints each answer without the child's name.
- Inbox entries have no time.
