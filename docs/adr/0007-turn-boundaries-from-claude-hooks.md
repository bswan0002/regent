# Turn boundaries come from Claude Code hooks in the Adapter, sent straight to the Daemon

Implicit Replies, nudges, the Wake budget, and Continuations all need to know when a Claude turn starts and ends, and a channel cannot see that. The Adapter plugin therefore also ships hooks: `UserPromptSubmit` opens a turn, `Stop` closes it and carries the final assistant message, and `SessionEnd` closes the session. The hooks write to a Daemon socket named in the environment regent launches with, not to the channel server, which is already gone when a TUI closes. The same hooks fire headless, so attached and headless Claude share one path. The turn-boundary spike verified all of this (`docs/research/turn-spike-findings.md`).

## Consequences

- Claude fires no hook for an interrupted turn (Esc, a declined permission prompt, `interrupt()`, a killed TUI). The Daemon keeps a turn ledger and treats a turn still open at the next prompt or at `SessionEnd` as interrupted. pi reports interruptions itself (`agent_settled{aborted}`).
- Who started a turn (Ben or an agent) comes from the transcript row matching the hook's `prompt_id` (`turnOrigin`), or from the Adapter knowing which prompts it delivered.
- A Claude session's prompt and tools are fixed by its first model request. A Role can have its sessions born in a hidden TUI, which runs a short bootstrap turn on the thread's real model and then hands off headless. If the trust dialog blocks that, regent falls back to creating the session headless and raises an Attention item. regent never edits Claude's trust records.

## Amendment: birth runs the first Message, not a bootstrap turn (ticket #11)

A hidden-TUI birth runs the Thread's first Message as the TUI's first turn, on the Thread's real model. It does not run a separate bootstrap turn. The turn spike showed that the snapshot comes from whichever request is first, and that the first Message makes the creation turn do useful work (candidate decision 7). Birth therefore waits for a Thread's first Message: a Thread created without one stays unborn until it gets one. `tui` is Claude's default in this step; it becomes a Role option with Roles. The birth's turn is recorded by the same hooks, under a `birth` Lease. A birth also falls back to Headless, with an Attention item, when Rex cannot open a terminal.

## Amendment: Threads are born Headless, and the hidden TUI is retired (ticket #208)

This supersedes the hidden-TUI birth in the consequences above and in the #11 amendment. On Claude Code 2.1.334, a session's tools, skills, and MCP servers follow the process that runs each turn, and only the system prompt still follows the process that created the session (`docs/research/sdk-birth-parity-2.1.334.md`). A session born in a hidden TUI lost the TUI's tools at its first Headless turn, and a session born Headless gets them whenever it is Attached. So the hidden TUI gave nothing for its cost: about 5 s and a Rex session per birth, and a stall on the trust dialog. A Thread's first Message now births it Headless, and `born` is gone from Roles, `regent new`, and Delegate. A Role that still sets it is disabled with an error that says why. A Thread is still born in a visible TUI when it is Attached before its first turn (`regent new --attach`, or a `pre-start` Hook that Attaches). The only lasting difference of a Headless birth is the SDK's system prompt, which lacks Claude Code's identity line and the guidance for the TUI's own tools.

## Amendment: the hook waits 1 s for the Daemon's answer, and tests wait longer (ticket #81)

The hook waits for the Daemon's answer only so that hook events reach the Daemon in the order Claude fired them, and so that `SessionStart` can print the context the answer carries. Claude Code blocks the turn while the hook runs. The wait stays 1 s in production: the Daemon answers a healthy hook in about a millisecond (the turn spike measured 0–1.3 ms), and a call the hook stops waiting for still runs and commits, because the Daemon does not cancel a call when its client closes. A longer wait would buy nothing on a healthy Daemon and would hold every turn on a wedged one.

Until #81 the wait was shorter than it looked. The deadline counted whole seconds (Perl's `time`), so a welcome that arrived just after a second ticked over left no time for the result. Under load the hook then gave up after a few milliseconds. It now uses a monotonic clock with fractions of a second.

Tests set `REGENT_HOOK_TIMEOUT` (seconds) to wait almost as long as a test may run. A test reads a hook's effect once the hook exits, so the hook's exit must mean the Daemon committed the event, however slow a loaded machine makes the Daemon. Only tests set it.
