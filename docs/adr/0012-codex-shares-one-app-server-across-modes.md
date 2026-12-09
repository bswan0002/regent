# Codex is a third Harness, with Headless and Attached sharing one app-server

Codex Threads are fully supported, Headless and Attached. The Daemon runs one `codex app-server --listen unix://…` per Codex Thread, using regent's own `codex` binary (never Ben's managed shared daemon). Attach opens `codex resume <thread-id> --remote unix://… -C <workspace>` in a Rex tab as a second client of that same process, and Detach is the TUI exiting. So a Codex Thread needs no Lease handoff, no process restart, and no hidden-TUI birth: the opposite of Claude and pi (ADR-0003). The spike behind this is `docs/research/codex-spike-findings.md`. Ben ratified its 12 candidate decisions on 2026-11-30, summarized here:

- The Thread record stores Codex's `thread.id`. The Lease stays, and Codex's own one-writer lock is a backstop, failing a second writer loudly instead of forking.
- The Turn ledger comes from app-server events in both Modes. regent tags the turns it starts, and an untagged turn is Ben's and resets the Wake budget.
- Delivery uses Codex's native `turn/start`, `thread/queue/add`, and `turn/steer`. The Adapter is a stdio MCP server set in the thread's config, identified per call by thread id. No push channel is needed.
- Approvals: `auto` maps to `on-request` + `workspace-write` + `auto_review`. While a TUI is attached, the Daemon leaves Approvals to Ben in the TUI; while Headless, an Approval raises an Attention item. `manual` maps to `untrusted` + `workspace-write` + `user` (settled with the Driver, #59): approving doesn't widen the sandbox, so `read-only` would leave a `manual` Thread unable to write even with Ben's approval. The full table is in `src/codex/policy.ts`.
- An interrupt also stops the turn's background terminals, through `thread/backgroundTerminals/clean` (the method behind the TUI's `/stop`, found with the Driver, #59), and otherwise kills the app-server, which the next delivery starts again.
- regent doesn't depend on Codex hooks, because the app-server events cover them. Codex writing project trust for each new Workspace is accepted.
- Model and effort are passed on every resume. regent has no effort setting, so a Codex Thread's model carries one after `@` (`gpt-6-luna@low`); without it, Codex's configured effort applies. (Superseded by #808: effort is a Thread field of its own, and a migration split the `@` suffix off.)

## Considered Options

- **Codex in pi**, as ADR-0004 first planned: dropped. Attach would need the Claude and pi handoff, and Codex's own app-server already gives delivery, turn events, and a TUI that joins the running process.
- **Headless only**: rejected. The shared process makes Attach cheaper for Codex than for any other Harness.
- **The Claude and pi handoff model (stop the Headless process, then start the TUI)**: rejected. It's unnecessary when the TUI can be a client of the running app-server.
- **Codex hooks for turn boundaries**: rejected. They need persisted trust in Ben's `~/.codex/config.toml`, or a "dangerous" bypass flag, and the app-server events already give the same boundaries.
