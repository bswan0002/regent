# Commands

Every `regent` command, its arguments, and its options. [glossary.md](glossary.md) defines the terms, and [configuration.md](configuration.md) describes the files that supply defaults.

| Group | Commands |
| --- | --- |
| Setup | [`init`](#regent-init), [`doctor`](#regent-doctor), [`daemon`](#regent-daemon), [`up`](#regent-up), [`upgrade`](#regent-upgrade), [`uninstall`](#regent-uninstall), [`project`](#regent-project), [`roles`](#regent-roles), [`hooks`](#regent-hooks), [`workspace`](#regent-workspace) |
| Threads | [`create`](#regent-create), [`new`](#regent-new), [`set`](#regent-set), [`rename`](#regent-rename), [`stop`](#regent-stop), [`archive`](#regent-archive), [`unarchive`](#regent-unarchive), [`budget`](#regent-budget), [`pr`](#regent-pr) |
| Watching | [`tui`](#regent-tui), [`list`](#regent-list), [`show`](#regent-show), [`peek`](#regent-peek), [`log`](#regent-log), [`history`](#regent-history), [`attach`](#regent-attach), [`detach`](#regent-detach) |
| Messages | [`send`](#regent-send), [`ask`](#regent-ask), [`answer`](#regent-answer), [`requests`](#regent-requests), [`wait`](#regent-wait), [`run`](#regent-run), [`summarize`](#regent-summarize), [`fail`](#regent-fail), [`cancel`](#regent-cancel) |
| Your Inbox | [`inbox`](#regent-inbox), [`approve`](#regent-approve), [`deny`](#regent-deny), [`seen`](#regent-seen), [`read`](#regent-read) |
| Manual Threads | [`next`](#regent-next), [`settle`](#regent-settle) |

## Conventions

### How to name a Thread

`THREAD` accepts four forms:

| Form | Means |
| --- | --- |
| `fixer` | the live Thread `fixer` in the current project, or outside any project if you are outside all of them |
| `site:fixer` | the live Thread `fixer` in the project `site` |
| `:fixer` | the live Thread `fixer` that has no project |
| `thread-12` | that Thread, live or archived |

A name is free again once its Thread is archived, so a script that may run later should keep the id.

### Text and stdin

Where a command takes `TEXT`, use `-` to read it from stdin. Put `--` before text that starts with a dash. For a reason, write `--reason=TEXT`.

### Durations

A duration is a number and a unit: `s`, `m`, `h`, or `d`. Units combine, as in `1h30m`.

### Global options

| Option | Meaning |
| --- | --- |
| `--json` | print JSON. `list --watch`, `peek`, and `wait` print one JSON value on each line. |
| `-h`, `--help` | show the arguments of a command |
| `-v`, `--version` | show the version and build |
| `--wizard` | ask for the arguments one at a time, show the command, and run it if you confirm |
| `--completions SHELL` | print a completion script for `bash`, `zsh`, `fish`, `sh`, `powershell`, or `pwsh` |
| `--log-level LEVEL` | `debug` prints the build on stderr |

### Exit codes

| Code | Meaning |
| --- | --- |
| `0` | The command worked. `wait` also returns `0` for a Request that failed, so read what it prints. |
| `1` | Something failed: Regent refused the command, a file or the system failed, or `doctor` found a problem. `send --wait` and `ask --wait` return it when the Request failed or was cancelled. |
| `2` | Nothing failed, and Regent left something as it was |

Only three commands return `2`:

- `wait --timeout`, when the time ran out
- `archive --if-idle` and `rm`, when a Thread is not idle
- `detach` from an agent or a hook, when it leaves your TUI open

So a script can allow for a busy Thread and still notice a mistake: `regent archive fixer --if-idle || [ $? -eq 2 ]`.

The reason goes to stderr. With `--json`, it goes to stdout as an object with an `error` field. `attach --here` returns the code of the harness.

### Callers

An agent can run the same commands as you, and a command knows which Thread it runs in. A message from an agent's shell comes from that agent.

An agent or a hook can do what you can. For an agent, its harness decides what it may run. To set who does what in a workflow, write it in the [role's](configuration.md) instructions.

These differences remain:

- An agent proves which launch it is. A launch that has ended is refused. A caller that carries only part of an agent's identity acts as an "unidentified agent". It cannot change the installed builds or cancel a Request.
- An agent can cancel a Request that it sent, that it gets the Reply of, or whose Thread it created. A hook can cancel one that it sent. Any of them can cancel a command that `run` started. You can cancel anything.
- What an agent creates counts against `max_live_children` and `max_child_depth`.
- An agent or a hook needs `--force` to close a TUI that you opened or typed in.
- A hook cannot use `budget --reset` or `set --wake-budget`, because the Wake budget is what ends a loop of hooks.
- A hook cannot use `daemon stop`, because the daemon waits for running hooks before it stops.
- A Thread that a hook creates gets a permission mode no broader than that of the Thread whose event ran the hook, unless the hook passes `--permission-mode`.
- Only you can pick a skill with `@` in a Chat. A picked skill starts as if you typed it, also one that its harness keeps agents from starting.

Regent runs the command after `--`, `run`, and `--workspace` outside the harness of the agent that asked, and so outside its sandbox. When an agent or a hook asked, a `regent` that the `--workspace` command runs acts as an unidentified agent.

### Your own commands

`regent NAME` runs a program called `regent-NAME` from your `PATH` when there is no built-in command of that name. It receives the remaining arguments and the terminal, and its exit code becomes Regent's. If a signal ends it, the code is 128 plus the number of the signal.

## Setup

### regent init

    regent init [DIR] [-y] [--no-plugin] [--name NAME] [--harness DRIVER] [--model MODEL] [--permission-mode MODE]

Declares the project in `DIR`, or in the Git repository that you are in, installs the Claude Code plugin, and then runs `doctor`. If Claude Code reads the plugin of another Regent, `init` points it at this one. In a terminal it asks for what you leave out. It keeps a project that already exists at that directory.

| Option | Meaning |
| --- | --- |
| `-y`, `--yes` | ask nothing, and use the defaults |
| `--no-plugin` | leave the Claude Code plugin as it is |
| `--name NAME` | the project's name. Default: the name of the directory |
| `--harness`, `--model`, `--permission-mode` | the project's `[defaults]` |

### regent doctor

    regent doctor [--fix]

Checks the daemon, the harnesses, Rex, the adapters, and Claude Code's trust in each project, and prints a fix beside each problem.

| Option | Meaning |
| --- | --- |
| `--fix` | settle messages that are stuck on their way to an attached TUI. The TUI stays open. |

A delivery is stuck when an idle TUI has not shown it for a minute. **Later messages to that Thread wait behind it.** `regent doctor` names the Thread and the message, and `regent show MESSAGE` says `unknown` if Regent cannot tell whether the harness read it. Regent does not send it again by itself. Choose one:

- `regent detach THREAD` closes the TUI and checks the transcript. The headless Thread then finishes the message and the ones behind it.
- `regent doctor --fix` keeps the TUI open. It sends the message again unless the transcript shows it, so a harness that was only slow can get it twice.

Regent looks for the message in the transcript and in Claude's own queue. If neither shows it, the message can be lost or only late, and nothing tells the two apart. If it was late, the model sees it twice after `--fix` and can do the work twice. Regent records one answer, from the turn that shows the message first. If a second run would do harm, look at the TUI before you use `--fix`.

### regent daemon

    regent daemon status
    regent daemon stop
    regent daemon restart [--downgrade]

`status` prints the process id, the build, and how many Threads there are. It starts the daemon if none is running.

`stop` closes the running harnesses and TUIs, and then the daemon. Requests stay open and continue when the daemon next starts.

`restart` starts the daemon from the build of this command. Running turns continue.

| Option | Meaning |
| --- | --- |
| `--downgrade` | allow an older build to replace a newer one |

### regent up

    regent up

Starts the daemon, which resumes pending work. Any other command does that too.

### regent upgrade

    regent upgrade [REF] [--repo URL] [--keep N] [--no-restart]

Builds the branch, tag, or commit `REF`, makes it the current build, and restarts the daemon. A commit that is still installed needs no build. If the new build cannot start, the previous one becomes current again.

Builds are in `~/.local/share/regent`, unless `XDG_DATA_HOME` or `REGENT_INSTALL_DIR` says otherwise. Its `current` link names the live one. A `regent` on your `PATH` and a Claude Code marketplace that use that link move with each upgrade, and [`doctor`](#regent-doctor) tells you when Claude Code reads the plugin of another build.

| Option | Meaning |
| --- | --- |
| `REF` | default: `main`. Until this version lands there, name another. |
| `--repo URL` | the Git repository to build from |
| `--keep N` | how many builds to keep. Default: `3`. A build in use always stays. |
| `--no-restart` | leave the running daemon as it is |

### regent uninstall

    regent uninstall --yes

Removes the builds that `upgrade` and `scripts/install.sh` made, and leaves those of version 0.12 or earlier. It refuses while one is in use. State and configuration stay.

### regent project

    regent project list
    regent project add [DIR] [--name NAME] [--harness DRIVER] [--model MODEL] [--permission-mode MODE]
    regent project rename OLD NEW
    regent project rm NAME

`add` writes `projects/NAME.toml` and prints its path. Its options are those of [`init`](#regent-init).

`rename` moves the file and every Thread of the project. If you already renamed the file by hand, it moves the Threads that stayed behind.

`rm` renames the file to `NAME.toml.removed`, which Regent does not read. It refuses while the project has live Threads.

### regent roles

    regent roles [--project NAME]

Lists the roles of the current project with the file that each setting comes from. A role with a mistake is listed as disabled, with the reason.

### regent hooks

    regent hooks [--project NAME]
    regent hooks test EVENT THREAD

Lists the hooks that apply. `test` prints the commands that an event would run for a Thread, with the JSON that each would read, and runs nothing. For an event about a Request, an attention item, or a pull request, it uses the Thread's last one.

### regent workspace

    regent workspace rm THREAD [--force]

Removes the directory that an archived Thread left behind. `--force` also discards uncommitted changes.

## Threads

### regent create

    regent create [TASK...] [OPTIONS] [-- COMMAND ARG...]

Starts a Thread from a role and gives it `TASK` as a Request. Without a task the Thread is idle. `-` reads the task from stdin.

`create` returns at once. Its first line has the Thread's name and the Request's id. The next lines say what the Thread runs, where it works, and where its Reply goes.

Several tasks make several Threads, one for each, as a batch. They share the options. The first line of the output is then the batch's id.

These options describe the work:

| Option | Default | Meaning |
| --- | --- | --- |
| `--name NAME` | the role and a number | the Thread's name |
| `-r`, `--role NAME` | the project's `default_role` | the role to start from. Other options override its settings. |
| `--project NAME` | the project that you are in | the Thread's project |
| `--summary TEXT` | | one short line that the Fleet shows in place of the task, cut at 120 characters |
| `--reply TARGET` | the role's `reply` | who receives the Reply: `parent`, `creator`, or `human`, separated by commas. `""` is nobody. |
| `--wake all` or `--wake each` | `all` | for a batch, whether its Replies arrive together or one at a time |
| `--join` | off | hold the Reply until all other Requests from the same turn that also have `--join` have ended |
| `--targets FILE` | | a JSON array with one object for each Thread. `-` reads it from stdin. |

These options describe the Thread, and [`new`](#regent-new) takes them too:

| Option | Default | Meaning |
| --- | --- | --- |
| `-H`, `--harness NAME` | the role's, the parent's, the project's, then `claude` | `claude`, `pi`, `codex`, `opencode`, or `none` |
| `-m`, `--model MODEL` | as for `--harness` | the model, in the harness's own words |
| `-e`, `--effort LEVEL` | as for `--harness` | the effort, in the harness's own words |
| `--permission-mode MODE` | the role's, the parent's, the project's, then `auto` | see [permission modes](configuration.md#permission-modes) |
| `-a`, `--arg ARG` | the role's | one argument for the harness. Repeat it for more. |
| `-i`, `--instructions TEXT` | the role's | the agent's instructions |
| `--wake-budget N` | `wake_budget` | the Thread's [Wake budget](glossary.md#wake-budget) |
| `--parent THREAD` | the calling agent | the Thread's parent. The new Thread joins its project. |
| `--no-parent` | | no parent, even when an agent calls |
| `--isolation shared` or `--isolation isolated` | the role's | whether the Thread gets its own [workspace](glossary.md#workspace) |
| `--branch BRANCH` | the Thread's name | the branch of an isolated workspace |
| `-d`, `--dir DIR` | the parent's or project's | the directory to run in |
| `-w`, `--workspace COMMAND` | the role's | a shell command that makes the directory and prints it on its last line |
| `--attach`, `--no-attach` | the role's | whether to open the TUI now |
| `--here` | | run the TUI in this terminal |
| `--layout NAME` | the role's, then the project's | where the TUI opens |
| `--rex-block ID` | this terminal's | the Rex block that the layout may open beside |

After `--`, a command takes the place of a harness. It runs once for each turn, with the message on stdin. A task goes before `--`: put a task that starts with a dash on stdin, with `-`. Regent refuses a command if `--harness` or the role names a harness other than `exec`. To run a command with such a role, add `--harness exec`.

A Thread that an agent creates in its own project takes the agent's harness, model, effort, and permission mode, unless the role or an option sets them. This includes one with no parent, but not one under another Thread, which starts from the project's defaults. If the agent has no model or effort of its own, the new Thread has none either: it uses the harness's default, not the project's. The model and effort pass on only while both run on the same harness.

An object in `--targets` has a `task`, and any of `name`, `role`, `project`, `summary`, `branch`, `isolation`, `attach`, `parent`, `reply`, and `overrides`. `parent` may be `null` for none, and `reply` is an array. `overrides` holds `harness`, `model`, `effort`, `permission_mode`, and `layout`. The command's options are the defaults.

```json
[
  { "task": "Review the API", "name": "api" },
  { "task": "Review the tests", "overrides": { "harness": "codex" } }
]
```

### regent new

    regent new NAME [OPTIONS] [-- COMMAND ARG...]

Makes an idle Thread called `NAME`. It takes the second table of [`create`](#regent-create)'s options, and `--role` and `--project`.

### regent set

    regent set THREAD [OPTIONS] [-- COMMAND ARG...]

Changes a Thread's settings or its place in the tree. A running harness takes a new setting at once if it can, and otherwise restarts when it is idle.

| Option | Meaning |
| --- | --- |
| `-H`, `--harness NAME` | move the Thread to another harness. It starts a new session. If the new harness cannot start, the Thread goes back. |
| `--brief` | with `--harness`: the old harness first writes a summary for the new one |
| `-m`, `-e`, `--permission-mode`, `-a`, `-i`, `-d`, `--wake-budget` | the same as for [`create`](#regent-create) |
| `--clear-effort` | go back to the harness's own effort |
| `--parent THREAD`, `--no-parent` | move the Thread, with everything below it |
| `--before THREAD`, `--after THREAD` | place it beside a Thread that has the same parent |

### regent rename

    regent rename THREAD NAME

Renames a Thread. The id, the history, and the Requests stay. If an isolated workspace took its branch name from the Thread, the branch is renamed too. The directory keeps its name.

### regent stop

    regent stop THREAD [--reason TEXT]

Interrupts the Thread and everything below it, and cancels the Requests that they serve. The Threads stay live, and take no more work until you send one of them a message.

### regent archive

    regent archive THREAD [--if-idle] [--force]

Stops a Thread and everything below it, takes them out of the Fleet, and frees their names. It removes an isolated workspace if [nothing would be lost](configuration.md#workspaces). Nothing is deleted from the history.

| Option | Meaning |
| --- | --- |
| `--if-idle` | do nothing if a Thread is working, has mail or open Requests, or is about to open a TUI, or if you typed in its TUI in the last 30 minutes |
| `--force` | close a TUI that would otherwise prevent it |

An agent cannot archive an attached Thread without `--force`.

If the Thread is already archived, the command fails. With `--if-idle` it succeeds and changes nothing, so a hook can run it twice. Name the Thread by its id there, because its name stops working once it is archived.

`regent rm` is the same as `regent archive --if-idle`.

### regent unarchive

    regent unarchive THREAD [--parent THREAD | --no-parent]

Brings back an archived Thread, which you name by its id. Regent makes a removed workspace again, on the same branch. Requests that the archive ended stay ended.

### regent budget

    regent budget THREAD [--reset]

Prints what is left of the [Wake budget](glossary.md#wake-budget) and how many messages are held. `--reset` fills it and releases them. A message from you does the same.

### regent pr

    regent pr link THREAD URL
    regent pr unlink THREAD
    regent pr refresh [THREAD] [--project NAME]

The Fleet shows the pull requests of each isolated workspace. `link` shows a different one for a Thread, and `unlink` goes back. `refresh` asks GitHub now, for one Thread, a project, or all of them.

## Watching

### regent tui

    regent tui [--project NAME | --all] [--archived] [--ascii]

Opens the Fleet. Press `?` there for its keys.

| Option | Meaning |
| --- | --- |
| `--project NAME`, `--all` | which projects to show. Default: the one that you are in |
| `--archived` | include archived Threads |
| `--ascii` | draw without symbols that a font may lack |
| `--json` | print one snapshot and exit |

### regent list

    regent list [--project NAME | --all] [--descendants-of THREAD] [--archived] [--watch]

Prints a line for each Thread, in the order of the tree. Outside every project it lists them all. `regent ls` is the same command.

| Option | Meaning |
| --- | --- |
| `--descendants-of THREAD` | only the Threads below this one |
| `--archived` | include archived Threads |
| `--watch` | print the list again each time it changes |

### regent show

    regent show THREAD
    regent show REQUEST

Prints everything about a Thread, with its recent turns, waits, and hooks, or everything about one message. The output is always JSON.

### regent peek

    regent peek THREAD [--once] [--limit N] [--since CURSOR]

Follows a Thread's turns, messages, and tools. The first line has the Thread's state, and its process id if it has one. Times are local. `Ctrl+C` stops it.

| Option | Meaning |
| --- | --- |
| `--once` | print what is there and exit |
| `--limit N` | events to read at a time, from 1 to 128. Default: `64` |
| `--since CURSOR` | start after this event. `--json` prints each event's cursor as `seq`. |

### regent log

    regent log THREAD [-f]
    regent log REQUEST

Prints the end of what the Thread's processes wrote. `-f` follows it. For a Request that [`run`](#regent-run) returned, it prints the command's output.

### regent history

    regent history THREAD [--limit N] [--since CURSOR | --before CURSOR]
    regent history THREAD --native [--before CURSOR] [--branch ID]

Prints one page of a Thread's events as JSON, the latest first unless you give a cursor. Times are in milliseconds since 1970. `--limit` is the same as for [`peek`](#regent-peek). `--native` reads the harness's own session, which also has what was typed in the TUI.

### regent attach

    regent attach THREAD [--here | --layout NAME] [--dry-run] [--rex-block ID] [--focus | --no-focus] [--now] [--idle-wake HOW]

Opens the Thread's session in its harness's own TUI. A Thread that runs a command has none.

| Option | Meaning |
| --- | --- |
| `--here` | use this terminal. The Thread is headless again when you close the TUI. |
| `--layout NAME` | open it with this [layout](configuration.md#layouts) |
| `--dry-run` | print the layout and its input, and open nothing |
| `--rex-block ID` | the Rex block that the layout may open beside. Default: this terminal's |
| `--focus`, `--no-focus` | whether the TUI takes the focus. Default: yes for you, no for an agent |
| `--now` | do not wait for a tool to finish. Interrupt the turn, which the TUI continues. |
| `--idle-wake auto`, `channel`, or `hook` | how a message wakes an idle Claude Code TUI. Default: `auto` |

`auto` uses the channel if the `regent@regent` plugin is installed, enabled, allowed in your managed settings, and the one of this build. Otherwise it uses the hook, which needs none of these. Claude can still decline a channel that is allowed, for example in a profile that is not signed in. Regent then changes to the hook, if Claude's log says so. Regent never repeats a message that the channel may already have delivered, also when Claude restarts the channel. Such a message [blocks the ones behind it](#regent-doctor) until Claude reads it or you recover it. To recover, close the TUI, which gives the message to the headless Thread. Then attach again with the hook:

    regent detach THREAD
    regent attach THREAD --idle-wake hook

### regent detach

    regent detach THREAD [--force]

Closes the TUI. Unfinished work continues headless. It does nothing to a headless Thread. An agent or a hook needs `--force` to close a TUI that you opened or typed in.

## Messages

### regent send

    regent send THREAD TEXT [OPTIONS]

Sends a message and prints its id. If your message does not start a turn at once, a line on stderr says when it is delivered. The default is a note, which wakes the Thread and expects no Reply. Use `human` as the `THREAD` to write to the human's Inbox.

| Option | Meaning |
| --- | --- |
| `--note` | a note, which is the default |
| `--ask` | a Request. Its Reply arrives in your Inbox, or wakes the agent that sent it. |
| `--wait` | a Request. Wait here for the Reply and print it. |
| `--join` | a Request. Hold the Reply until all other Requests from the same turn that also have `--join` have ended. |
| `--mode queue` | deliver after the current turn. This is the default. |
| `--mode steer` | deliver into the current turn |
| `--mode interrupt`, `--now` | stop the current turn and deliver first |
| `--after DURATION` | hold the message this long. An agent can send itself a reminder this way. |

### regent ask

    regent ask TEXT

Asks the calling agent's parent a question, or you if it has no parent. The agent's own Request waits for the answer.

### regent answer

    regent answer REQUEST TEXT

Answers a question. The first answer counts. An agent can also use it to finish a Request that it serves. `regent reply` is the same command.

### regent requests

    regent requests [REQUEST | BATCH] [--mine] [--all]

Lists the open Requests with their age, or one Request or batch. A batch starts with how its Replies arrive and how many of its Requests are open.

| Option | Meaning |
| --- | --- |
| `--mine` | only those that the caller sent |
| `--all` | include those that have ended |

### regent wait

    regent wait REQUEST|BATCH... [--any] [--timeout DURATION]

Waits until every Request has ended and prints each Reply as it arrives. An agent does not need it, because a Reply wakes the agent.

A single Request that succeeds prints only its Reply, so a script can use the output as it is. With several Requests, or when one fails, each Reply starts with the Request, the Thread, and the task.

| Option | Meaning |
| --- | --- |
| `--any` | return after the first one |
| `--timeout DURATION` | give up after this long, and name the Requests that are still open |

### regent run

    regent run [-d DIR] [--join] [--timeout DURATION] -- COMMAND ARG...

Runs a command in the background and prints the id of a Request at once. The Reply holds how the command ended and the end of its output. For an agent, that Reply is what wakes it, for example when CI ends. A command that is running when its host dies is not run again.

| Option | Meaning |
| --- | --- |
| `-d`, `--dir DIR` | the directory to run in |
| `--join` | the same as for [`send`](#regent-send) |
| `--timeout DURATION` | stop the command after this long. Default: `2h` |

`create`'s `--name`, `--summary`, `--parent`, `--no-parent`, and `--project` work here too.

### regent summarize

    regent summarize REQUEST TEXT

Gives a Request the short line that the Fleet shows in place of its text. It is cut at 120 characters. The first summary stays.

### regent fail

    regent fail REASON

Ends the Request that the calling agent serves as failed. It refuses while Requests that the agent sent for it are open.

### regent cancel

    regent cancel REQUEST|BATCH [--reason TEXT]

Cancels a Request and the work that was started for it, or each open Request in a batch. An agent can cancel what it sent, what it receives the Reply of, and the work of a Thread that it created.

## Your Inbox

### regent inbox

    regent inbox [--all]

Prints the mail that you have not read, and what needs you: approvals, questions, and failures. Each comes with its local time, and with the command that resolves it. A Reply names the Request that it answers and says if it failed. A batch that wakes you once is one message, `BATCH.r`. Mail that `inbox` prints is then read. `--all` includes old mail and resolved items.

### regent approve

    regent approve APPROVAL [--session]

Allows a tool call that an agent is waiting to make. `--session` also allows the same kind of call for the rest of the session.

### regent deny

    regent deny APPROVAL [REASON]

Refuses the tool call. The agent receives the reason.

### regent seen

    regent seen ATTENTION...

Marks attention items as seen, so that they stop asking for you. An item resolves by itself when its cause ends.

### regent read

    regent read MESSAGE...

Marks mail as read without printing it.

## Manual Threads

A Thread made with `--harness none` starts nothing by itself. Your own program takes its turns with these two commands.

### regent next

    regent next THREAD [--prompt]

Takes the next turn, and prints its messages as JSON, or nothing if there is none. `--prompt` prints the text that an agent would receive.

### regent settle

    regent settle THREAD [--failed]

Ends the turn. It reads the answer from stdin. `--failed` ends it as failed.
