# The daemon, CLI, and adapters are TypeScript on Bun

The Claude Agent SDK, which drives headless Claude threads, exists only in TypeScript and Python, and pi extensions must be TypeScript. Writing the daemon, CLI, and both adapters in TypeScript on Bun keeps the daemon-adapter protocol in one shared codebase and lets t3code's orchestration core be ported pattern for pattern. State lives in one SQLite database. The Agent SDK needs a recent Bun: it fails to load on Bun 1.1.7 and runs on 1.4.5.

## Considered Options

- **Rust**: rejected. A Rust daemon would need a Node/Bun sidecar for the Agent SDK or a hand-written client for Claude Code's undocumented stream-json protocol, and the protocol types would be duplicated across two languages. Rust's strengths (one static binary, Ratatui) matter less for a single-machine personal tool whose work is waiting on processes and I/O. Ben reads TypeScript, not Rust, which matters when debugging the daemon.

## Consequences

The thread-manager TUI is a client of the CLI and event stream, so its language stays open until it is built.
