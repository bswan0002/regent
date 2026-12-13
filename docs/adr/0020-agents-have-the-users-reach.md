# An agent has the user's reach; the harness's permission mode is the only gate

> **Amended** by #887: a role no longer limits what an agent's create overrides. This ADR kept the `overridable` list as the user's own config. It is removed, with no replacement: a role supplies defaults, and an explicit argument wins, whoever creates. The list had to be edited before an agent could follow a request such as "start an Opus medium advisor", so it stopped what the user asked for more often than it saved a cost. A role that still sets `overridable` is disabled, as for any unknown key, so delete the key before the upgrade: without it, the older Regent only refuses an agent's overrides.

An agent's shell runs every `regent` command the user's does, on any Thread in any Project (#762). The agent variables (`REGENT_THREAD`, `REGENT_TOKEN`) carry identity for attribution only: a command an agent runs is recorded as its Thread, never as the user, and only the user's own attach makes a TUI theirs. Whether the agent may run the command at all is its harness's permission mode, the only gate: Claude's approvals or classifier, Codex's sandbox, or nothing for `bypassPermissions` and pi. Every agent on Regent can already open a Rex pane and run the command there, so a refusal inside Regent was pretense, and it cost agents real work: a lead that could not archive a Thread it did not create, restart the Daemon after a merge, or answer an approval it was asked to.

So Regent drops every rule that limited an agent's reach. ADR-0018 listed three, and the code held more:

- Human-only commands: `approve`, `deny`, `set`, `budget --reset`, `cancel`, `daemon stop` and `restart`, `attach --here`, `wait`, `tui`, `init`, `project add`, `rename` and `rm`, and `workspace rm`. The Daemon no longer takes some commands only from the CLI.
- The descendant scope: an agent may rename, archive, unarchive, settle, unsettle, attach, detach, and stop any Thread, not only its descendants, and an attach no longer needs the agent to be attached itself. An attached agent's attach still opens beside its own block.
- The permission cap: a Thread an agent creates gets the mode its role, flags, or Project say, as the user's does, even one broader than the agent's.
- An agent answers any question, reads and lists any Request, cancels any Thread's wait, and interrupts a Thread that waits for an approval.

What stays is what guards against accidents, whoever runs the command: a TUI the user typed in lately, or opened, is not closed without `--force` (#566); delegation limits count every agent's Threads (#600); a Thread does not stop itself or answer its own question. Hooks keep their limits (ADR-0015): a hook still may not answer for the user or lift a guardrail, and a Thread a hook creates is still capped by the Thread whose event ran it.

## Considered Options

- **Agents act as the user only by mistake** (ADR-0018, now superseded): Regent refused human-only commands and out-of-scope Threads in an agent's shell, and said plainly that this was no security boundary, since an agent that unset its variables was the user. Dropped: a guard that stops only a well-behaved agent from doing what the user wants is friction, not safety. The user who wants an agent kept from a command says so in its permission mode, where every other command is decided.
- **A human credential**: the Daemon issues one only to the user's terminals. Still rejected, for ADR-0018's reason: an agent that runs arbitrary commands as the user can read it, and one that can't is already stopped by its harness.
- **OS isolation for agents**: still rejected; it is each harness's job.
