# Your first Thread

This walkthrough starts a Claude Code [Thread](../reference/glossary.md#thread), [peeks](../reference/glossary.md#peek) at its work, takes it over in its TUI, and hands it back. It takes about five minutes. Before you start, Claude Code and Rex are installed, and Rex is open.

## 1. Set up a project

A Thread belongs to a [project](../reference/glossary.md#project), which is a directory that Regent knows about. Declare your repository as one:

```sh
cd ~/code/demo
regent init --model sonnet
```

`regent init` writes `~/.config/regent-blood/projects/demo.toml`, installs Regent's plugin for Claude Code if it's missing, and ends with the [`regent doctor`](/get-started/doctor) report. `--model` sets the model new Threads use. Leave it out to use your [harness](../reference/glossary.md#harness)'s own default model. In a terminal, `regent init` asks for anything you didn't pass as a flag. Press Enter to take each default.

Fix any `fail` the report shows before you go on.

## 2. Start a Thread

From inside the project's directory, give Regent a task:

```sh
regent create "Add a README that explains how to run the tests"
```

```text
general-1 m1
  role general: claude, model sonnet, permission mode auto
  workspace /Users/you/code/demo (shared)
  its Reply goes to your inbox
```

The first line is the Thread's name and the id of your [Request](../reference/glossary.md#request). The Thread is already working, and no window opened. When it finishes, its final message comes to your [inbox](../reference/glossary.md#inbox).

## 3. See it in the list

```sh
regent list
```

```text
THREAD  PROJECT  HARNESS  MODE  STATE  REQUEST  INBOX  BUDGET
general-1  demo  claude  headless  running  m1  0  20
```

`MODE` is `headless` or `attached`. `STATE` is `running` while the agent works, then `idle` when it's done and waiting for you.

## 4. Peek at it

```sh
regent peek general-1
```

```text
Following general-1 (thread-1): working, pid 48213. Ctrl-C stops.
2026-12-01 14:02:03 turn human m1 started
2026-12-01 14:02:09 tool toolu_01… m1  Read {"file_path":"/Users/you/code/demo/package.json"}
2026-12-01 14:02:09 tool-end toolu_01… m1  tool complete
2026-12-01 14:02:24 tool toolu_01… m1  Write {"file_path":"/Users/you/code/demo/README.md","content":"# demo\n\n## Running the tests…
2026-12-01 14:02:24 tool-end toolu_01… m1  tool complete
2026-12-01 14:02:31 turn human m1 done I've added README.md with a "Running the tests" section.
…
```

Peek starts with the Thread's recent history, then follows it live. It never changes anything, so leave it open as long as you like. Press Ctrl-C to stop.

## 5. Attach

Take the Thread over in Claude Code itself:

```sh
regent attach general-1
```

A new Rex tab opens with Claude Code and the whole conversation so far. This is the ordinary Claude Code TUI: type to it, run its commands, and approve its tools as usual. `regent list` now shows the Thread as `attached`.

If you [attach](../reference/glossary.md#attach) while the Thread is mid-turn, the TUI opens once the agent's current tool ends, and the TUI finishes the turn.

## 6. Close the TUI

Quit Claude Code as you normally would, for example with `/exit`. The Thread [detaches](../reference/glossary.md#detach): `regent list` shows it `headless` again, with the conversation you just had.

## 7. See it carry on

Send the Thread another task without opening anything:

```sh
regent send general-1 "Now add a CONTRIBUTING.md"
```

`regent peek general-1` shows it working again, [headless](../reference/glossary.md#headless), with everything from both the headless turn and your TUI session in its context. Attach again whenever you want it back on screen.

## Next

- [Threads and modes](/concepts/threads-and-modes) explains what you just saw.
- [Hand off and walk away](/guides/hand-off-and-walk-away) hands a Thread a bigger task.
