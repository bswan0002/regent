# A Thread outside any Project runs where it was created

A Thread created outside every Project's directories belongs to no Project. It runs in the directory it was created in, for life. regent doesn't infer a Project from the enclosing git repository's root. Inference guesses wrong in exactly the cases where a guess surprises you: a monorepo, a dotfiles repository in `~`, or a scratch folder inside another repository. A git worktree of a Repo a Project declares still belongs to that Project, as an isolated Workspace does: that identifies a Repo Ben declared, rather than guessing a Project for a directory he never named. Not guessing keeps every Project feature opt-in: Workspaces, a Rex session, per-Project Roles, Hooks, and limits. Threads outside any Project share one namespace, addressed as `:name` (`~/name` before ADR-0019). Their Children share the Parent's directory, because there is no Workspace provider to make an isolated one.

## Considered Options

- **Refuse, and require a declared Project** (regent before this ADR): dropped. A three-line file per directory before the first Thread is friction for one-off work. t3code has the same rule, since its projects are folders added once in its UI.
- **Infer a Project from the git root**: rejected for the reason above.
- **A Project optional throughout the code**: rejected. Internally, Threads outside any Project sit in one built-in Project with no root, so the code downstream never handles a missing Project.
