# Projects and Workspaces

A Project is the code a group of Threads works on: one git repository, or several that change together. A Workspace is the one directory a Thread runs in. Most Threads share the Project's own directory. A Child doing work that could collide with someone else's gets an isolated Workspace of its own.

## A Project is a file you write

Each Project is one file, `projects/<name>.toml`, in regent's config directory (`~/.config/regent` by default). It names the Project's root directory and, for a multi-repo Project, each Repo. It also sets the Project's defaults: Harness, model, Permission mode, default Role, Rex session, and Layout. See [Config files](../reference/config.md) for every key.

A Project with a mistake in its file is disabled, and other Projects keep working. A command run against it reports the file, the key, and the problem.

## regent finds the Project from where you are

Commands that act on a Thread take `--project`. Without it, regent uses the Project whose root or Repo holds your current directory. When Projects nest, the deepest one wins. Outside every Project, a Thread name still works if exactly one live Thread in any Project has it.

An isolated Workspace sits beside the Repo, not inside it. Run a command from there with `--project`. Agents never need the flag, because each one acts in its own Thread's Project.

## When a Thread gets its own Workspace

A Thread you create with `regent new` runs in the Project's directory. A Child created by Delegate gets one of two Workspaces:

- **Shared**. Its Parent's Workspace. Parent and Child see each other's changes as they happen.
- **Isolated**. A new Workspace on a branch of its own, so its edits can't collide with anyone else's.

`regent delegate --isolation` chooses, and otherwise the Child's Role does. The built-in `general` Role shares.

The Project's Workspace provider decides how an isolated Workspace is made. Set it with `workspace_provider` in the Project file, or in a Repo's `.regent.toml`:

| Provider                     | What an isolated Workspace is                                                                                                   |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `git-worktree` (the default) | A git worktree of each Repo, on a new branch from the latest commit of the Thread that created it, or from the Project's `base` |
| `command`                    | Whatever your own `create` and `remove` commands make. `preset = "wt"` uses Worktrunk (`wt`)                                    |
| `shared`                     | No isolation: every Child shares the Workspace                                                                                  |

## What you'll see

An isolated Delegate returns once its Workspace exists, and the Child gets its task only then. If the Workspace can't be made, the Delegate fails and no Child is left behind. In a Batch, only that task fails, and the other Children keep working.

When you archive a Thread with an isolated Workspace, regent removes the Workspace only if nothing would be lost: no uncommitted files, and a branch that is merged or pushed. Otherwise it keeps the Workspace and raises an [Attention item](./attention-and-inbox.md) that names it.

## What you can do

| To                                     | Run                                           |
| -------------------------------------- | --------------------------------------------- |
| Act on a Project from anywhere         | `regent <command> --project <name>`           |
| Give a Child its own Workspace         | `regent delegate --isolation isolated <task>` |
| Keep a Child in its Parent's Workspace | `regent delegate --isolation shared <task>`   |
| Remove a Workspace that archiving kept | `regent workspace rm <thread>`                |
| Remove it even with unsaved work       | `regent workspace rm <thread> --force`        |

`--force` deletes uncommitted files and an unmerged branch. That work is lost.
