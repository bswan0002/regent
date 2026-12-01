# Threads run headless and hand off to the native TUI on attach

Every agent is a durable thread owned by the regent daemon. By default the daemon drives the harness headless (the Claude Agent SDK; `pi --mode rpc`). Attaching stops the headless process and opens the native TUI on the same harness session in a Rex tab; detaching resumes it headless. A lease guarantees one process per harness session, because two processes resuming one session fork its transcript.

## Considered Options

- **Adapters only (agents live only while their TUI is open)**: rejected. Ben wants to close a TUI and have the agent keep working.
- **Headless only (t3code's model)**: rejected. Ben wants the real TUIs, and ADR-0001 rules out a regent chat UI.

## Consequences

The handoff spike (2026-11-30, `docs/research/handoff-spike-findings.md`) confirmed that sessions round-trip in both directions on both harnesses, and that two writers silently fork a session, with the next open following the newest branch. The lease is therefore mandatory, and handing off means waiting for the other process to exit, not just go idle. A Claude session created headless keeps the SDK's system prompt and tool set for life, so the Daemon must create Claude sessions with the `claude_code` preset.
