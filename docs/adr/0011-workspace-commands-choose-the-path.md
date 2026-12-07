# A Workspace command chooses its own path, and repos cannot define Workspace commands

The `command` Workspace provider runs Ben's `create` command with the branch, base, Repos, and a _suggested_ path in the environment. The command chooses the Workspace path and prints it as its last line of stdout, and regent then verifies that each Repo checkout is a git worktree on the branch. t3code's `worktreeLayout` instead makes the command fill a folder that t3code chose. regent deviates so that tools that own their paths, such as wt (whose path template Ben already configures), work as presets without fighting that template. A per-repo `.regent.toml` may choose the provider, preset, and base (a branch prefix too, until ADR-0019 removed it), but may not define `create`, `remove`, or any other command. Those live only in Ben's config directory, so cloning a repo can never make regent run its code.

## Considered Options

- **t3code's contract (regent picks the path)**: rejected. The wt preset would have to pass a path that wt's own template disagrees with, and Ben's existing wt worktrees would not match.
- **Repo-defined commands, gated by Permission mode** (t3code skips repo setup scripts below full access): rejected. It is more complex, and a Child's Permission mode is a poor proxy for whether Ben trusts a repo's scripts.
