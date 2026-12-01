# Turn boundaries come from Claude Code hooks in the Adapter, sent straight to the Daemon

Implicit Replies, nudges, the Wake budget, and Continuations all need to know when a Claude turn starts and ends, and a channel cannot see that. The Adapter plugin therefore also ships hooks: `UserPromptSubmit` opens a turn, `Stop` closes it and carries the final assistant message, and `SessionEnd` closes the session. The hooks write to a Daemon socket named in the environment regent launches with, not to the channel server, which is already gone when a TUI closes. The same hooks fire headless, so attached and headless Claude share one path. The turn-boundary spike verified all of this (`docs/research/turn-spike-findings.md`).

## Consequences

- Claude fires no hook for an interrupted turn (Esc, a declined permission prompt, `interrupt()`, a killed TUI). The Daemon keeps a turn ledger and treats a turn still open at the next prompt or at `SessionEnd` as interrupted. pi reports interruptions itself (`agent_settled{aborted}`).
- Who started a turn (Ben or an agent) comes from the transcript row matching the hook's `prompt_id` (`turnOrigin`), or from the Adapter knowing which prompts it delivered.
- A Claude session's prompt and tools are fixed by its first model request. A Role can have its sessions born in a hidden TUI, which runs a short bootstrap turn on the thread's real model and then hands off headless. If the trust dialog blocks that, regent falls back to creating the session headless and raises an Attention item. regent never edits Claude's trust records.

## Amendment: birth runs the first Message, not a bootstrap turn (ticket #11)

A hidden-TUI birth runs the Thread's first Message as the TUI's first turn, on the Thread's real model. It does not run a separate bootstrap turn. The turn spike showed that the snapshot comes from whichever request is first, and that the first Message makes the creation turn do useful work (candidate decision 7). Birth therefore waits for a Thread's first Message: a Thread created without one stays unborn until it gets one. `tui` is Claude's default in this step; it becomes a Role option with Roles. The birth's turn is recorded by the same hooks, under a `birth` Lease. A birth also falls back to Headless, with an Attention item, when Rex cannot open a terminal.
