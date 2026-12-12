# Projects and workspaces

A project is the code a group of [Threads](../reference/glossary.md#thread) works on: one git [repository](../reference/glossary.md#repo), or several that change together. A workspace is the one directory a Thread runs in. Most Threads share the project's directory. A Thread whose work could collide with others' can get an isolated one.

## A project is a file

Each project is one file, `projects/<name>.toml`, in Regent's config directory (`~/.config/regent` by default). It names the root directory, any other repos, and defaults such as [harness](../reference/glossary.md#harness) and model. `regent project add` declares the repository you're in. [Config files](../reference/config.md) lists every key.

A project whose file has a mistake is disabled, and commands run against it name the problem.

Rename a project with `regent project rename`, which moves its Threads too; a file renamed by hand leaves them behind.

## Regent finds the project from where you are

A bare Thread name means a Thread of the project that holds your current directory, the deepest one when projects nest. Address one in another project as `project:name`.

## Threads outside any project

Run `regent create` outside every project, and the Thread belongs to no project. It runs in that directory for life, and archiving never touches it. Only global [roles](../reference/glossary.md#role), limits, and [hooks](../reference/glossary.md#hook) apply.

Address one as `:name`. `regent list` shows `~` as its project.

Regent never recreates a missing directory: the Thread waits for it, with an [attention item](../reference/glossary.md#attention-item).

## When a Thread gets its own workspace

A Thread gets one of two workspaces:

- **Shared**. Its [parent](../reference/glossary.md#parent)'s workspace, or the project's directory, where each sees the other's changes at once. It stays there if it moves to another parent.
- **Isolated**. A new workspace on its own branch, so its edits can't collide. The branch is the Thread's name, unless `--branch` names another, including one that already exists.

The Thread's role chooses. `--isolation` on `regent create` overrides it, as far as the role allows an agent to. The built-in `general` role shares.

The project's [workspace provider](../reference/glossary.md#workspace-provider) decides how an isolated workspace is made. Set it with `workspace_provider` in the project file, or in a repo's `.regent.toml`:

| Provider                     | What an isolated workspace is                                                    |
| ---------------------------- | -------------------------------------------------------------------------------- |
| `git-worktree` (the default) | A git worktree of each repo, on the Thread's branch                              |
| `command`                    | Whatever your own `create` and `remove` commands make. `preset = "wt"` uses `wt` |
| `shared`                     | No isolation: every Thread shares the workspace                                  |

## When a workspace is made and removed

`regent create` returns once an isolated workspace exists, and fails if it can't be made. In a [batch](../reference/glossary.md#batch), only that task does.

Archiving a Thread removes its isolated workspace only if no other live Thread works there and nothing would be lost: no uncommitted files, and a branch merged or pushed. Otherwise Regent keeps it and raises an attention item.

## What you can do

| To                                     | Run                                                    |
| -------------------------------------- | ------------------------------------------------------ |
| Act on a Thread from anywhere          | `regent <command> <project>:<name>`                    |
| Rename a project and move its Threads  | `regent project rename <name> <new-name>`              |
| Remove a project once it's archived    | `regent project rm <name>`                             |
| Give a Thread its own workspace        | `regent create --isolation isolated <task>`            |
| Work on a branch that already exists   | `regent create --isolation isolated --branch <branch>` |
| Remove a workspace that archiving kept | `regent workspace rm <thread>`                         |
| Remove it even with unsaved work       | `regent workspace rm <thread> --force`                 |

`--force` deletes uncommitted files for good, and keeps the branch.
