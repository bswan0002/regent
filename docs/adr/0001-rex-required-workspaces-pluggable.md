# Rex is required and is the only UI; workspaces are pluggable and wt is optional

regent ships no chat UI. Ben talks to agents in each harness's native TUI (Claude Code, pi), and regent opens those TUIs, and its own thread-manager TUI, in Rex. Rex is a hard dependency, so regent drives it directly (blocks, splits, floating panes, events) and does not abstract it behind a terminal-agnostic launcher. Worktrees are the opposite: a pluggable workspace provider creates them, so someone without wt can install regent. Plain `git worktree` and a user command are built in, and wt is a configured command.

## Considered Options

- **A regent chat UI (t3code's approach)**: rejected. It would reimplement two mature TUIs and lose their features (slash commands, skills, extensions) each time the harnesses ship something new.
- **A terminal-agnostic launcher seam (Rex, tmux, or "print the command")**: rejected. Configurable Rex layouts (split sizes, side panes, floating panes) are the point of the product, and a lowest-common-denominator launcher cannot express them.
- **Requiring wt for worktrees**: rejected. wt is Ben's preference, not a requirement for other users.

## Consequences

Layouts are configuration. regent ships one default Layout, and any Layout can instead be a user command that places the TUI with Rex itself (ADR-0013). A multi-repo workspace is one directory containing a checkout of each repo. That simplification can be revisited if a harness needs a primary repo plus extra directories.
