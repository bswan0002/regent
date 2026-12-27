# Configuration

This page lists the settings that Regent reads. `regent init` and `regent project` write the project files, and Settings in the Fleet changes `config.toml`. You write the rest by hand.

| File in the configuration directory | Holds |
| --- | --- |
| `config.toml` | settings for the whole home |
| `projects/NAME.toml` | one project |
| `roles/NAME.toml` | one role |

### Where files live

Each directory is the first of these that applies:

| Configuration | State |
| --- | --- |
| `$REGENT_CONFIG_DIR` | `$REGENT_HOME` |
| `$REGENT_HOME/config` | `$REGENT_STATE_DIR` |
| `$XDG_CONFIG_HOME/regent` | `$XDG_STATE_HOME/regent` |
| `~/.config/regent` | `~/.local/state/regent` |

`REGENT_HOME` moves both, unless `REGENT_CONFIG_DIR` is set too. For a scratch home, unset that one: every agent's shell has it.

The Node Regent used the same directories. This version reads its settings, projects, and TOML roles. It does not read its Threads, and leaves its database, `regent.sqlite`, alone. Stop its daemon first with that version's `regent daemon stop`.

Regent reads a file each time it needs it, so a change needs no restart. An unknown key is an error that names the file. A mistake in one project or role does not disable the others.

## config.toml

| Key | Default | Meaning |
| --- | --- | --- |
| `wake_budget` | `20` | messages from agents and hooks that a Thread accepts before it holds its mail. `--wake-budget` sets it for one Thread. |
| `headless_idle_timeout_seconds` | `120` | how long a harness stays warm after a turn. `0` stops it at once. |
| `max_child_depth` | `4` | levels of Threads that agents may create below a Thread |
| `max_live_children` | `8` | live children that agents may create under one Thread. A Thread that an agent creates with `--no-parent` counts as its child. |
| `question_attention_after_seconds` | `600` | age at which an unanswered question between agents needs you |
| `request_attention_after_seconds` | `1800` | age at which a Request that nobody has started needs you |
| `turn_silent_after_seconds` | `300` | silence in a turn before it needs you |
| `turn_silent_tool_after_seconds` | `1800` | the same while a tool runs |
| `resume_after_usage_limit` | `true` | continue paused Threads after an account's limit resets |
| `usage_limit_fallback_seconds` | `1800` | first pause when the harness reports no reset time. It doubles up to five hours. |

The numbers must be above zero, except `headless_idle_timeout_seconds`. A change applies to Threads that already exist.

### The Fleet

```toml
[tui]
open = "chat"                # Enter opens "chat" or "attach"
click = "select"             # a click does "chat", "attach" or "select". Default: the same as open
hints = true                 # the key hints at the bottom
editor = "code --wait"       # default: $VISUAL, then $EDITOR, then vi
chat_enter = "chat/enter.sh"
chat_leave = "chat/leave.sh"

[tui.colors]
accent = "#5fafff"
```

`[tui.colors]` accepts `accent`, `human`, `agent`, `speaker`, `heading`, `code`, `link`, `info`, `muted`, and `selection`, as `#RRGGBB`. `speaker` also sets `human` and `agent` when they are missing. `hover` is the background of the row under the mouse, and of a list over a Chat. `list` is the marks of the lists in a Chat, and follows `muted` when it is missing.

`chat_enter` and `chat_leave` run when you open and close a Chat, for example to change a pane's title. Each has two seconds. They receive JSON on stdin with `event`, `thread`, `project`, `origin`, and `state`. What `chat_enter` prints becomes the `state` of the matching `chat_leave`.

## Projects

`regent init` or `regent project add` writes `projects/NAME.toml`. The deepest `root` that contains the current directory decides the project.

```toml
root = "~/code/site"
default_role = "general"

[defaults]
harness = "claude"
model = "opus"
permission_mode = "auto"

[roles.reviewer]
harness = "codex"
```

| Key | Default | Meaning |
| --- | --- | --- |
| `root` | required | the project's directory |
| `repos` | `["."]` | its Git repositories, relative to `root` |
| `default_role` | `"general"` | the role of a Thread that names none |
| `layout` | `"tab"` | where TUIs open |
| `rex_session` | the project's name | the Rex session for them |
| `max_child_depth`, `max_live_children` | from `config.toml` | limits for this project |
| `workspace_provider` | `"git-worktree"` | how isolated Threads get a directory |
| `[defaults]` | | `harness`, `model`, `effort`, and `permission_mode` for roles that do not set them |
| `[workspace]` | | see [Workspaces](#workspaces) |
| `[roles.NAME]` | | a role for this project, or changes to a role of that name |
| `[hooks]` | | see [Hooks](#hooks) |

### Permission modes

`permission_mode` takes Claude Code's names. The default is `auto`.

| Mode | Codex | OpenCode |
| --- | --- | --- |
| `auto` | workspace-write sandbox, with Codex's own reviewer for approvals | allows shell commands and edits |
| `manual` | workspace-write sandbox, asks before an untrusted command | asks for shell commands and edits |
| `acceptEdits` | workspace-write sandbox, asks when Codex requests it | allows edits, asks for shell commands |
| `plan` | read-only sandbox, asks when Codex requests it | denies edits, asks for shell commands |
| `dontAsk` | workspace-write sandbox, never asks | allows shell commands and edits |
| `bypassPermissions` | no sandbox | allows everything |

OpenCode also asks before it uses a directory outside the Thread's own. With `dontAsk` it refuses, and with `bypassPermissions` it does not ask.

pi has no permission modes. Regent shows the mode of a pi Thread and does not enforce it.

## Roles

A role is a reusable starting point for a Thread. `general` is built in. Pass another with `-r NAME`. `regent roles` lists each role with its settings, their values, and the file that each one comes from. Of `[launch.env]` it shows only the names.

```toml
# roles/reviewer.toml
description = "Reviews a change and reports findings."
harness = "codex"
effort = "medium"
isolation = "shared"
instructions = "Review the change you are given. Report only what you verified."

[launch]
args = ["--search"]

[launch.env]
EXAMPLE = "1"
```

| Key | Default | Meaning |
| --- | --- | --- |
| `description` | | shown to agents that choose a role |
| `harness` | the project's default | `"claude"`, `"pi"`, `"codex"`, `"opencode"`, `"exec"`, or `"none"` |
| `model`, `effort`, `permission_mode` | the project's defaults | the harness's settings |
| `isolation` | `"shared"` | `"isolated"` gives each Thread its own worktree |
| `attach` | `false` | open the TUI when the Thread is created |
| `layout` | the project's | where the TUI opens |
| `instructions` | | text that the agent receives |
| `instructions_file` | | a file that holds that text, instead of `instructions` |
| `workspace` | | a command that makes the Thread's directory. See [below](#a-workspace-command) |
| `parent` | `"creator"` | `"none"` puts the Thread at the root of the tree |
| `reply` | `["parent"]` | who receives Replies: `"parent"`, `"creator"`, or `"human"`. `[]` is nobody. |
| `[launch]` | | `args` and `env` for the harness. Regent refuses the options that it sets itself. |
| `[hooks]` | | see [Hooks](#hooks) |

Two values of `harness` start no coding agent:

- `"exec"` runs a command for each turn. The role does not hold the command, so give it when you create the Thread: `regent new NAME -r ROLE -- COMMAND`. A role with another harness refuses a command, unless you add `--harness exec`.
- `"none"` starts nothing. You take the turns yourself with [`regent next`](commands.md#regent-next) and [`regent settle`](commands.md#regent-settle).

A project's `[defaults]` accept only the four coding agents.

`roles/NAME.toml` and `[roles.NAME]` in the project's file can both describe one role. Each changes only the keys that it sets, and the project wins. Regent reads no roles from a repository.

`[launch]` counts as one key, so a file that sets it replaces both `args` and `env`. The project's `[defaults]` fill in what the role leaves out, and the options of a command win over the role.

A Thread keeps the `args` that it was created with. Its `env` and instructions follow the role, and a change reaches it when its harness next starts.

### Instructions in a file

Long instructions are easier to write as Markdown. Name the file in the role:

```toml
# roles/reviewer.toml
harness = "codex"
instructions_file = "roles/reviewer.md"
```

A relative path starts at the configuration directory. The whole file is text for the agent, so settings in it have no effect. A role takes `instructions` or `instructions_file`, not both.

### A workspace command

`workspace` is a shell command that makes the Thread's directory and prints it on its last line:

```toml
workspace = 'git worktree add -q "../$REGENT_NAME" -b "$REGENT_NAME" && echo "../$REGENT_NAME"'
```

Agents can create Threads from such a role too. `--isolation` on the command line replaces the command. For most projects, `isolation = "isolated"` and the project's [workspace provider](#workspaces) are enough.

If the directory is a Git worktree that the command made, `regent archive` and `regent unarchive` treat it like [one of Regent's own](#workspaces). Regent leaves any other directory in place.

## Workspaces

With `--isolation isolated`, or a role that sets it, a Thread gets its own directory and branch. The provider makes it:

| `workspace_provider` | Result |
| --- | --- |
| `git-worktree` | a Git worktree beside the repository, such as `site.fix-12` for the branch `fix-12` |
| `command` | your own commands, or the preset for [Worktrunk](https://github.com/max-sixty/worktrunk) |
| `shared` | the project's directory, with no isolation |

```toml
workspace_provider = "command"

[workspace]
base = "origin/main"         # default: the commit that the parent or the project is on
create = "scripts/workspace-create.sh"
remove = "scripts/workspace-remove.sh"
restore = "scripts/workspace-restore.sh"
```

Use `preset = "wt"` instead of the commands to run Worktrunk. It needs a project with one repository. `create` and `remove` are both required without a preset. `restore` is optional and prepares a worktree that comes back with `regent unarchive`.

A command runs in a shell with a limit of ten minutes. The last line that `create` prints is the directory. These variables describe the work:

| Variable | Value |
| --- | --- |
| `REGENT_PROJECT_ROOT` | the project's root |
| `REGENT_WORKSPACE_REPOS` | the repositories, one on each line |
| `REGENT_WORKSPACE_BRANCH` | the branch |
| `REGENT_WORKSPACE_BRANCH_EXISTS` | `1` if the branch already exists |
| `REGENT_WORKSPACE_BASE` | the starting point |
| `REGENT_WORKSPACE_THREAD` | the Thread's name |
| `REGENT_WORKSPACE_SUGGESTED_PATH` | where the built-in provider would put it |
| `REGENT_WORKSPACE_PATH` | the directory, for `remove` and `restore` |
| `REGENT_WORKSPACE_FORCE` | `1` if you forced the removal |

A repository can carry a `.regent.toml` with `workspace_provider`, and with `preset` and `base` under `[workspace]`. Your project file wins. Regent refuses commands there, because a checkout must not choose what runs on your machine.

`regent archive` removes the directory if nothing would be lost. Otherwise it keeps the directory and tells you why. Remove a kept one with `regent workspace rm THREAD`, and add `--force` to discard its changes.

## Hooks

A hook runs a program when something happens to a Thread. Set hooks in `config.toml`, a project, or a role:

```toml
[hooks]
post-attention = "hooks/notify.sh"

[hooks.post-request-end]
label = ["hooks/label.sh", "--quiet"]
```

| Event | When |
| --- | --- |
| `pre-start` | before a Thread first starts, which waits for the hook |
| `post-create`, `post-archive` | a Thread is created or archived |
| `post-request-start`, `post-request-end` | a Request starts or ends |
| `post-pr-change` | the state of a Thread's pull request changes |
| `post-attention` | something needs you |
| `post-attach`, `post-detach` | a TUI opens or closes |
| `post-parent-attach`, `post-parent-detach` | the same for the Thread's parent |

A string is one program and an array is a program with arguments. Neither is a shell command. A relative path starts at the configuration directory.

Hooks run in the order global, project, role. All that match run, with one exception: a project's `[roles.NAME.hooks]` replaces the hooks of that role's own file for the same event.

The program runs in the Thread's directory and receives one line of JSON on stdin, with `event`, `thread`, `parent`, `depth`, and the subject of the event. It has 60 seconds, or 30 for `pre-start`. It can run `regent`, and its messages spend the wake budget. Regent stops a chain of hooks that set each other off.

`regent hooks` lists what applies, and `regent hooks test EVENT THREAD` prints the input without running anything.

## Layouts

A layout decides where `regent attach` opens a TUI. `tab` and `float` are built in and use Rex. `float` needs a Rex pane to open over. Name your own in `config.toml`:

```toml
[layouts]
split = "layouts/split.sh"
```

A path here starts at the configuration directory.

A role's or project's `layout` takes one of these names, a path, or an array with a program and its arguments. That path starts at the project's root, so a Thread without a project needs an absolute path. `--layout NAME` overrides both.

The program receives one line of JSON on stdin with `thread`, `project`, `harness`, `cwd`, `origin`, `parent`, `requestedBy`, `focus`, and `command`. It must start `command`, an array, in a new terminal pane within 30 seconds. `regent attach NAME --dry-run` prints the layout and its input.

## Environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `REGENT_HOME` | unset | [where state and configuration live](#where-files-live) |
| `REGENT_STATE_DIR` | see above | where state lives |
| `REGENT_CONFIG_DIR` | see above | where configuration lives |
| `REGENT_DAEMON_IDLE_SECONDS` | `600` | how long an idle daemon stays. `0` is forever. |
| `REGENT_REX` | `rex` on `PATH`, then in `~/.local/bin`, then the CLI inside `~/Applications/Rex.app` or `/Applications/Rex.app` | the Rex program |
| `REGENT_INSTALL_DIR` | where the running build is, if `regent upgrade` made it, else `$XDG_DATA_HOME/regent` or `~/.local/share/regent` | where `regent upgrade` keeps builds |

The daemon keeps the environment of the command that started it. After you change one of these, run `regent daemon restart`.

Regent sets these for a command that runs as an agent:

| Variable | Value |
| --- | --- |
| `REGENT_AGENT` | the Thread's name |
| `REGENT_THREAD_ID` | its permanent id |
| `REGENT_MESSAGE` | the id of the message on stdin |
| `REGENT_CLI` | the path of `regent` |
| `REGENT_HOME`, `REGENT_CONFIG_DIR` | where state and configuration live. `REGENT_STATE_DIR` is the same as `REGENT_HOME`, for scripts written for the Node Regent |
| `REGENT_RUN` | what `regent` needs to know who calls |

## Files in the state directory

| Path | Holds |
| --- | --- |
| `regent.db`, `regent.db-wal`, `regent.db-shm` | the state |
| `logs/regent.log` | the daemon |
| `logs/THREAD-ID.log`, `logs/THREAD-ID.err` | a Thread's processes |
| `logs/work.log` | worktrees, hooks, and layouts |
| `hosts/` | pi's sessions |
| `api.sock` | the daemon's socket. A home with a long path has `endpoint` instead, which names one in `/tmp`. |

Do not open the database for writing while the daemon runs.
