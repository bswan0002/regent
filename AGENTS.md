# regent

Harness-agnostic agent orchestrator. Agents run as durable threads: headless by default, with handoff to the native Claude Code or pi TUI in a Rex tab and back. Worktrees come from wt (Worktrunk).

## Two ways to hurt Ben's machine

Adapted from t3code's AGENTS.md.

1. **Killing by pattern.** Kill only a pid you captured when you spawned it. Never `pkill -f`, `pgrep | kill`, or `kill` a pid found by matching a name or path: Ben runs his own Daemons, Claude sessions, and Codex app-servers beside yours, and your own process has the worktree path in its argv.
2. **Writing to the live install.** `~/.local/state/regent` is Ben's real Daemon state; `~/.codex/config.toml` and `~/.codex/hooks.json` are his Codex setup; his Rex sessions are his. Reading them is fine. Tests and experiments use their own state directory and scratch Rex sessions. A deliberate change to the live install belongs to the agent whose role or Request grants it, today the lead: it makes the change, then logs what it changed and how to undo it on the open review log (`gh issue list --search "Review log in:title"`). Any other agent puts the change in its Reply, with the exact steps, for the agent that holds the grant.

## Primitives, not workflows

regent is composable primitives, in the Unix tradition. What a user wants to happen (where a pane opens, when a reviewer runs, what an advisor does) lives in their Roles, Layout commands, and skills whose scripts compose the `regent` and `rex` CLIs. regent's part is a CLI and Layout request that make that composition easy. Where Rex can do something, call Rex for it and leave its vocabulary in Rex. ADR-0013 has the reasoning.

## Commands

Run the toolchain through Vite+ (`vp`), not pnpm, which `vp` delegates to. In a fresh worktree, run `vp i` first. `vp check` checks format and lint, and `vp check --fix` fixes what it can. Run any other package.json script as `vp run <script>`.

CI owns the full test suite. While you work, run the test files your change touches, `vp test run <files>` (add `-t "<name>"` for a large file), and `vp run typecheck`. For tests in `plugins/regent/tests`, run `claude plugin test plugins/regent`. The pre-commit hook formats, lints, and runs knip. Then push to the pull request and read CI's result. Run the whole suite locally only when your Request or Ben asks for it.

In a test, drain, don't poll. After a command, `yield* world.drain()` (`drain` from `bootDaemon` in test/harness.ts) waits for the Daemon's effects, including follow-ups; `drain({ advance: true })` steps the TestClock to retries and timers. To show something did not happen, drain, then assert it did not. A drain still waiting at its deadline, under the test timeout, fails with `DrainStalled`, which names the effects still running and the `held` count you declared: await a held effect's milestone, then pass `held`. For a Driver event, await the fake process's `handled`, then drain. Daemon work timers start in the outbox. Quiet attach watches keep their next check in memory and their pending row for recovery. Drain reaches both schedules and skips future quiet checks until a command commits. Drain cannot see an Ink frame or another process; for those, use the real-time waits in test/realWait.ts, with a reason that names the work.

The full suite is about seven minutes of CPU, which CI splits across runners, and a Mac shares with other agents' suites. regent has no counterpart to t3code's `check:changed`: most source files are imported by most test files, so picking tests by import graph runs nearly the whole suite again (#266).

When a ticket pins behaviour with removal experiments (break one rule, run the related tests, see what goes red, as #628 did), run the experiments in parallel: each in its own APFS clone of the worktree (`cp -cR`, which shares node_modules on disk), about four at a time, since other agents' suites share this Mac. One after another, #628 took two hours.

## Agent skills

The skills in `.agents/skills/` are regent's own, forked from mattpocock/skills: edit them directly. See `.agents/skills/README.md`.

### Issue tracker

Issues live in GitHub Issues for `bswan0002/regent`, managed with the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root, created lazily. See `docs/agents/domain.md`.

### User docs

The public site at regent.benswanson.dev is built from `docs/user/` only. Before you add or edit a page there, read `docs/user/CONTRIBUTING.md` for the content rule and word limits.

## Prior art

Before you design or build a component, find its counterpart in prior art. Read it in `.repos/`, where each reference repo is a read-only clone pinned to one commit:

- Worktrunk (github.com/max-sixty/worktrunk), in `.repos/worktrunk`, for extension points, Hooks, configuration layering, and composing CLIs.
- OpenCode (github.com/anomalyco/opencode), in `.repos/opencode`, the default for terminal interaction design and visual conventions: layout, keys, focus, dialogs, colour, and status display. Read `packages/tui`, the TUI it ships; `packages/cli-rs` is an unshipped Rust port of it.
- t3code (github.com/pingdotgg/t3code), in `.repos/t3code`, for everything else. Its pin is the commit `docs/research/t3code-vs-regent.md` studied.

Follow the counterpart, or record why regent deviates in the spec, the ticket, or an ADR. `vp run sync:repos` creates or updates the clones; run it in a fresh worktree. Never edit or import from `.repos/`. Copied code keeps its license notice: see `THIRD_PARTY_NOTICES.md`.
