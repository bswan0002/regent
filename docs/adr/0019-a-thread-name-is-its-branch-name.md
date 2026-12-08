# A Thread's name is its branch's name, so addresses use a colon

An isolated Workspace's branch is the Thread's name, with no prefix: Regent does not impose a branch naming scheme (#750). A team that names branches by ticket, such as `CLDYFE-4739-send-inventory-export-id`, names the Thread the same, and `feat/login` names both a Thread and its branch. A name taken already as a branch gets `-2`, `-3`, and so does the Thread, so the two stay equal (#780). `--branch` on `regent new` and `regent_delegate` starts an isolated Thread on a branch whose name differs from its own; one that exists is checked out, never suffixed, and refused while a worktree has it.

So a Thread name follows git's branch-name rules (`git check-ref-format --branch`), checked in process: it may hold `/`, has no length cap, and never holds `:`. Addresses therefore separate the Project with a colon, which git forbids in a branch: `project:name`, and `:name` for a Thread outside any Project, whose Project part is empty. A bare name still means the caller's own Project. The `/` and `~/` forms stop working, with a message that names the new syntax: Regent's users are few, so a clean break costs less than a parser that guesses whether `a/b` is a Project and a name or one name. Project names keep their rule, which allows neither `/` nor `:`.

Removing a workspace (`regent workspace rm`, archive) deletes its branch only where the branch is merged, in each repo by that repo's own merged state, whoever made it (#752). `--force` removes a checkout with uncommitted files and always keeps the branch: force drops the checkout, never commits. A branch never counts as merged into itself, as when `--branch` names the configured base. A Thread started on an existing branch therefore loses none of its commits. #751 first recorded whether Regent created the branch and deleted only those; that asked the wrong question, was one flag per workspace rather than per repo, and is gone.

## Keeping them equal (#780)

The name and the branch stay equal after creation too. A collision suffixes the Thread's name with its branch, choosing a name free among live Threads as well; a generated name such as `worker-1` moves to the next free counter instead. `regent rename` renames the branch with `git branch -m` in every repo when the branch is the Thread's name, Regent made it, and no repo has it tracking an upstream. The new name is refused when a repo or another Thread's workspace has it as a branch. A pushed branch, or one `--branch` checked out, keeps its name: renaming it would break a push or take a branch Regent does not own. The rename succeeds and says so, and `regent show` lists a branch that differs from the name.

Whether Regent made the branch is recorded per Thread (`workspace_branch_made`), the one question #752's removed flag still answers: a Thread from before the record keeps its branch's name. Removal still asks only whether the branch is merged.

Commands that address a Thread no longer take `--project`: the address names the project, as `project:name`. The flag fails with the address it meant. `--project` stays where it picks a project for something new, or a project to list.

## Considered Options

- **Keep `branch_prefix`, and let it be empty** (the proposal on #750): rejected. A prefix is still a scheme Regent imposes by default, and a Thread whose name holds no `/` cannot match a branch that does.
- **A separate `branch_name` setting**: rejected for the same reason: the name already names the work.
- **Keep `/` addresses, and forbid `/` in Thread names**: rejected. `feat/login` is the commonest branch shape.
