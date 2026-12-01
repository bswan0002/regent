# regent

Harness-agnostic agent orchestrator. Agents run as durable threads: headless by default, with handoff to the native Claude Code or pi TUI in a Rex tab and back. Worktrees come from wt (Worktrunk).

## Agent skills

### Issue tracker

Issues live in GitHub Issues for `bswan0002/regent`, managed with the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root, created lazily. See `docs/agents/domain.md`.

## Prior art

Before you design or build a component, find its counterpart in t3code (github.com/pingdotgg/t3code): read it in `.repos/t3code`, a read-only clone pinned to the commit `docs/research/t3code-vs-regent.md` studied. Follow it, or record why regent deviates in the spec, the ticket, or an ADR. `pnpm sync:repos` creates or updates the clone; run it first in a fresh worktree. Never edit or import from `.repos/`. Copied t3code code keeps its MIT notice: see `THIRD_PARTY_NOTICES.md`.
