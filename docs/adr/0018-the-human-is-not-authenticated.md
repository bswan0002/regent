# Regent does not authenticate the human; the permission mode contains the agent

> **Superseded** by [ADR-0020](0020-agents-have-the-users-reach.md) (#762): an agent now has the user's reach, and the agent variables carry identity for attribution only. The rules below no longer hold.

Regent treats a `regent` run with no agent variables (`REGENT_THREAD`, `REGENT_TOKEN`) as the user, and the Daemon takes human-only commands from any connection that says it is the CLI. This guards against a well-behaved agent acting as the user by mistake. It is not a security boundary against one that tries (#490): an agent that unsets its variables is the user. What contains an agent is its harness's permission mode and sandbox, which decide whether the agent's shell can run that command at all:

- Codex, in every mode but `bypassPermissions`: its sandbox keeps the shell off the Daemon's socket.
- Claude in `manual` or `acceptEdits`: the shell command needs an approval, so the user sees it. In `dontAsk` it is refused. In `auto`, Claude's classifier judges it.
- Claude or Codex in `bypassPermissions`, and every pi Thread (pi has no permission prompts): the agent runs as the user with no OS sandbox. It can already write Regent's database and config, or read any credential the user's own processes could, so no check inside Regent would hold.

So the rules Regent states (agents never answer approvals, a Thread's permission mode is never broader than its creator's, only the user resets a Wake budget) hold for agents whose shells their harness gates, and for every agent that uses `regent` as intended.

## Considered Options

- **A human credential**: the Daemon issues one only to the user's own terminal sessions, and human-only commands require it. Rejected: an agent that can run arbitrary commands as the user can read it wherever the user's processes can, and one that can't is already stopped by its harness. Attached TUIs run in the user's own terminal (ADR-0003), which is where such a credential would live. t3code's CLI does the same: it mints its own session from secrets on the user's filesystem.
- **OS isolation for agents**, such as a separate Unix user or a sandbox Regent controls: rejected. It is a large project, it is each harness's own job, and an attached TUI runs as the user.
