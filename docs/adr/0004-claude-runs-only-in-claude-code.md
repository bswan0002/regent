# Claude runs only in Claude Code

Ben's Claude subscription may be used only by Claude Code and Anthropic's own apps; using its OAuth inside a third-party harness such as pi violates Anthropic's terms, and enforcement began around April 2026 (checked 2026-11-29). Running the Claude Agent SDK on Ben's own plan for his own work is permitted. So Claude threads run in Claude Code (TUI or Agent SDK), never in pi, and regent abstracts the difference between Harnesses behind a per-harness driver. Codex runs in its own app-server (ADR-0012).

## Considered Options

- **pi everywhere, with Claude as one more pi model provider**: rejected. Simpler for regent, but it breaks the subscription terms. An API key would be allowed but bills per token; the plan's monthly API credits are too small and expire monthly.
