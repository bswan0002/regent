# Regent

Named coding agents that send each other messages. An agent is an inbox and a harness: Claude Code, pi, Codex, OpenCode, or any command. It runs when something is in its inbox, and nothing runs in between.

```console
$ regent new fixer -H claude -m haiku
$ regent send fixer "Why does test/login fail?" --wait
The clock is mocked in setup but not in the retry path...
$ regent attach fixer        # the same session, in Claude Code's own TUI
```

Regent has two ideas:

- A **message** is a request, a note, or the reply to a request. A turn's final text is the reply.
- An agent's own answer waits until the requests it sent have been answered. So an agent can hand work to others and end its turn, and each reply wakes it again.

Workflows are yours to build from shell commands, role files and Markdown skills. Regent ships none.

This is an experiment written in [Blood](https://blood-lang.org). It shares no code, data or commands with the Regent on `main`, and keeps its state in a different place. [docs/evaluation.md](docs/evaluation.md) says how it measures up.

## Install

You need macOS 15 on Apple silicon, or Linux, and Clang 16 or later.

```sh
scripts/install.sh ~/some/dir    # fetches the pinned Blood compiler if you do not have it
```

The result is one program of about 1 MB with no runtime to install. The script stops if `~/some/dir/regent` is a different program. To remove Regent, delete that file and `~/.regent`.

## Try it without a model

```sh
export REGENT_HOME=$(mktemp -d)/store
regent new shout -- tr a-z A-Z            # an agent can be any command
regent send shout "hello" --wait          # HELLO
regent run -- sh -c 'sleep 2; echo built' # runs in the background; the reply goes to your inbox
regent ls; sleep 3; regent inbox
```

## Let agents hand out work

```sh
regent new boss -H claude -a --allowedTools=Bash
regent send boss "Ask a pi agent and a codex agent to each review the last commit. Tell me what they agree on."
regent ls          # boss waits while its two agents run
regent inbox       # the answer, when it is ready
```

Every agent is told its name and the commands it needs. It calls the same `regent` program from its shell tool that you do. There is no plugin or MCP server to install.

An agent acts with the permissions its harness gives it. Regent adds none and asks for none, so a headless agent needs its harness set up to allow the commands it runs, for example with `-a`.

### Sandboxes

An agent in a sandbox can call `regent` only if the sandbox lets it write to `~/.regent`. For Codex:

```sh
regent new boss -H codex -a -c -a 'sandbox_mode="workspace-write"' \
  -a -c -a 'sandbox_workspace_write.writable_roots=["/Users/you/.regent"]'
```

This opens the sandbox. The agents and commands that it starts through Regent run outside it, with the permissions of whoever first woke it. Do it only for an agent that you would trust without a sandbox.

## Build a workflow

| You want | Compose |
| --- | --- |
| Two reviewers, one wake-up | `regent send r1 "..." --join; regent send r2 "..." --join`, then end the turn |
| A wake-up when CI ends | `regent run -- gh pr checks 12 --watch` |
| A worktree for each agent | `regent new fix-12 -w 'git worktree add -q ../fix-12 -b fix-12 && echo ../fix-12'` |
| A reusable kind of agent | a role file, below |
| An agent in a new terminal pane | `rex split -- regent attach fix-12`, or the same with tmux |
| Something done on every event | `tail -n 0 -f ~/.regent/events.jsonl \| while read -r e; do ...; done` |
| A question for you | the agent runs `regent send human "..."`, and you run `regent reply ID "..."` |
| A script as an agent | `regent new triage -- ./triage.sh`; its stdin is the message, and `REGENT_AGENT` and `REGENT_MESSAGE` say which |

A role is a Markdown file in `~/.regent/roles` or a project's `.regent/roles`. Its settings are optional, and its text is the agent's instructions:

```markdown
---
description: Implements one ticket in its own worktree.
harness: claude
model: opus
workspace: git worktree add -q "../$REGENT_NAME" -b "$REGENT_NAME" && echo "../$REGENT_NAME"
---
Open a pull request and answer with its URL.
```

```sh
regent new fix-12 -r worker && regent send fix-12 "Ticket 12"
```

`regent help` lists every command.

## Attach

`regent attach NAME` opens the agent's session in its harness's own TUI, in this terminal. Messages keep arriving in the TUI while you use it, and what you type is not mistaken for an answer to one. When you close it, the agent goes on without a terminal, including a turn you cut off.

- **Claude Code** shows a warning about development channels each time, because the adapter is not on Anthropic's list. Press Enter.
- **Codex and OpenCode** have no adapter yet. Messages wait until you close the TUI.
- `--now` interrupts a running turn, and the TUI takes it over.

## When something goes wrong

- `regent log NAME` shows what an agent's turns did, and `regent show ID` everything about a message.
- An agent whose runner died is `stalled`. Its message starts again with the next `send` to it, or with `regent up`. A message that kills its runner three times fails.
- After a reboot nothing starts by itself. Run `regent up` when you log in.
- An agent runs with the environment of the shell that started the work, such as yours when you ran `send`.

Everything is a JSON file under `~/.regent`, readable by you only. Nothing is ever deleted from it: remove `done/` and `logs/` yourself when they grow.

## License

MIT. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
