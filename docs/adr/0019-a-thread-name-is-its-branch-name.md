# A Thread's name is its branch's name, so addresses use a colon

An isolated Workspace's branch is the Thread's name, with no prefix: Regent does not impose a branch naming scheme (#750). A team that names branches by ticket, such as `CLDYFE-4739-send-inventory-export-id`, names the Thread the same, and `feat/login` names both a Thread and its branch. A name taken already gets `-2`, `-3`. `--branch` on `regent new` and `regent_delegate` starts an isolated Thread on a branch whose name differs from its own; one that exists is checked out, never suffixed, and refused while a worktree has it.

So a Thread name follows git's branch-name rules (`git check-ref-format --branch`), checked in process: it may hold `/`, has no length cap, and never holds `:`. Addresses therefore separate the Project with a colon, which git forbids in a branch: `project:name`, and `:name` for a Thread outside any Project, whose Project part is empty. A bare name still means the caller's own Project. The `/` and `~/` forms stop working, with a message that names the new syntax: Regent's users are few, so a clean break costs less than a parser that guesses whether `a/b` is a Project and a name or one name. Project names keep their rule, which allows neither `/` nor `:`.

Removing a workspace (`regent workspace rm`, archive) deletes its branch only where the branch is merged, in each repo by that repo's own merged state, whoever made it (#752). `--force` removes a checkout with uncommitted files and always keeps the branch: force drops the checkout, never commits. A branch never counts as merged into itself, as when `--branch` names the configured base. A Thread started on an existing branch therefore loses none of its commits. #751 first recorded whether Regent created the branch and deleted only those; that asked the wrong question, was one flag per workspace rather than per repo, and is gone.

## Considered Options

- **Keep `branch_prefix`, and let it be empty** (the proposal on #750): rejected. A prefix is still a scheme Regent imposes by default, and a Thread whose name holds no `/` cannot match a branch that does.
- **A separate `branch_name` setting**: rejected for the same reason: the name already names the work.
- **Keep `/` addresses, and forbid `/` in Thread names**: rejected. `feat/login` is the commonest branch shape.
