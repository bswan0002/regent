# Config files

Regent reads TOML files from its config directory, `~/.config/regent`. It reads them on every use, so an edit takes effect on the next command. An unknown key is an error.

| File                                          | What it holds                       | What a mistake in it stops             |
| --------------------------------------------- | ----------------------------------- | -------------------------------------- |
| [`config.toml`](#config-toml)                 | Settings for the whole fleet        | Every Thread command, until you fix it |
| [`projects/<name>.toml`](#projects-name-toml) | One [project](glossary.md#project)  | That project only                      |
| [`roles/<name>.toml`](#roles-name-toml)       | One global [role](glossary.md#role) | That role only                         |
| [`.regent.toml`](#regent-toml)                | A repository's workspace defaults   | Isolated Threads in that project only  |

Each error names the file, the key, and the problem. Every file is optional.

A [Thread outside any project](../concepts/projects-and-workspaces.md#threads-outside-any-project) reads only `config.toml` and the global role files. With no project's `[defaults]`, give it a model with `--model` or a role's `model`. A role's `layout` there must be absolute, start with `~/`, or name a [named layout](#named-layouts), since no project root anchors a relative path. Its [children](glossary.md#child) are always `shared`.

## `config.toml`

| Key                                | Default                  | What it sets                                                                                                                                            |
| ---------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wake_budget`                      | `20`                     | How many times other Threads' Messages can wake a Thread before you next speak to it                                                                    |
| `headless_idle_timeout_seconds`    | `120`                    | How long a [headless](glossary.md#headless) Thread's [harness](glossary.md#harness) process stays running after a turn. `0` stops it when the turn ends |
| `max_child_depth`                  | `4`                      | How many levels of children can sit below a Thread with no [parent](glossary.md#parent)                                                                 |
| `max_live_children`                | `8`                      | How many children that aren't archived one Thread can have                                                                                              |
| `question_attention_after_seconds` | `600`                    | How long a [question](glossary.md#question) waits for an answer before it becomes an [attention item](glossary.md#attention-item)                       |
| `request_attention_after_seconds`  | `1800`                   | How long a Request stays open before it becomes an attention item, if the Thread serving it is idle                                                     |
| `turn_silent_after_seconds`        | `300`                    | How long a turn Regent runs can go without a sign of its harness working before it becomes an attention item                                            |
| `turn_silent_tool_after_seconds`   | `1800`                   | The same, while a tool runs                                                                                                                             |
| `resume_after_usage_limit`         | `true`                   | Whether a Thread cut off by its account's usage limit continues by itself once the limit resets                                                         |
| `usage_limit_fallback_seconds`     | `1800`                   | How long an account waits at its usage limit when its harness gives no reset time. It grows if the limit holds                                          |
| `[tui]`                            | [chat](glossary.md#chat) | How Enter and clicks open a Thread, whether keys are hinted, commands to run when chat opens and closes, your editor, and colours. See [TUI](#tui)      |
| `[layouts]`                        | none                     | Named layouts, which `regent attach --layout` and a role's `layout` name. See [Named layouts](#named-layouts)                                           |

The two child limits apply to what agents create only. What you create isn't limited.

```toml
wake_budget = 10
```

### `[tui]` {#tui}

`open` sets what Enter does on a Thread or its inbox item. Choose `"chat"` (the default) or `"attach"` for its native TUI. `click` follows `open` unless you set it separately. It also accepts `"select"` to move the selection without opening anything. `hints = false` takes the reminders of keys, such as `ctrl+p commands`, off every screen.

```toml
[tui]
open = "chat"
click = "select"
hints = true
```

[Settings in the TUI](../guides/watch-the-fleet.md#change-a-setting) changes these three keys for you. It leaves the rest of the file, its comments and a symlink as they are.

If you edit `config.toml` while the TUI is open and the file becomes invalid, Enter and clicks open chat with a warning. Both chat commands stay off until you fix the file.

#### Run a command on entering or leaving chat

`chat_enter` and `chat_leave` are optional local commands. Each takes an executable script path or a list of a program and its arguments. Relative script paths start in the config directory. Only your own TUI runs these commands. They're skipped in an agent's shell.

Each command receives one line of JSON on standard input. For example, entering from a Rex pane might send this line.

```json
{
  "version": 1,
  "event": "enter",
  "origin": { "block": "block:7" },
  "project": { "name": "demo" },
  "thread": { "id": "thread-12", "name": "editor" },
  "state": null
}
```

In Rex, the command's `REX_BLOCK` is the origin block. Outside Rex, `origin` is `null` and `REX_BLOCK` is unset. A Thread outside a project gets `project: null`. On exit, `event` is `"leave"`. Its `state` is what that visit's successful enter command printed, trimmed, or `null` if empty. Nothing is saved to disk.

Commands run in order while you chat. Keep them short. Each gets two seconds and up to 4 KiB per output stream. A failure leaves chat usable. If commands pile up, the TUI skips new pairs and tells you. A forced exit can prevent cleanup.

For example, to zoom a Rex pane and undo just that visit's zoom, save this script as `~/.config/regent/chat-zoom.sh` and make it executable. It runs one Lua script with `rex do` and leaves an existing zoom alone.

```toml
[tui]
chat_enter = "chat-zoom.sh"
chat_leave = "chat-zoom.sh"
```

<<< @/examples/rex/chat-zoom.sh{sh}

#### Choose your editor {#tui-editor}

`editor` is what the TUI [opens config files](../guides/watch-the-fleet.md#edit-a-config-file) with. Without it, Regent uses `VISUAL`, then `EDITOR`, then `vi`.

```toml
[tui]
editor = "code --reuse-window"
```

Write a command with its arguments, quoted as in a shell, or a list such as `["code", "--reuse-window"]`. No shell runs it, so `$HOME` and `*` stay as written. A relative path with a `/` starts in the config directory.

Regent adds `--wait` to VS Code, VSCodium, Cursor, Windsurf, Zed, Sublime Text and TextMate when you edit a file, so it can check the file once you close it. The TUI stays usable meanwhile. Any other editor has the terminal until it exits.

Only `config.toml` can set this. A project file or a repository's `.regent.toml` can't.

#### Choose colours {#tui-colors}

The TUI uses your terminal's own colours. To replace some of them, set any of these keys to `#` and six hex digits. A key you leave out keeps its terminal colour, except that `speaker` fills in for `human` and `agent`. Other text, the background, and the success, warning and error colours always come from the terminal.

| Key         | Colours                                                                         |
| ----------- | ------------------------------------------------------------------------------- |
| `accent`    | Navigation: tabs, the keys in hints, the selection bar and marks for what's new |
| `human`     | In chat, the label and bar of `You` and `Prompt`                                |
| `agent`     | In chat, the label and bar of another Thread's Messages                         |
| `speaker`   | Both of those, for whichever of `human` and `agent` you leave out               |
| `heading`   | Headings in chat                                                                |
| `code`      | Inline code in chat                                                             |
| `link`      | Links in chat, which are also underlined                                        |
| `list`      | Accepted, but has no effect yet                                                |
| `info`      | Status: waiting, running, unread and questions                                  |
| `muted`     | Tool calls, times, hints, borders and other detail                              |
| `selection` | The background of the selected row or text                                      |
| `hover`     | The background under the pointer                                                |

What you type in a harness's own TUI shows as `You` when Regent can tell a person sent it. In Claude Code and Codex that's all you type. In pi it's what starts a turn, not what you add while one runs. Anything else, and everything in OpenCode, shows as `Prompt`. A `Prompt` takes `human` even if an agent or a [hook](glossary.md#hook) sent it. The Thread's own replies and Regent's notices take neither colour.

For example, for a dark terminal:

```toml
[tui.colors]
human = "#9cdcfe"
agent = "#dcdcaa"
heading = "#ffffff"
code = "#ce9178"
link = "#9cdcfe"
selection = "#3a3d41"
```

Changes apply the next time you open the TUI.

### `[hooks]`

A [hook](../concepts/hooks.md) is a command Regent runs when something happens to a Thread. A `[hooks]` table here runs for every Thread; a project file and a role can have one too (see [Where hooks come from](#where-hooks-come-from)). Each key is an event:

| Event                | Runs                                                                                        | Extra field in the input |
| -------------------- | ------------------------------------------------------------------------------------------- | ------------------------ |
| `pre-start`          | before a new Thread's first turn, which waits for it                                        | none                     |
| `post-create`        | after a Thread is created                                                                   | none                     |
| `post-archive`       | after a Thread is archived                                                                  | none                     |
| `post-request-start` | after a Request is sent to the Thread                                                       | `request`                |
| `post-request-end`   | after a Request the Thread serves ends                                                      | `request`                |
| `post-pr-change`     | after a pull request is found on the branch of the Thread's own workspace, or changes state | `pullRequest`            |
| `post-attention`     | after an attention item opens, for its Thread if any                                        | `attention`, `request`   |
| `post-attach`        | after the Thread's TUI starts                                                               | `attach`                 |
| `post-detach`        | after the Thread's TUI closes, and it is headless again                                     | `attach`                 |
| `post-parent-attach` | after its parent's TUI starts, for each of its children                                     | `attach` (the parent's)  |
| `post-parent-detach` | after its parent's TUI closes, for each of its children                                     | `attach` (the parent's)  |

Each event takes an array of arguments, a script path (absolute, `~/`, or relative to the config directory), or a table of named commands, which run in order:

```toml
[hooks]
post-create = ["~/bin/announce-thread"]
post-archive = "hooks/cleanup.sh"

[hooks.post-attention]
notify = ["terminal-notifier", "-title", "regent", "-message", "A Thread needs you"]
log = "hooks/log-attention.sh"
```

A [hook](glossary.md#hook) reads one line of JSON on stdin, and runs in the Thread's workspace, or its project's root once the workspace is gone. `regent hooks test <event> <thread>` prints the exact input. A `post-detach` hook, abridged:

```json
{
  "version": 1,
  "event": "post-detach",
  "hook": "archive",
  "thread": { "id": "thread-9", "name": "advisor-1" },
  "parent": null,
  "attach": { "requestedBy": "human", "origin": "block:…", "block": "block:…", "detachedBy": null },
  "depth": 0
}
```

| Field              | What it holds                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `event`, `hook`    | The event, and this hook's name                                                                                                                                                                                                                                                                                                                                                   |
| `thread`, `parent` | The Thread and its parent, as `regent show` gives them, or `null`                                                                                                                                                                                                                                                                                                          |
| `request`          | The Request, as `regent requests <id> --json` lists it. For `post-request-start` and `post-request-end`, and for `post-attention` when the item is about a Request                                                                                                                                                                                                                |
| `attention`        | The item, as `regent inbox --json` lists it under `items`                                                                                                                                                                                                                                                                                                                               |
| `attach`           | Who asked (`requestedBy`), the block it was asked from (`origin`), and the TUI's block (`block`). After a [detach](glossary.md#detach), `detachedBy` is who asked to close the TUI, with `regent detach` or `regent archive`, `daemon` when a workspace that couldn't be made archived the Thread or Rex reported the TUI's block closed, or `null` when the TUI closed by itself |
| `pullRequest`      | The pull request: its `repo`, `number`, `url`, `title`, `state` (`open`, `draft`, `merged`, or `closed`), `headBranch`, and `baseBranch`, and its `previousState`, or `null` when Regent first sees it on the branch                                                                                                                                                              |
| `depth`            | How many hooks led to this event                                                                                                                                                                                                                                                                                                                                                  |

What to expect, beyond what [hooks](../concepts/hooks.md) explains:

- A `post-` hook runs after its event, in the background. Hooks for one Thread run one at a time, in event order. Regent stops a `post-` hook that runs longer than 60 seconds.
- `post-request-start` runs as the Request is sent, and the Thread's turn doesn't wait for it. The `request` holds the whole `task`, and its `summary`, or `null` without one. A [question](glossary.md#question) another Thread asks it counts: its `kind` is `question`.
- `post-pr-change` runs for each change of state, so a script checks `state` and `previousState` for the one it wants: a pull request opened ready for review is `open` after `null`, and a draft marked ready is `open` after `draft`. It runs for the Thread that owns the [workspace](glossary.md#workspace), whichever Thread there opened the pull request, and never for a Thread in a shared one. One that was already open on the branch when the Thread was created counts as found. One already merged or closed then doesn't.
- Regent looks for a pull request when a turn in the workspace ends, and otherwise only now and then, so one opened mid-turn can go unseen until the turn ends. `regent pr refresh <thread>` asks for a look now, and returns before it is done.
- A Thread linked to a pull request with `regent pr link` shows that one instead of its workspace's. `post-pr-change` doesn't run for a link.
- `pre-start` runs once for each new Thread, in its workspace once it is made. The Thread's first turn, and any [attach](glossary.md#attach) of it, waits for it, for up to 30 seconds. If it fails or times out, the Thread starts anyway.
- A hook that fails, times out, or names a script that doesn't exist raises one attention item for that hook and Thread. It clears when the hook next succeeds there, or when the [daemon](glossary.md#daemon) restarts. `post-attention` runs for that item too.
- Besides [approvals](glossary.md#approval), questions, and Wake budgets, a hook can't change a Thread's settings or remove a workspace. `regent inbox` run by a hook leaves your Messages unread.
- A hook's `regent attach` takes focus only with `--focus`. Its `regent detach` closes a TUI you opened or typed in only with `--force`.

[Compose workflows](../guides/compose-workflows.md) has hook scripts to start from.

#### Where hooks come from

Hooks from three places all run, in this order:

1. `config.toml`, for every Thread.
2. A project file's `[hooks]`, for that project's Threads.
3. A role's `[hooks]`, in `roles/<name>.toml` or a project's `[roles.<name>]`, for Threads started from that role. A project's `[roles.<name>.hooks]` replaces the global role's entry for the same event and leaves its other events alone.

A script path is relative to the config directory wherever the hook is. A repository's `.regent.toml` can't define hooks. A mistake in one entry turns off that entry, or one command in a named table, and the other hooks keep running.

`regent hooks` lists every hook and where it comes from, `regent hooks test <event> <thread>` shows what an event would run without running it, and `regent show` lists a Thread's recent hook runs.

## `projects/<name>.toml`

The file name is the project's name. `regent project add` or `regent init` writes one with `root` and any `[defaults]` you pass as flags. Add the other keys by hand. [Projects and workspaces](../concepts/projects-and-workspaces.md) explains what a project is.

| Key                  | Default                      | What it sets                                                                     |
| -------------------- | ---------------------------- | -------------------------------------------------------------------------------- |
| `root`               | required                     | The project's directory: an absolute path, or one that starts with `~/`          |
| `repos`              | `["."]`, the root itself     | Each [repo](glossary.md#repo)'s directory: absolute, `~/`, or relative to `root` |
| `rex_session`        | the project's name           | The Rex session that [attached](glossary.md#attached) TUIs open in               |
| `layout`             | a new tab in the Rex session | The [layout](#layouts) that opens an attached TUI                                |
| `default_role`       | `general`                    | The role a create starts from when it names none                                 |
| `max_child_depth`    | the value in `config.toml`   | This project's own child depth limit                                             |
| `max_live_children`  | the value in `config.toml`   | This project's own limit on children for each Thread                             |
| `workspace_provider` | `git-worktree`               | How isolated workspaces are made: `git-worktree`, `command`, or `shared`         |

The `[defaults]` table sets what a new Thread uses when its role and its creator set nothing:

| Key               | Default  | What it sets                                                               |
| ----------------- | -------- | -------------------------------------------------------------------------- |
| `harness`         | `claude` | `claude`, `pi`, `codex`, or `opencode`                                     |
| `model`           | none     | The model. With no model anywhere, the harness runs its own default        |
| `effort`          | none     | The effort. With no effort anywhere, the harness runs its own default      |
| `permission_mode` | `auto`   | `manual`, `acceptEdits`, `auto`, `plan`, `dontAsk`, or `bypassPermissions` |

### Permission modes {#permission-modes}

`permission_mode` takes Claude Code's names. The other harnesses map them to what they have:

| Mode | Codex | OpenCode |
| --- | --- | --- |
| `auto` | workspace-write sandbox, with Codex's own reviewer for approvals | allows shell commands and edits |
| `manual` | workspace-write sandbox, asks before an untrusted command | asks for shell commands and edits |
| `acceptEdits` | workspace-write sandbox, asks when Codex requests it | allows edits, asks for shell commands |
| `plan` | read-only sandbox, asks when Codex requests it | denies edits, asks for shell commands |
| `dontAsk` | workspace-write sandbox, never asks | allows shell commands and edits |
| `bypassPermissions` | no sandbox | allows everything |

OpenCode also asks before it uses a directory outside the Thread's own. With `dontAsk` it refuses, and with `bypassPermissions` it doesn't ask. pi has no permission modes: Regent shows a pi Thread's mode and doesn't enforce it.

### `[workspace]` {#workspaces}

This table sets how isolated workspaces are made:

| Key       | Default                                               | What it sets                                                                          |
| --------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `preset`  | none                                                  | `"wt"` makes workspaces with Worktrunk. Single-repo projects only                     |
| `create`  | none                                                  | A shell command that makes a workspace and prints its path as its last line of output |
| `remove`  | none                                                  | A shell command that removes a workspace                                              |
| `restore` | none                                                  | A shell command that sets up a workspace `regent unarchive` made again                |
| `base`    | the current commit in the creating Thread's workspace | The git ref a new workspace's branch starts from                                      |

Setting `preset`, or `create` and `remove`, selects the `command` provider unless `workspace_provider` names another. Set either `preset` or the commands, not both. `create` runs with these variables:

| Variable                          | Value                                                         |
| --------------------------------- | ------------------------------------------------------------- |
| `REGENT_PROJECT_ROOT`             | The project's root                                            |
| `REGENT_WORKSPACE_BRANCH`         | The branch: the Thread's name, or the one `--branch` named    |
| `REGENT_WORKSPACE_BRANCH_EXISTS`  | `1` when the branch exists, so check it out, not create it    |
| `REGENT_WORKSPACE_BASE`           | The ref to start from                                         |
| `REGENT_WORKSPACE_REPOS`          | The repo directories, one for each line                       |
| `REGENT_WORKSPACE_THREAD`         | The new Thread's name                                         |
| `REGENT_WORKSPACE_SUGGESTED_PATH` | Where `git-worktree` would put it. Your command can ignore it |

`remove` gets `REGENT_PROJECT_ROOT`, `REGENT_WORKSPACE_BRANCH`, `REGENT_WORKSPACE_REPOS`, and `REGENT_WORKSPACE_PATH`. `REGENT_WORKSPACE_FORCE` is `1` when you run `regent workspace rm --force`. Regent skips `remove` when none of the workspace's checkouts exist.

`regent unarchive` makes a removed workspace again on its branch at its old path, so the Thread's harness session resumes there. `create` doesn't run again. When you set `restore`, it runs instead, in the workspace, with `REGENT_PROJECT_ROOT`, `REGENT_WORKSPACE_BRANCH`, `REGENT_WORKSPACE_REPOS`, `REGENT_WORKSPACE_PATH`, and `REGENT_WORKSPACE_THREAD`. If it fails, Regent removes the checkouts it made again and archives the Thread again, as `regent archive` would: Messages, children, and Requests it took on since the unarchive end, and a child's open TUI closes. The `wt` preset's `restore` runs Worktrunk's `pre-start` and `post-start` hooks.

A `[hooks]` table adds [hooks](#hooks) for this project's Threads.

A `[roles.<name>]` table defines or overrides a role for this project. It takes the keys of a [role file](#roles-name-toml).

## `roles/<name>.toml`

The file name is the role's name. [Write a role](../guides/write-a-role.md) builds one step by step.

| Key               | When the role leaves it out                                          | What it sets                                                                                                                                                                                                                         |
| ----------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `description`     | none                                                                 | One line on what the role is for                                                                                                                                                                                                     |
| `harness`         | the creating Thread's, then the project's                            | `claude`, `pi`, `codex`, or `opencode`, or `exec` or `none`, below                                                                                                                                                                                               |
| `model`           | the creating Thread's if the harness is the same, else the project's | The model                                                                                                                                                                                                                            |
| `effort`          | the creating Thread's if the harness is the same, else the project's | The effort: `claude` takes `low`, `medium`, `high`, `xhigh`, or `max`; `pi` takes `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`; `codex` takes any level its model has; `opencode` takes any variant its model has    |
| `permission_mode` | the creating Thread's, then the project's                            | What the Thread may do without asking                                                                                                                                                                                                |
| `isolation`       | `shared`                                                             | `shared` or `isolated` workspace for a child                                                                                                                                                                                         |
| `attach`          | `false`                                                              | Whether a new Thread opens straight in its TUI, as `regent create --attach` does                                                                                                                                                     |
| `layout`          | the project's                                                        | The [layout](#layouts) that opens the Thread's TUI, or a [named layout](#named-layouts). An agent's override must be a script path or a name                                                                                         |
| `instructions`    | none                                                                 | Standing instructions, sent with the Thread's first prompt, a Message or one you type                                                                                                                                                |
| `instructions_file` | none                                                                 | A file that holds the `instructions`. [Set one or the other](#instructions-file)                                                                                                                                                     |
| `workspace`       | none                                                                 | A [command that makes the Thread's directory](#workspace-command)                                                                                                                                                                    |
| `parent`          | `creator`                                                            | The parent of a Thread an agent creates from the role without naming one: `creator`, the agent itself, or `none`. With `none`, stopping or archiving the agent leaves the Thread alone. A Thread you create has no parent either way |
| `reply`           | `["parent"]`                                                         | Who gets a child's Reply when the create doesn't say: any of `parent`, `creator`, and `human`, or `[]`                                                                                                                               |

The `[launch]` table passes extra settings to the harness. A create that changes the role's harness passes them to the new one as they are, so keep a flag that only one harness takes in a role you don't switch:

| Key    | Default | What it sets                                                                                                                                                                                                                                                                          |
| ------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `args` | none    | Extra command-line flags. Regent refuses a flag it sets itself, and a positional argument                                                                                                                                                                                             |
| `env`  | none    | Extra environment variables, over the daemon's. A `PATH` goes before the daemon's, which is your login shell's, instead of replacing it. An attached TUI takes color settings such as `NO_COLOR` from its pane, unless you set them here. Names that start with `REGENT_` are refused |

A Thread reads `env` and `instructions` from its role as you last saved it, so an edit reaches the role's existing Threads: `env` at their next launch, headless or attached, and `instructions` the next time Regent sends them. On OpenCode, that is before each Message Regent delivers. On Codex, it is each time the harness process starts, and after a compaction if you edited them since the process started. A Thread keeps the `args` it was created with.

A `[hooks]` table adds [hooks](#hooks) for Threads started from this role.

Two more values of `harness` start no coding agent. `"exec"` runs a command of yours for each turn, which you give when you create the Thread: `regent new <name> --role <role> -- <command>`. `"none"` starts nothing, and your own program takes the turns with [`regent next`](cli/next.md) and [`regent settle`](cli/settle.md).

The built-in `general` role sets `isolation = "shared"`. A global `general.toml` replaces it.

A create may override `harness`, `model`, `effort`, `permission_mode`, `isolation`, `layout`, and `attach` on any role, whether you or an agent runs it.

### Instructions in a file {#instructions-file}

Long instructions are easier to write as Markdown. Name the file in the role:

```toml
harness = "codex"
instructions_file = "roles/reviewer.md"
```

The path is absolute, `~/`, or relative to the config directory. The whole file is text for the agent, so settings in it have no effect. Regent reads it as it reads the role, so an edit reaches the role's existing Threads.

### A workspace command {#workspace-command}

`workspace` is a shell command that makes the Thread's directory and prints it on its last line. `--isolation` on a create replaces it. For most projects, `isolation = "isolated"` and the project's [`[workspace]`](#workspaces) table are enough.

## Layouts

A layout is a command that places an attached TUI in Rex. Write it as a script path (`layout = "layouts/float.sh"`) or an argv (`layout = ["rex-float", "--minimized"]`). A path is absolute, `~/`, or relative to the project's root. In an argv with more than one element, a bare command is found on `PATH`; a bare word alone is the name of a [layout](#named-layouts).

Without a layout, the TUI opens in a new tab named after the Thread. If you asked from a tab in the project's Rex session, the new tab goes right after yours. Otherwise it goes at the end of that session, and Regent creates the session if it is missing. A Thread outside any project has no session of its own, so its tab goes right after yours in whichever session you asked from, or with no tab to follow, in a session named `regent`. When the attach asks for focus, as yours do and an agent's doesn't, your Rex app switches to the new tab, even in another session. Regent can't tell which Rex app you asked from, so if you run Rex on more than one device, each one switches.

Regent runs the layout with the layout request, one line of JSON, on stdin:

| Field         | What it holds                                                                                    |
| ------------- | ------------------------------------------------------------------------------------------------ |
| `version`     | `1`                                                                                              |
| `thread`      | The Thread's `id` and `name`                                                                     |
| `project`     | The project's `name`, `root`, and `rexSession`, or `null` for a Thread outside any project       |
| `harness`     | `claude`, `pi`, `codex`, or `opencode`                                                           |
| `cwd`         | The directory to start `command` in                                                              |
| `origin`      | The Rex `block` the attach was asked from, or `null`                                             |
| `parent`      | The parent's `id`, `name`, and `block` (`null` unless it's attached), or `null` for no parent    |
| `requestedBy` | Who asked: `human`, `agent`, or `hook:<name>`                                                    |
| `focus`       | Whether to take focus                                                                            |
| `command`     | The `regent attach <thread> --here` command to run, as an array, with absolute paths to `regent` |

Start `command` in the block you choose, passing each element as its own argument, not as one shell line. Pass `focus` on to Rex as `--focus=<focus>`. When `focus` is true, Regent switches each connected Rex app to the TUI's tab once it starts, so your layout doesn't need to. The block needs no PATH, and its PATH is ignored. The TUI gets the environment the Thread has headless: the daemon's, whose PATH is your login shell's, plus Rex's own directory when `rex` isn't on it, with the role's `[launch] env` over it and the role's PATH first. The block adds only its terminal's own variables, such as `TERM` and Rex's `REX_*`. If the layout exits with an error, or doesn't start `command` within 30 seconds, the attach fails and an attention item shows why. [Compose workflows](../guides/compose-workflows.md#example-layouts) has four example layouts.

To see the request without attaching, run `regent attach <thread> --dry-run`. It names the layout that would run and where it's set, and prints the request. To test a script with it, pipe the request in: `regent attach <thread> --dry-run --json | jq .request | ./float.sh`.

### Named layouts

`regent attach <thread> --layout <name>` opens the TUI through a named layout for that attach only, over the role's and the project's. `regent create --attach --layout <name>` does the same. Regent has two built in:

- `tab`: a new tab, as without a layout.
- `float`: a large floating layer over the window you asked from. Close the TUI to [detach](glossary.md#detach), as anywhere else.

Name your own in `config.toml`'s `[layouts]` table, each written as a `layout` is: a script path, relative to the config directory, or an argv. An entry named `tab` or `float` replaces that built-in.

```toml
[layouts]
side = ["rex-side", "--right"]
float = "layouts/float.sh"
```

A role's `layout` can name one too: `layout = "float"`. A name that names no layout fails, and the message lists the names. In `regent tui`, Open in > in a Thread's menu lists them all.

## `.regent.toml`

A repository can carry its own workspace defaults in a `.regent.toml` at the project's root. It takes `workspace_provider` and the `[workspace]` keys `preset` and `base`, with the same meanings as in a project file. It can't set `create`, `remove`, `restore`, or `[hooks]`, so a repository can't make Regent run its code.

## Which value wins

When two places set the same thing, the first one in each list wins.

- **A new Thread's harness, model, effort, and permission mode**: a flag on `regent create`, the role, the Thread that creates it (unless in another project or under another parent, and for model and effort only on the same harness), the project's `[defaults]`, then Regent's default harness and [permission mode](glossary.md#permission-mode), or the harness's own default model and effort.
- **A role's fields**: the project's `[roles.<name>]` table, the global `roles/<name>.toml`. For `general` with no global `general.toml`, the built-in `general` comes last. A `[launch]` table replaces the global one whole instead of key by key.
- **Child limits**: the project file, `config.toml`, Regent's default.
- **Workspace settings**: the project file, the repository's `.regent.toml`, Regent's default.
- **Hooks**: none wins; they all run (see [Where hooks come from](#where-hooks-come-from)). Only a role's entry for one event is replaced, by the project's `[roles.<name>.hooks]`.

An agent's child gets the mode the role says, as yours does, even one broader than the agent's. See [Creating Threads](../concepts/creating-threads.md#a-create-sets-a-parent).

## Environment variables

| Variable | Default | What it sets |
| --- | --- | --- |
| `REGENT_STATE_DIR` | `$REGENT_HOME`, else `$XDG_STATE_HOME/regent`, else `~/.local/state/regent` | Where the [daemon](glossary.md#daemon) keeps its state. `REGENT_HOME` wins over it |
| `REGENT_HOME` | none | One directory for the state, with the config directory at `config` in it. Use it for a scratch Regent, and unset `REGENT_CONFIG_DIR`, which an agent's shell has |
| `REGENT_CONFIG_DIR` | `$REGENT_HOME/config` if you set `REGENT_HOME`, else `$XDG_CONFIG_HOME/regent`, else `~/.config/regent` | The config directory |
| `REGENT_DAEMON_IDLE_SECONDS` | `600` | How long an idle daemon stays, in seconds. `0` keeps it running |
| `REGENT_REX` | `rex` on `PATH`, then in `~/.local/bin`, then the CLI inside `~/Applications/Rex.app` or `/Applications/Rex.app` | The Rex program |
| `REGENT_INSTALL_DIR` | `$XDG_DATA_HOME/regent`, else `~/.local/share/regent`, or where the running build is if `regent upgrade` made it | Where `regent upgrade` keeps its builds |

The daemon keeps the environment of the command that started it. After you change one of these, run `regent daemon restart`.
