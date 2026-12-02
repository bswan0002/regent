# Config files

regent reads TOML files from its config directory, `~/.config/regent`. It reads them on every use, so an edit takes effect on the next command. An unknown key is an error.

| File                                          | What it holds                     | What a mistake in it stops              |
| --------------------------------------------- | --------------------------------- | --------------------------------------- |
| [`config.toml`](#config-toml)                 | Settings for the whole fleet      | Every Thread command, until you fix it  |
| [`projects/<name>.toml`](#projects-name-toml) | One Project                       | That Project only                       |
| [`roles/<name>.toml`](#roles-name-toml)       | One global Role                   | That Role only                          |
| [`.regent.toml`](#regent-toml)                | A repository's Workspace defaults | Isolated Delegates in that Project only |

Each error names the file, the key, and the problem. Every file is optional.

## `config.toml`

| Key                                | Default | What it sets                                                                                                      |
| ---------------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------- |
| `wake_budget`                      | `20`    | How many times other Threads' Messages can Wake a Thread before you next speak to it                              |
| `headless_idle_timeout_seconds`    | `120`   | How long a Headless Thread's Harness process stays running after a turn. `0` stops it when the turn ends          |
| `notify_command`                   | none    | A command, as an array of arguments, that regent runs for each new Attention item, with the item as JSON on stdin |
| `max_delegate_depth`               | `4`     | How many levels of Children can sit below a Thread with no Parent                                                 |
| `max_live_children`                | `8`     | How many Children that aren't archived one Thread can have                                                        |
| `question_attention_after_seconds` | `600`   | How long a Question waits for an answer before it becomes an Attention item                                       |
| `request_attention_after_seconds`  | `1800`  | How long a Request stays open before it becomes an Attention item, if the Thread serving it is idle               |

The two delegation limits apply to agents' Delegates only. Your own Delegates aren't limited.

```toml
wake_budget = 10
notify_command = ["terminal-notifier", "-title", "regent", "-message", "A Thread needs you"]
```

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
| `model`           | none     | The model. With no model anywhere, regent refuses to create the Thread     |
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

A `[roles.<name>]` table defines or overrides a Role for this Project. It takes the keys of a [Role file](#roles-name-toml).

## `roles/<name>.toml`

The file name is the Role's name. [Write a Role](../guides/write-a-role.md) builds one step by step.

| Key               | When the Role leaves it out                                          | What it sets                                                                                                            |
| ----------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `description`     | none                                                                 | One line on what the Role is for                                                                                        |
| `harness`         | the creating Thread's, then the Project's                            | `claude`, `pi`, or `codex`                                                                                              |
| `model`           | the creating Thread's if the Harness is the same, then the Project's | The model                                                                                                               |
| `permission_mode` | the creating Thread's, then the Project's                            | What the Thread may do without asking                                                                                   |
| `born`            | `tui` for Claude Code, `headless` for pi and Codex                   | `tui` or `headless`. See [Harnesses](../concepts/harnesses.md)                                                          |
| `isolation`       | `shared`                                                             | `shared` or `isolated` Workspace for a Child                                                                            |
| `layout`          | the Project's                                                        | The [Layout](#layouts) that opens the Thread's TUI. An agent's override must be a script path                           |
| `instructions`    | none                                                                 | Standing instructions, sent ahead of the Thread's first Message                                                         |
| `overridable`     | nothing                                                              | Which of `harness`, `model`, `permission_mode`, `born`, `isolation`, and `layout` an agent may change when it Delegates |

The `[launch]` table passes extra settings to the Harness:

| Key    | Default | What it sets                                                                              |
| ------ | ------- | ----------------------------------------------------------------------------------------- |
| `args` | none    | Extra command-line flags. regent refuses a flag it sets itself, and a positional argument |
| `env`  | none    | Extra environment variables. Names that start with `REGENT_` are refused                  |

The built-in `general` Role sets `isolation = "shared"` and lets an agent override every field. A global `general.toml` replaces it.

## Layouts

A Layout is a command that places an Attached TUI in Rex. Write it as a script path (`layout = "layouts/float.sh"`) or an argv (`layout = ["rex-float", "--minimized"]`). A path is absolute, `~/`, or relative to the Project's root; a bare command is found on `PATH`.

Without a Layout, the TUI opens in a new tab named after the Thread. If you asked from a tab in the Project's Rex session, the new tab goes right after yours. Otherwise it goes at the end of that session, and regent creates the session if it is missing. The new tab takes focus only when the Attach asks for focus, as yours do and an agent's doesn't.

regent runs the Layout with a JSON request on stdin. The request names the Thread, its Project and Rex session, the Rex block you asked from (`origin`), the Parent and its block when the Parent is Attached, who asked (`ben`, `agent`, or `hook:<name>`), and whether to take focus. Its `command` is the `regent attach <thread> --here` line to run: start it in the block you choose, as is, with no shell. If the Layout exits with an error, or never starts `command`, the Attach fails and an Attention item shows why.

## `.regent.toml`

A repository can carry its own Workspace defaults in a `.regent.toml` at the Project's root. It takes `workspace_provider` and the `[workspace]` keys `preset`, `branch_prefix`, and `base`, with the same meanings as in a Project file. It can't set `create` or `remove`.

## Which value wins

When two places set the same thing, the first one in each list wins.

- **A new Thread's Harness, model, and Permission mode**: a flag on `regent new` or `regent delegate`, the Role, the Thread that creates it, the Project's `[defaults]`, regent's default.
- **A Role's fields**: the Project's `[roles.<name>]` table, the global `roles/<name>.toml`. For `general` with no global `general.toml`, the built-in `general` comes last. A `[launch]` table replaces the global one whole instead of key by key.
- **Delegation limits**: the Project file, `config.toml`, regent's default.
- **Workspace settings**: the Project file, the repository's `.regent.toml`, regent's default.

An agent's Child never gets a broader Permission mode than the agent has, whatever the Role says. See [Messages, Requests, and delegation](../concepts/messages-and-delegation.md#delegate-creates-a-child-thread).

## Environment variables

| Variable            | Default                                                | What it sets                     |
| ------------------- | ------------------------------------------------------ | -------------------------------- |
| `REGENT_CONFIG_DIR` | `$XDG_CONFIG_HOME/regent`, else `~/.config/regent`     | The config directory             |
| `REGENT_STATE_DIR`  | `$XDG_STATE_HOME/regent`, else `~/.local/state/regent` | Where the Daemon keeps its state |
