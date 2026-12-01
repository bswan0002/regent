# regent

Harness-agnostic agent orchestrator. Agents run as durable threads: headless by default, with handoff to the native Claude Code or pi TUI in a Rex tab and back. Worktrees come from wt (Worktrunk).

## Agent skills

### Issue tracker

Issues live in GitHub Issues for `bswan0002/regent`, managed with the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root, created lazily. See `docs/agents/domain.md`.
