# Under the hood

The rest of this site covers what you see and decide. This page is for when you want to know how Regent works.

## The architecture in a paragraph

One long-lived process, the [daemon](reference/glossary.md#daemon), owns every Thread. The first `regent` command you run starts it, and every later command talks to it over a local socket. It records everything a Thread does in a local database, so a Thread outlives any terminal, TUI, or daemon restart. A Thread runs on a [harness](reference/glossary.md#harness): Claude Code, pi, Codex, or OpenCode. [Headless](reference/glossary.md#headless), a small host process drives the harness's own programmatic interface (the Claude Agent SDK, pi's RPC mode, Codex's app-server, or OpenCode's server) and reports to the daemon. The host outlives a daemon restart, so a running turn does too. [Attached](reference/glossary.md#attached), the harness's native TUI runs in a Rex tab, and a small Regent adapter inside it (a Claude Code plugin, a pi extension, or an MCP server for Codex and OpenCode) reports back to the daemon and delivers Messages. A Thread is only ever in one place at a time, so a handoff between modes never runs two copies of the same agent.

## The debt to t3code

Regent owes a large debt to [t3code](https://github.com/pingdotgg/t3code) by T3 Tools. Its orchestration engine is the main inspiration for Regent's daemon, and its harness drivers are the main reference for Regent's. Regent studies t3code for nearly every component and copies its patterns, and sometimes its code, under t3code's MIT license. Regent is an independent project, not affiliated with or endorsed by T3 Tools, Inc.

## Ask your own agent

For anything deeper, let your coding agent read the source. Clone the repository, open your agent in it, and give it this prompt:

```text
You're in a clone of regent, an orchestrator that runs coding agents
(Claude Code, pi, Codex, OpenCode) as durable Threads, headless or attached in Rex.
Help me understand how it works. Start with README.md, docs/glossary.md
for the vocabulary, and docs/design.md for the design decisions. The code
is in src/, one file per concern: src/inbox.blood decides what happens to a
Message, src/daemon.blood runs the daemon, and src/cli.blood lists the
commands. Answer my questions from the code, cite file paths and line
numbers, and say when something is designed but not built yet.

My question: <what you want to know>
```
