# Projects and workspaces

A project is the code a group of Threads works on: one git repository, or several that change together. A workspace is the one directory a Thread runs in. Most Threads share the project's directory. A Thread whose work could collide with others' can get an isolated one.

## A project is a file

Each project is one file, `projects/<name>.toml`, in Regent's config directory (`~/.config/regent` by default). It names the root directory, any other repos, and the project's defaults, such as [harness](../reference/glossary.md#harness), model, and Rex session. `regent project add` declares the repository you're in, with any defaults you pass as flags. Edit the file for everything else. [Config files](../reference/config.md) lists every key.

`regent project list` shows every project. A project whose file has a mistake is disabled, and the list and any command run against it name the file, key, and problem.

Rename a project with `regent project rename`, which moves its Threads too: they record it by name, so a file renamed by hand leaves them behind. `regent project rm` removes one once its Threads are archived.

## Regent finds the project from where you are

A bare Thread name means a Thread of the project whose root or repo holds your current directory. Address one in another project as `project:name`. A git worktree of a repo, such as an isolated workspace, counts as that repo's. When projects nest, the deepest one wins. Agents never need it.

## Threads outside any project

Run `regent new` or `regent delegate` outside every project, and Regent says the Thread belongs to no project. It runs in that directory for life, and archiving never touches it. Inside a project, you can't opt out.

Only global [roles](../reference/glossary.md#role), limits, and [hooks](../reference/glossary.md#hook) apply. A child shares its [parent](../reference/glossary.md#parent)'s directory, and a TUI you [attach](../reference/glossary.md#attach) opens beside your tab.

Address one as `:name`. Outside every project, a bare name looks among these first, then in every project if exactly one has it. `regent list` shows `~` as their project, and `regent tui` groups them under No project.

Regent never recreates a missing directory: the Thread waits for it, with an [attention item](../reference/glossary.md#attention-item).

## When a Thread gets its own workspace

A Thread gets one of two workspaces:

- **Shared**. Its [parent](../reference/glossary.md#parent)'s workspace, or the project's directory for a Thread with no parent, where each sees the other's changes at once. Run from another worktree of the project without `--project`, `regent new` refuses a shared Thread.
- **Isolated**. A new workspace on a branch of its own, so its edits can't collide with anyone else's. The branch is the Thread's name, such as `feat/login`. If that branch is taken, both get `-2`. Renaming the Thread renames a branch Regent made that you haven't pushed; `regent show` lists a branch that differs from the name. `--branch` checks out a branch you name instead, including one that already exists. A worktree already on that branch becomes the Thread's workspace.

The Thread's role chooses. `--isolation` on `regent new` or `regent delegate` overrides it, as far as the role allows an agent to. The built-in `general` role shares.

The project's workspace provider decides how an isolated workspace is made. Set it with `workspace_provider` in the project file, or in a repo's `.regent.toml`:

| Provider                     | What an isolated workspace is                                                                                                               |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `git-worktree` (the default) | A git worktree of each repo, on the Thread's branch, new from the latest commit of the Thread that created it, or from the project's `base` |
| `command`                    | Whatever your own `create` and `remove` commands make. `preset = "wt"` uses Worktrunk (`wt`)                                                |
| `shared`                     | No isolation: every Thread shares the workspace                                                                                             |

## When a workspace is made and removed

`regent new` and an isolated [delegate](../reference/glossary.md#delegate) return once the workspace exists. If it can't be made, they fail. In a [batch](../reference/glossary.md#batch), only that task fails.

Archiving a Thread removes its isolated workspace only if nothing would be lost: no uncommitted files, and a branch merged or pushed. Otherwise Regent keeps it and raises an [attention item](./attention-and-inbox.md). Removing a workspace deletes its branch in each repo where the branch is merged, whoever made it.

## What you can do

| To                                     | Run                                                 |
| -------------------------------------- | --------------------------------------------------- |
| Act on a Thread from anywhere          | `regent <command> <project>:<name>`                 |
| Rename a project and move its Threads  | `regent project rename <name> <new-name>`           |
| Remove a project once it's archived    | `regent project rm <name>`                          |
| Give a child its own workspace         | `regent delegate --isolation isolated <task>`       |
| Work on a branch that already exists   | `regent new --isolation isolated --branch <branch>` |
| Remove a workspace that archiving kept | `regent workspace rm <thread>`                      |
| Remove it even with unsaved work       | `regent workspace rm <thread> --force`              |

`--force` deletes uncommitted files for good, and keeps the branch.
