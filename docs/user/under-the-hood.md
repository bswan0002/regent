# Under the hood

The rest of this site covers what you see and decide. This page is for when you want to know how regent works.

## The architecture in a paragraph

One long-lived process, the Daemon, owns every Thread. The first `regent` command you run starts it, and every later command talks to it over a local socket. It records everything a Thread does in a local database, so a Thread outlives any terminal, TUI, or Daemon restart. A Thread runs on a Harness: Claude Code, pi, or Codex. Headless, the Daemon drives the Harness's own programmatic interface (the Claude Agent SDK, pi's RPC mode, or Codex's app-server). Attached, the Harness's native TUI runs in a Rex tab, and a small regent Adapter inside it (a Claude Code plugin, a pi extension, or an MCP server for Codex) reports back to the Daemon and delivers Messages. A Thread is only ever in one place at a time, so a handoff between Modes never runs two copies of the same agent.

## Design decisions

The reasoning behind each choice is in an Architecture Decision Record (ADR) on GitHub:

- [Rex is required and is the only UI; workspaces are pluggable and wt is optional](https://github.com/bswan0002/regent/blob/main/docs/adr/0001-rex-required-workspaces-pluggable.md)
- [Attached sessions receive messages through in-harness adapters, not typed keystrokes](https://github.com/bswan0002/regent/blob/main/docs/adr/0002-in-harness-adapters-not-keystroke-injection.md)
- [Threads run headless and hand off to the native TUI on attach](https://github.com/bswan0002/regent/blob/main/docs/adr/0003-headless-threads-with-native-handoff.md)
- [Claude runs only in Claude Code, so regent keeps two harnesses behind one driver interface](https://github.com/bswan0002/regent/blob/main/docs/adr/0004-claude-runs-only-in-claude-code.md)
- [Requests and Replies, not Tasks, carry delegated work](https://github.com/bswan0002/regent/blob/main/docs/adr/0006-requests-not-tasks.md)
- [Turn boundaries come from Claude Code hooks in the Adapter, sent straight to the Daemon](https://github.com/bswan0002/regent/blob/main/docs/adr/0007-turn-boundaries-from-claude-hooks.md)
- [The Daemon is written with Effect; the Adapters stay plain TypeScript](https://github.com/bswan0002/regent/blob/main/docs/adr/0008-effect-in-the-daemon.md)
- [The Daemon, CLI, and Adapters are TypeScript on Node 24](https://github.com/bswan0002/regent/blob/main/docs/adr/0009-typescript-on-node.md)
- [Harnesses are a built-in registry, not a closed set](https://github.com/bswan0002/regent/blob/main/docs/adr/0010-harnesses-are-a-built-in-registry.md)
- [A Workspace command chooses its own path, and repos cannot define Workspace commands](https://github.com/bswan0002/regent/blob/main/docs/adr/0011-workspace-commands-choose-the-path.md)
- [Codex is a third Harness, with Headless and Attached sharing one app-server](https://github.com/bswan0002/regent/blob/main/docs/adr/0012-codex-shares-one-app-server-across-modes.md)

All of them are in [`docs/adr/`](https://github.com/bswan0002/regent/tree/main/docs/adr). The project's vocabulary is in [`GLOSSARY.md`](https://github.com/bswan0002/regent/blob/main/GLOSSARY.md).

## The debt to t3code

regent owes a large debt to [t3code](https://github.com/pingdotgg/t3code) by T3 Tools. Its orchestration engine is the main inspiration for regent's Daemon, and its harness drivers are the main reference for regent's. regent studies t3code for nearly every component and copies its patterns, and sometimes its code, under t3code's MIT license. regent is an independent project, not affiliated with or endorsed by T3 Tools, Inc.

## Ask your own agent

For anything deeper, let your coding agent read the source. Clone the repository, open your agent in it, and give it this prompt:

```text
You're in a clone of regent, an orchestrator that runs coding agents
(Claude Code, pi, Codex) as durable Threads, Headless or Attached in Rex.
Help me understand how it works. Start with README.md, GLOSSARY.md for
the vocabulary, and docs/adr/ for the design decisions. The code is in
src/: the CLI in src/cli, the Daemon in src/daemon, and one directory
per concern. Answer my questions from the code, cite file paths and line
numbers, and say when something is designed but not built yet.

My question: <what you want to know>
```
