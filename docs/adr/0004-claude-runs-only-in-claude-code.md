# Claude runs only in Claude Code, so regent keeps two harnesses behind one driver interface

> Superseded in part by [ADR-0012](./0012-codex-shares-one-app-server-across-modes.md): Codex Threads run in Codex's own app-server, not in pi. The decision about Claude stands.

Ben's Claude subscription may be used only by Claude Code and Anthropic's own apps; using its OAuth inside a third-party harness such as pi violates Anthropic's terms, and enforcement began around April 2026 (checked 2026-11-29). Running the Claude Agent SDK on Ben's own plan for his own work is permitted. So Claude threads run in Claude Code (TUI or Agent SDK) and Codex threads run in pi, and regent abstracts the difference behind a per-harness driver.

## Considered Options

- **pi everywhere, with Claude as one more pi model provider**: rejected. Simpler for regent, but it breaks the subscription terms. An API key would be allowed but bills per token; the plan's monthly API credits are too small and expire monthly.
