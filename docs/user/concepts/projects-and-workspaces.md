# Projects and Workspaces

A Project is the code a group of Threads works on: one git repository, or several that change together. A Workspace is the one directory a Thread runs in. Most Threads share the Project's directory. A Child whose work could collide with others' can get an isolated one.

## A Project is a file you write

Each Project is one file, `projects/<name>.toml`, in regent's config directory (`~/.config/regent` by default). It names the root directory, any other Repos, and the Project's defaults, such as Harness, model, and Rex session. See [Config files](../reference/config.md) for every key.

A Project whose file has a mistake is disabled, and a command run against it names the file, key, and problem.

## regent finds the Project from where you are

Commands that act on a Thread take `--project`. Without it, regent uses the Project whose root or Repo holds your current directory. A git worktree of a Repo, such as an isolated Workspace, counts as that Repo's. When Projects nest, the deepest one wins. Agents never need it.

## Threads outside any Project

Run `regent new` or `regent delegate` outside every Project, and regent says the Thread belongs to no Project. It runs in that directory for life, and archiving never touches it. Inside a Project, you can't opt out.

Only global Roles, limits, and Hooks apply. A Child shares its Parent's directory, and a TUI you Attach opens beside your tab.

Address one as `~/name`. Outside every Project, a bare name looks among these first, then in every Project if exactly one has it. `regent list` shows `~` as their Project, and `regent tui` groups them under No Project.

regent never recreates a missing directory: the Thread waits for it, with an Attention item.

## When a Thread gets its own Workspace

A Thread from `regent new` runs in the Project's directory. A Child gets one of two Workspaces:

- **Shared**. Its Parent's Workspace, where each sees the other's changes at once.
- **Isolated**. A new Workspace on a branch of its own, so its edits can't collide with anyone else's.

`regent delegate --isolation` chooses, and otherwise the Child's Role does. The built-in `general` Role shares.

The Project's Workspace provider decides how an isolated Workspace is made. Set it with `workspace_provider` in the Project file, or in a Repo's `.regent.toml`:

| Provider                     | What an isolated Workspace is                                                                                                   |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `git-worktree` (the default) | A git worktree of each Repo, on a new branch from the latest commit of the Thread that created it, or from the Project's `base` |
| `command`                    | Whatever your own `create` and `remove` commands make. `preset = "wt"` uses Worktrunk (`wt`)                                    |
| `shared`                     | No isolation: every Child shares the Workspace                                                                                  |

## When a Workspace is made and removed

An isolated Delegate returns once its Workspace exists. If it can't be made, the Delegate fails. In a Batch, only that task fails.

Archiving a Thread removes its isolated Workspace only if nothing would be lost: no uncommitted files, and a branch merged or pushed. Otherwise regent keeps it and raises an [Attention item](./attention-and-inbox.md).

## What you can do

| To                                     | Run                                           |
| -------------------------------------- | --------------------------------------------- |
| Act on a Project from anywhere         | `regent <command> --project <name>`           |
| Give a Child its own Workspace         | `regent delegate --isolation isolated <task>` |
| Remove a Workspace that archiving kept | `regent workspace rm <thread>`                |
| Remove it even with unsaved work       | `regent workspace rm <thread> --force`        |

`--force` deletes uncommitted files and an unmerged branch for good.
