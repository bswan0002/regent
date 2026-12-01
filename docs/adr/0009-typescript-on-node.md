# The Daemon, CLI, and Adapters are TypeScript on Node 24

The Claude Agent SDK, which drives Headless Claude Threads, exists only in TypeScript and Python, and pi extensions must be TypeScript. Writing the Daemon, the CLI, and both Adapters in TypeScript keeps the Daemon-Adapter protocol in one shared codebase and lets t3code be ported pattern for pattern. They run on Node ≥ 24.10, which runs `.ts` directly by stripping types. Node is the runtime the Agent SDK targets and the runtime t3code's server and tests use (Effect, `@effect/vitest`, the built-in `node:sqlite`), so its layers and test harness port unchanged. State lives in one SQLite database through `node:sqlite`. The Claude hook command stays a tiny standalone script, so Node's startup time never touches the per-event hook budget.

## Considered Options

- **Bun**: the first choice, and dropped. The Agent SDK failed to load on Bun 1.1.7 (a missing `crypto` export) and needed 1.4.5, which makes every SDK upgrade a compatibility risk on the path every Headless Claude Thread depends on. The relay spike's channel server also hit Bun buffering piped stdin and firing spurious `close` events, which falls on a stdio MCP server. Porting t3code to Bun would also mean replacing `@effect/vitest` and its SQLite layer. Bun's advantages (faster startup, a single compiled executable) don't matter for a CLI that a person types or for a Daemon that runs for hours.
- **Rust**: rejected. A Rust Daemon would need a Node sidecar for the Agent SDK or a hand-written client for Claude Code's undocumented stream-json protocol, and the protocol types would be duplicated across two languages. Rust's strengths (one static binary, Ratatui) matter less for a single-machine personal tool whose work is waiting on processes and I/O. Ben reads TypeScript, not Rust, which matters when debugging the Daemon.

## Consequences

The thread-manager TUI is a client of the CLI and event stream, so its language stays open until it is built.

Amended: the minimum is Node ≥ 24.15, the first Node 24 release whose bundled SQLite (3.51.3) has the WAL-reset fix that regent's worker-thread SQLite client needs (`docs/research/async-sqlite.md`).

Amended (build step 4): the thread-manager TUI is Ink on Node, in this repo, as a client of the Daemon socket. It imports the protocol Schemas directly, so there is no second language and no duplicated protocol types. Claude Code's own TUI is built on Ink.
