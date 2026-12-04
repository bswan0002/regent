# Config files

Regent reads TOML files from its config directory, `~/.config/regent`. It reads them on every use, so an edit takes effect on the next command. An unknown key is an error.

| File                                          | What it holds                     | What a mistake in it stops              |
| --------------------------------------------- | --------------------------------- | --------------------------------------- |
| [`config.toml`](#config-toml)                 | Settings for the whole fleet      | Every Thread command, until you fix it  |
| [`projects/<name>.toml`](#projects-name-toml) | One Project                       | That Project only                       |
| [`roles/<name>.toml`](#roles-name-toml)       | One global Role                   | That Role only                          |
| [`.regent.toml`](#regent-toml)                | A repository's Workspace defaults | Isolated Delegates in that Project only |

Each error names the file, the key, and the problem. Every file is optional.

A [Thread outside any Project](../concepts/projects-and-workspaces.md#threads-outside-any-project) reads only `config.toml` and the global Role files. With no Project's `[defaults]`, give it a model with `--model` or a Role's `model`. A Role's `layout` there must be absolute or start with `~/`, since no Project root anchors a relative path. Its Children are always `shared`.

## `config.toml`

| Key                                | Default | What it sets                                                                                                   |
| ---------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------- |
| `wake_budget`                      | `20`    | How many times other Threads' Messages can Wake a Thread before you next speak to it                           |
| `headless_idle_timeout_seconds`    | `120`   | How long a Headless Thread's Harness process stays running after a turn. `0` stops it when the turn ends       |
| `max_delegate_depth`               | `4`     | How many levels of Children can sit below a Thread with no Parent                                              |
| `max_live_children`                | `8`     | How many Children that aren't archived one Thread can have                                                     |
| `question_attention_after_seconds` | `600`   | How long a Question waits for an answer before it becomes an Attention item                                    |
| `request_attention_after_seconds`  | `1800`  | How long a Request stays open before it becomes an Attention item, if the Thread serving it is idle            |
| `turn_silent_after_seconds`        | `300`   | How long a turn Regent runs can go without a sign of its Harness working before it becomes an Attention item   |
| `turn_silent_tool_after_seconds`   | `1800`  | The same, while a tool runs                                                                                    |
| `resume_after_usage_limit`         | `true`  | Whether a Thread cut off by its Account's usage limit continues by itself once the limit resets                |
| `usage_limit_fallback_seconds`     | `1800`  | How long an Account waits at its usage limit when its Harness gives no reset time. It grows if the limit holds |
| `peek_layout`                      | a float | The command that places Peek when you press `v` in `regent tui`. See [Peek](#peek)                             |

The two delegation limits apply to agents' Delegates only. Your own Delegates aren't limited.

```toml
wake_budget = 10
```

### `[hooks]`

A [Hook](../concepts/hooks.md) is a command Regent runs when something happens to a Thread. A `[hooks]` table here runs for every Thread; a Project file and a Role can have one too (see [Where Hooks come from](#where-hooks-come-from)). Each key is an event:

| Event                | Runs                                                    | Extra field in the input |
| -------------------- | ------------------------------------------------------- | ------------------------ |
| `pre-start`          | before a new Thread's first turn, which waits for it    | none                     |
| `post-create`        | after a Thread is created                               | none                     |
| `post-archive`       | after a Thread is archived                              | none                     |
| `post-request-end`   | after a Request the Thread serves ends                  | `request`                |
| `post-attention`     | after an Attention item opens, for its Thread if any    | `attention`, `request`   |
| `post-attach`        | after the Thread's TUI starts                           | `attach`                 |
| `post-detach`        | after the Thread's TUI closes, and it is Headless again | `attach`                 |
| `post-parent-attach` | after its Parent's TUI starts, for each of its Children | `attach` (the Parent's)  |
| `post-parent-detach` | after its Parent's TUI closes, for each of its Children | `attach` (the Parent's)  |

Each event takes an array of arguments, a script path (absolute, `~/`, or relative to the config directory), or a table of named commands, which run in order:

```toml
[hooks]
post-create = ["~/bin/announce-thread"]
post-archive = "hooks/cleanup.sh"

[hooks.post-attention]
notify = ["terminal-notifier", "-title", "regent", "-message", "A Thread needs you"]
log = "hooks/log-attention.sh"
```

A Hook reads one line of JSON on stdin, and runs in the Thread's Workspace, or its Project's root once the Workspace is gone. `regent hooks test <event> <thread>` prints the exact input. A `post-detach` Hook, abridged:

```json
{
  "version": 1,
  "event": "post-detach",
  "hook": "archive",
  "thread": { "id": "019…", "name": "advisor-1" },
  "parent": null,
  "attach": { "requestedBy": "human", "origin": "block:…", "block": "block:…", "detachedBy": null },
  "depth": 0
}
```

| Field              | What it holds                                                                                                                                                                                      |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `event`, `hook`    | The event, and this Hook's name                                                                                                                                                                    |
| `thread`, `parent` | The Thread and its Parent, as `regent show --json` gives them, or `null`                                                                                                                           |
| `request`          | The Request, as `regent requests <id> --json` gives it. For `post-request-end`, and for `post-attention` when the item is about a Request                                                          |
| `attention`        | The item, as `regent attention --json` lists it                                                                                                                                                    |
| `attach`           | Who asked (`requestedBy`), the block it was asked from (`origin`), and the TUI's block (`block`). After a Detach, `detachedBy` is who ran `regent detach`, or `null` when the TUI closed by itself |
| `depth`            | How many Hooks led to this event                                                                                                                                                                   |

What to expect, beyond what [Hooks](../concepts/hooks.md) explains:

- A `post-` Hook runs after its event, in the background. Hooks for one Thread run one at a time, in event order. Regent stops a `post-` Hook that runs longer than 60 seconds.
- `pre-start` runs once for each new Thread, in its Workspace once it is made. The Thread's first turn, and any Attach of it, waits for it, for up to 30 seconds. If it fails or times out, the Thread starts anyway.
- A Hook that fails, times out, or names a script that doesn't exist raises one Attention item for that Hook and Thread. It clears when the Hook next succeeds there, or when the Daemon restarts. `post-attention` runs for that item too.
- Besides Approvals, Questions, and Wake budgets, a Hook can't change a Thread's settings or remove a Workspace. `regent inbox` run by a Hook leaves your Messages unread.
- A Hook's `regent attach` takes focus only with `--focus`. Its `regent detach` closes a TUI you opened or typed in only with `--force`.

[Compose workflows](../guides/compose-workflows.md) has Hook scripts to start from.

#### Where Hooks come from

Hooks from three places all run, in this order:

1. `config.toml`, for every Thread.
2. A Project file's `[hooks]`, for that Project's Threads.
3. A Role's `[hooks]`, in `roles/<name>.toml` or a Project's `[roles.<name>]`, for Threads started from that Role. A Project's `[roles.<name>.hooks]` replaces the global Role's entry for the same event and leaves its other events alone.

A script path is relative to the config directory wherever the Hook is. A repository's `.regent.toml` can't define Hooks. A mistake in one entry turns off that entry, or one command in a named table, and the other Hooks keep running.

`regent hooks` lists every Hook and where it comes from, `regent hooks test <event> <thread>` shows what an event would run without running it, and `regent show` lists a Thread's recent Hook runs.

## `projects/<name>.toml`

The file name is the Project's name. [Projects and Workspaces](../concepts/projects-and-workspaces.md) explains what a Project is.

| Key                  | Default                      | What it sets                                                             |
| -------------------- | ---------------------------- | ------------------------------------------------------------------------ |
| `root`               | required                     | The Project's directory: an absolute path, or one that starts with `~/`  |
| `repos`              | `["."]`, the root itself     | Each Repo's directory: absolute, `~/`, or relative to `root`             |
| `rex_session`        | the Project's name           | The Rex session that Attached TUIs open in                               |
| `layout`             | a new tab in the Rex session | The [Layout](#layouts) that opens an Attached TUI                        |
| `default_role`       | `general`                    | The Role a Delegate starts from when it names none                       |
| `max_delegate_depth` | the value in `config.toml`   | This Project's own delegation depth limit                                |
| `max_live_children`  | the value in `config.toml`   | This Project's own limit on Children for each Thread                     |
| `workspace_provider` | `git-worktree`               | How isolated Workspaces are made: `git-worktree`, `command`, or `shared` |

The `[defaults]` table sets what a new Thread uses when its Role and its creator set nothing:

| Key               | Default  | What it sets                                                               |
| ----------------- | -------- | -------------------------------------------------------------------------- |
| `harness`         | `claude` | `claude`, `pi`, or `codex`                                                 |
| `model`           | none     | The model. With no model anywhere, the Harness runs its own default        |
| `permission_mode` | `auto`   | `manual`, `acceptEdits`, `auto`, `plan`, `dontAsk`, or `bypassPermissions` |

The `[workspace]` table sets how isolated Workspaces are made:

| Key             | Default                                               | What it sets                                                                          |
| --------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `preset`        | none                                                  | `"wt"` makes Workspaces with Worktrunk. Single-repo Projects only                     |
| `create`        | none                                                  | A shell command that makes a Workspace and prints its path as its last line of output |
| `remove`        | none                                                  | A shell command that removes a Workspace                                              |
| `branch_prefix` | `regent`                                              | The start of each branch name. A Thread's branch is `<prefix>/<thread name>`          |
| `base`          | the current commit in the creating Thread's Workspace | The git ref a new Workspace's branch starts from                                      |

Setting `preset`, or `create` and `remove`, selects the `command` provider unless `workspace_provider` names another. Set either `preset` or both commands, not both. `create` runs with these variables:

| Variable                          | Value                                                         |
| --------------------------------- | ------------------------------------------------------------- |
| `REGENT_PROJECT_ROOT`             | The Project's root                                            |
| `REGENT_WORKSPACE_BRANCH`         | The branch to create                                          |
| `REGENT_WORKSPACE_BASE`           | The ref to start from                                         |
| `REGENT_WORKSPACE_REPOS`          | The Repo directories, one for each line                       |
| `REGENT_WORKSPACE_THREAD`         | The new Thread's name                                         |
| `REGENT_WORKSPACE_SUGGESTED_PATH` | Where `git-worktree` would put it. Your command can ignore it |

`remove` gets `REGENT_PROJECT_ROOT`, `REGENT_WORKSPACE_BRANCH`, `REGENT_WORKSPACE_REPOS`, and `REGENT_WORKSPACE_PATH`. `REGENT_WORKSPACE_FORCE` is `1` when you run `regent workspace rm --force`.

A `[hooks]` table adds [Hooks](#hooks) for this Project's Threads.

A `[roles.<name>]` table defines or overrides a Role for this Project. It takes the keys of a [Role file](#roles-name-toml).

## `roles/<name>.toml`

The file name is the Role's name. [Write a Role](../guides/write-a-role.md) builds one step by step.

| Key               | When the Role leaves it out                                          | What it sets                                                                                                    |
| ----------------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `description`     | none                                                                 | One line on what the Role is for                                                                                |
| `harness`         | the creating Thread's, then the Project's                            | `claude`, `pi`, or `codex`                                                                                      |
| `model`           | the creating Thread's if the Harness is the same, else the Project's | The model                                                                                                       |
| `permission_mode` | the creating Thread's, then the Project's                            | What the Thread may do without asking                                                                           |
| `isolation`       | `shared`                                                             | `shared` or `isolated` Workspace for a Child                                                                    |
| `layout`          | the Project's                                                        | The [Layout](#layouts) that opens the Thread's TUI. An agent's override must be a script path                   |
| `instructions`    | none                                                                 | Standing instructions, sent ahead of the Thread's first Message                                                 |
| `overridable`     | nothing                                                              | Which of `harness`, `model`, `permission_mode`, `isolation`, and `layout` an agent may change when it Delegates |

The `[launch]` table passes extra settings to the Harness:

| Key    | Default | What it sets                                                                                                                    |
| ------ | ------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `args` | none    | Extra command-line flags. Regent refuses a flag it sets itself, and a positional argument                                       |
| `env`  | none    | Extra environment variables. Names that start with `REGENT_` are refused. An Attached TUI puts its pane's `PATH` after this one |

A `[hooks]` table adds [Hooks](#hooks) for Threads started from this Role.

The built-in `general` Role sets `isolation = "shared"` and lets an agent override every field. A global `general.toml` replaces it.

## Layouts

A Layout is a command that places an Attached TUI in Rex. Write it as a script path (`layout = "layouts/float.sh"`) or an argv (`layout = ["rex-float", "--minimized"]`). A path is absolute, `~/`, or relative to the Project's root; a bare command is found on `PATH`.

Without a Layout, the TUI opens in a new tab named after the Thread. If you asked from a tab in the Project's Rex session, the new tab goes right after yours. Otherwise it goes at the end of that session, and Regent creates the session if it is missing. A Thread outside any Project has no session of its own, so its tab goes right after yours in whichever session you asked from, or with no tab to follow, in a session named `regent`. The new tab takes focus only when the Attach asks for focus, as yours do and an agent's doesn't.

Regent runs the Layout with the Layout request, one line of JSON, on stdin:

| Field         | What it holds                                                                                    |
| ------------- | ------------------------------------------------------------------------------------------------ |
| `version`     | `1`                                                                                              |
| `thread`      | The Thread's `id` and `name`                                                                     |
| `project`     | The Project's `name`, `root`, and `rexSession`, or `null` for a Thread outside any Project       |
| `harness`     | `claude`, `pi`, or `codex`                                                                       |
| `cwd`         | The directory to start `command` in                                                              |
| `origin`      | The Rex `block` the Attach was asked from, or `null`                                             |
| `parent`      | The Parent's `id`, `name`, and `block` (`null` unless it's Attached), or `null` for no Parent    |
| `requestedBy` | Who asked: `human`, `agent`, or `hook:<name>`                                                    |
| `focus`       | Whether to take focus                                                                            |
| `command`     | The `regent attach <thread> --here` command to run, as an array, with absolute paths to `regent` |

Start `command` in the block you choose, passing each element as its own argument, not as one shell line. The block needs no PATH. Regent finds your Harness, and the agent finds your tools, on the PATH the Thread has Headless: the PATH a Role's `[launch] env` sets, then your login shell's. A Role's PATH comes first, then the block's. If the Layout exits with an error, or never starts `command`, the Attach fails and an Attention item shows why. [Compose workflows](../guides/compose-workflows.md#example-layouts) has four example Layouts.

To see the request without Attaching, run `regent attach <thread> --dry-run`. It names the Layout that would run and where it's set, and prints the request. To test a script with it, pipe the request in: `regent attach <thread> --dry-run --json | jq .request | ./float.sh`.

### Peek

`v` in `regent tui` opens `regent peek <thread>` in a large floating layer over the TUI's own tab. Press Ctrl-C to close it.

To place Peek yourself, set `peek_layout` in `config.toml`, written as a `layout` is. A path is absolute, `~/`, or relative to the config directory. Regent runs it with a JSON request on stdin that names the Thread, its Project and Rex session (`null` outside any Project), the TUI's Rex block (`origin`, `null` outside Rex), and the `regent peek` `command`. Start `command` in the block you choose, as is, with no shell, and exit. If it exits with an error, the TUI's status line shows why.

## `.regent.toml`

A repository can carry its own Workspace defaults in a `.regent.toml` at the Project's root. It takes `workspace_provider` and the `[workspace]` keys `preset`, `branch_prefix`, and `base`, with the same meanings as in a Project file. It can't set `create`, `remove`, or `[hooks]`, so a repository can't make Regent run its code.

## Which value wins

When two places set the same thing, the first one in each list wins.

- **A new Thread's Harness, model, and Permission mode**: a flag on `regent new` or `regent delegate`, the Role, the Thread that creates it (unless in another Project or under another Parent), the Project's `[defaults]`, then Regent's default Harness and Permission mode, or the Harness's own default model, which the Thread keeps.
- **A Role's fields**: the Project's `[roles.<name>]` table, the global `roles/<name>.toml`. For `general` with no global `general.toml`, the built-in `general` comes last. A `[launch]` table replaces the global one whole instead of key by key.
- **Delegation limits**: the Project file, `config.toml`, Regent's default.
- **Workspace settings**: the Project file, the repository's `.regent.toml`, Regent's default.
- **Hooks**: none wins; they all run (see [Where Hooks come from](#where-hooks-come-from)). Only a Role's entry for one event is replaced, by the Project's `[roles.<name>.hooks]`.

An agent's Child never gets a broader Permission mode than the agent has, whatever the Role says. See [Messages, Requests, and delegation](../concepts/messages-and-delegation.md#delegate-creates-a-child-thread).

## Environment variables

| Variable            | Default                                                | What it sets                     |
| ------------------- | ------------------------------------------------------ | -------------------------------- |
| `REGENT_CONFIG_DIR` | `$XDG_CONFIG_HOME/regent`, else `~/.config/regent`     | The config directory             |
| `REGENT_STATE_DIR`  | `$XDG_STATE_HOME/regent`, else `~/.local/state/regent` | Where the Daemon keeps its state |
