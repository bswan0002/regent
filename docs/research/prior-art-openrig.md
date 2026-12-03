# Prior art: OpenRig, compared with regent

Written 2026-12-03 by a research agent. OpenRig was read at commit `74b4daf`. Unprefixed `path:line` citations are relative to the OpenRig repo root; `regent:` citations are relative to this repo at `029b179`. Nothing from the clone was installed, built or run. Companion notes: [Cyclops](prior-art-cyclops.md), [Orchestmux](prior-art-orchestmux.md), [Overstory](prior-art-overstory.md).

## Summary

OpenRig is https://github.com/mvschwarz/openrig: Apache-2.0, TypeScript, about 9,000 stars, v0.7.27, with pull requests past #4300. It runs unmodified Claude Code and Codex TUIs, plus pi through an RPC runner, as "seats" in tmux. Teams are YAML RigSpecs. Work goes through a queue per seat, and a queue item can be marked done only with a closure reason.

It is the closest to regent in scope, but its architecture is nearly the opposite:

- **Delivery** is a tmux paste followed by Enter (`packages/daemon/src/domain/session-transport.ts:2385-2394`). ADR-0002 rejected this, and OpenRig needs a seven-mode typing guard and pane regexes to make it work.
- **There is no Headless Mode or Attach handoff.** Every seat is a live TUI.
- **Completion is declared by the agent,** not structural as in ADR-0006.
- **There is no Workspace provider.**

## 1. Identity

- **Repo:** https://github.com/mvschwarz/openrig.
  - `gh search repos openrig` also returns unrelated projects: EpicGames/OpenRigLogic, Siryu6/OpenRig, EliasOenal/OpenRig and a guitar pedalboard OS.
  - This is the only one about Claude Code, Codex and pi teams.
  - Its satellites (openrig-studio, openrig-plugins, openrig-registry) and third-party front ends (Temikus/openrig-app, w4rc0n/herdrig) all point to it.
- **Commit:** `74b4dafa0f04f512a0596bb8a73f28e374a330c3` (2026-12-03).
- **License:** Apache-2.0.
- **Stack:** TypeScript on Node 22/24, a Hono HTTP daemon on port 7433, better-sqlite3 and tmux. It ships a `rig` CLI, a TUI, an MCP server, and a web UI in maintenance mode (`ARCHITECTURE.md`).
- **Activity:** about 9,000 stars, a commit on the day it was read, pull requests past #4300, release v0.7.27.
- **Size:** 505 files in `packages/daemon/src/domain/`, 220 migrations, and `session-transport.ts` at 5,998 lines.

**What it is.** A local daemon that runs a team, a "rig". Each member runs in tmux:

- unmodified Claude Code and Codex TUIs;
- pi and OMP, through RPC runners;
- terminals and "community harnesses".

A YAML RigSpec defines the team: pods, seats, edges and a culture file. `rig up` boots it, and snapshot/restore brings it back after a reboot. Agents coordinate with `rig send`, `rig broadcast`, `rig chatroom` and, mainly, a durable work queue per seat. A "kernel" rig's operator agent helps the user choose a team.

The queue is addressed per seat (`queue_items.destination_session`, `packages/daemon/src/db/migrations/024_queue_items.ts:22-46`), not shared as one pool, although seat pools exist. A team can still change at runtime with `rig grow`, `rig shrink` and `rig launch`, and with `rig adopt` for existing tmux sessions.

## 2. Similarities to regent

- **A daemon with durable SQLite state:** WAL mode and migrations, in `~/.openrig/openrig.sqlite`.
- **A Thread and its name ↔ a seat.** A seat has a stable address (`dev-build@starter`), and the conversation in it, the "occupant", can be replaced (`seat-handover-planner.ts:3`).
- **A Role ↔ an AgentSpec.** An `agent.yaml` sets the runtime, profiles, skills, guidance and startup files (`packages/daemon/specs/agents/development/implementer/agent.yaml`).
- **The Harness registry (ADR-0010) ↔ `RuntimeAdapter`s:** claude-code, codex, pi, omp, terminal, stub and community.
- **Turn boundaries from Claude hooks (ADR-0007).** OpenRig posts SessionStart, UserPromptSubmit, PostToolBatch, Stop, StopFailure and Notification to `/api/activity/hooks` (`assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs`).
- **pi over RPC.** OpenRig hosts `pi --mode rpc` inside a tmux pane, mirrors its events to the pane, and posts turn boundaries (`packages/daemon/src/adapters/pi-runner.ts:2-17`).
- **The context reminder ↔ managed compaction,** plus a "restore packet" of startup files.
- **Attention items ↔ `needsAttention`:** a count of things needing input, with a reason, and a derived PARKED diagnosis (`docs/reference/agent-state-taxonomy.md`).
- **Parent/Child and Delegate ↔ edges.** `delegates_to`, `spawned_by` and `escalates_to` set the launch order and how queue items escalate (`docs/reference/edge-types.md`).
- **Questions ↔ `ask-service.ts` and `human-questions.ts`,** plus a Slack gateway.
- **The lost-session re-seed ↔ successors.** A "rebuild" successor is primed from a chain of artifacts; a "fresh" one gets the startup files (`seat-handover-service.ts:176-177, 863-888`).
- **A Lease ↔ a "seat lease",** which serializes OpenRig's own writes to a pane.
- **Message outcomes ↔ outbox states:** `sending`, `held`, `complete`, `indeterminate`, `failed`, `retained` and `bridged`.

## 3. Differences

1. **Keystroke injection versus in-harness Adapters.** Default delivery is tmux `load-buffer` and `paste-buffer`, then `send-keys Enter` (`session-transport.ts:2385-2394, 3784`). It needs:
   - a seven-mode typing guard (`docs/reference/seat-delivery.md:12-25`);
   - regexes over the rendered Codex and Claude screens (`packages/daemon/src/domain/codex-pane-patterns.ts`);
   - a ranked "evidence ladder" that guesses idle or busy from hooks, the undocumented `~/.claude/sessions/<pid>.json`, screen chrome and pane sampling.
2. **Always-live TUIs versus Headless with handoff.** There is no Headless Mode and no Attach/Detach; "attach" only views an existing tmux session. Durability comes from periodic snapshots of resume tokens, which a restore relaunches (`periodic-snapshot-scheduler.ts`, and `restore-orchestrator.ts` at 3,763 lines).
3. **Predefined teams versus composable primitives.** Teams are YAML rigs and bundles, with three shipped teams and an operator agent that picks one. The daemon also builds in workflow machinery: `workflow-*.ts`, missions, SDLC waves, watchdog policies and culture files.
4. **A queue versus Requests (ADR-0006).**
   - Marking a `queue_item` done requires a closure reason: `handed_off_to`, `denied`, `canceled`, `no-follow-on`, `escalation` or `superseded` (`packages/daemon/src/domain/hot-potato-enforcer.ts:1-114`).
   - Completion is declared by the agent; regent's implicit Reply is structural.
   - Sending a message doesn't create a queue item (`README.md:205`).
5. **No Workspace provider.**
   - Seats share `cwd: "."` (`packages/daemon/specs/rigs/launch/starter/rig.yaml:17,28`).
   - A worktree is just a `worktree_path=` line in a queue item's body (`packages/daemon/src/domain/execution-view.ts:35,121`).
6. **Writes to the user's Harness config** (`README.md:220-264`):
   - trust entries in `~/.claude.json`;
   - hooks and trust hashes in `~/.codex/config.toml`;
   - guidance projected into `AGENTS.md` and `CLAUDE.md`.
7. **Surface size:** 87 top-level commands, 18 MCP tools and 220 migrations, plus Slack, Vault, bundles and a registry.

## 4. Best ideas, ranked

### 1. Deliver to an idle Claude with an `asyncRewake` Stop hook, not a channel (M, spike first)

**What OpenRig does.** The plugin registers `SessionStart`, `Stop` and `StopFailure` command hooks with `"asyncRewake": true` and `"timeout": 7200` (`packages/daemon/assets/plugins/openrig/hooks/claude.json`).

- The hook process is a background "waiter" that polls the daemon about once a second (`packages/daemon/assets/claude-hook-bridge.cjs:46`).
- When Messages are queued, the waiter writes them to stderr and exits 2. Claude then starts a turn with them in context (`claude-hook-bridge.cjs:1-13`; the daemon side is `packages/daemon/src/domain/hook-bridge.ts:1-30`).
- `UserPromptSubmit` marks a running turn, so a waiter never fires into it.
- Limits and failure handling (`hook-bridge.ts:24-30`, `docs/reference/seat-delivery.md:406-460`):
  - a waiter expires 120 s before its timeout;
  - it counts as live only while it has polled within the last 20 s;
  - it holds Messages for at most 15 minutes;
  - a batch it claimed but didn't acknowledge becomes `indeterminate`, and is never resent.
- "Slice 15" runs the same waiter in the person's own, unmanaged Claude conversation, so Replies addressed to it wake it (`claude-hook-bridge.cjs:15-34`).

The installed Claude Code 2.1.335 binary contains the string `asyncRewake`, and "asyncRewake hook exits with code 2. The hook output is appended after this prefix". The option isn't in the public hooks docs.

**Why it matters for regent.** The Attached Claude channel needs `channelsEnabled` and an `allowedChannelPlugins` entry in managed settings, which takes sudo (`regent:src/claude/doctor.ts:338-382`; ADR-0002 Consequences). It is the hardest install step. A hook-based waiter could take its place:

- **Idle Wakes.** A waiter in the existing plugin could cover these without managed settings. `regent:plugins/regent/hooks/hooks.json` already has Stop and StopFailure hooks.
- **Busy delivery** already uses `UserPromptSubmit` `additionalContext` (`regent:src/claude/turns.ts:240-252`).
- **Tools** could come from a plain MCP server, which needs no allowlist.

The channel would become optional. The "slice 15" mode also suggests waking Replies into a Claude session Ben runs outside regent.

**How regent could adopt it.**

1. Spike: does exit 2 reliably wake an Attached TUI?
2. Spike: how does the rewoken turn appear in the transcript? `regent:src/claude/turnOrigin.ts` must classify it as a regent delivery, not as Ben's turn or a turn the Harness started.
3. Spike: what happens to a waiter on Detach or `SessionEnd`?
4. Add a waiter mode beside `regent-hook.pl`, and an Adapter path in `regent:src/adapters/claude/` that maps the waiter's acknowledgement onto the Message outcome.
5. Make the doctor's allowlist check optional.

**Fit.** Fits ADR-0002 (delivery stays in the Harness, not keystrokes) and ADR-0007. It would amend ADR-0002's Consequences. **Tracked?** No.

### 2. Typed provider failures, and a usage-limit pause that resumes at the reset (M)

**What OpenRig does.**

- **It reads the typed error only.** The relay reads `StopFailure.error`, and never infers the error from text (`assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs:185-188`).
- **It parses the reset time.** For `rate_limit` only, it reads phrases such as "resets Nov 10, 4pm (TZ)" or "resets in 2h 30m", caps the result at 8 days, and forwards only the timestamp (`activity-relay.cjs:222-247`).
- **It holds the account.** The daemon holds a provider pool per account, with separate pools per `CLAUDE_CONFIG_DIR` (`packages/daemon/src/domain/provider/provider-signals.ts:270-282`). The hold works through `usage-limit-blocker` (`queue-wake-repository.ts:14, 432`).
- **It retries at the reset,** or at a configured fallback recorded as `config-fallback` (`docs/reference/claude-status-line.md`, "Claude usage-limit detection").
- **Auth and billing failures** raise attention with their own reason instead of being retried (`agent-state-taxonomy.md:62-78`).

**Why it matters for regent.**

- regent records `StopFailure` as `outcome: "failed"` and drops the error type (`regent:src/claude/turns.ts:255-266`).
- The Headless Driver maps an API 429 to a detail string (`regent:src/claude/ClaudeDriver.ts:183-195`).
- `implicitReply` skips failed turns (`regent:src/requests/requests.ts:383-395`), and nothing schedules a resume, so a Thread that hit its limit sits until `request-stalled` fires.
- Every other Thread on the same subscription then fails on its next Wake.

**How regent could adopt it.**

- Add a failure classification to each Harness registry entry: Claude's `StopFailure.error` and the SDK's `api_error_status`, Codex app-server errors, and pi RPC errors.
- Add a hold keyed by account in the Inbox (`regent:src/headless/inbox.ts`).
- Send a "resume after limit" Automatic Continuation that doesn't count against the crash-loop cap.
- Add an Attention kind in `regent:src/attention/attention.ts`.
- Keep the timer in the outbox, per #343.

**Tracked?** No.

### 3. Timed self-wakes as a primitive (S–M)

**What OpenRig does.**

- `rig queue create|block|update --wake-after <duration>` parks a work item with a one-shot timer (`packages/cli/src/commands/queue.ts:1745, 2190, 2423`; `queue-repository.ts:3518-3537`).
- The documented "watch" recipe is that primitive plus the agent's own judgement: the daemon keeps the record and the timer, and the agent decides what to do (`docs/reference/keeping-a-watch.md:14-27, 84-100`).
- A separate scheduler runs recurring reminders (`watchdog-scheduler.ts:55`).

**Why it matters for regent.** The Daemon has no way to Wake a Thread later. Claude's `ScheduleWakeup` works only while that process lives (`regent:src/claude/turnOrigin.ts:12-20`), and pi and Codex have nothing like it.

**How regent could adopt it.** Add `regent send <thread> --after 30m`, and the matching agent tool: a Message with a not-before time, held in the Inbox and released by an outbox timer. Two choices are open:

- whether it spends Wake budget (probably yes);
- whether `stop` and `archive` cancel it.

**Fit.** Fits, if it stays "a Message delivered later"; skip OpenRig's watchdog policy engine. **Tracked?** No; #343 is a prerequisite.

### 4. Deliberately replacing a session, or switching its Harness, under a stable Thread (M, or L for a Harness switch)

**What OpenRig does.** `rig seat handover <seat> --source fresh|fork|rebuild --reason …` gives a seat a new conversation, and keeps its address and queue rows. It requires a reason, and supports a dry run (`seat-handover-planner.ts:3-80`; `seat-handover-service.ts:863-888`). `seat-runtime-switch-service.ts` uses the same machinery to change a seat's harness or account. Messages queued for the old occupant fail; they aren't typed into the new one (`seat-delivery.md:430-431`).

**Why it matters for regent.** regent already re-seeds a session from the Thread's record, but only when the session is lost. As a verb, it would let Ben escape a session that has hit its context limit, while keeping the Thread name, its tree and its Requests. It would also allow switching Harness, which is impossible today: a Thread keeps one Harness for life.

**How regent could adopt it.** A `regent reseed <thread> [--harness] [--fork]` that only Ben can run, built on the lost-session path from #14. A Harness switch also needs an ADR amendment, which is a one-way door for Ben.

**Tracked?** Not as a verb.

### Also noted

- **`rig adopt`** (`session-fingerprinter.ts`, `claim-service.ts:295`) suggests `regent adopt <harness> <session-id>`. The transcript-tip and on-hold rules already cover a session that might still be live. Not tracked; M.
- **Escalating stalled work to the orchestrator before the human** (`queue-wake-ladder.ts:22-56`; `edge-types.md`). regent can already express this as a post-attention Hook (ADR-0015), and a documented recipe would cover it. The invariant is worth quoting: "the row carries the obligation exactly-once; the wake is at-least-once … retries the nudge, never the content" (`queue-wake-ladder.ts:28-30`).

## 5. Ideas regent should not copy

- **Keystroke delivery and its scaffolding:** the typing guard, draft detection and pane regexes. OpenRig's own hook bridge is a retreat from it.
- **The activity evidence ladder,** including its rule that a signal is trusted after 50 agreeing observations.
- **Mandatory closure reasons, and completion the agent declares.**
- **Built-in workflows:** missions, SDLC waves, watchdog policies, culture files, and an operator that picks the team.
- **Writing trust and hooks into `~/.codex/config.toml` and `~/.claude.json`,** and projecting guidance into the repository.
- **Predeclared YAML topologies as the entry point.**

## 6. Confidence and gaps

- **High confidence** in the architecture claims: tmux delivery, the queue schema, the hook bridge and the usage-limit path. Each was read in source at the cited lines.
- **`asyncRewake`** is confirmed only through strings in the installed Claude Code binary. It isn't in the public hooks docs, and it wasn't run. OpenRig calls related fields internal (`seat-delivery.md:461-463`). Unverified:
  - how the rewoken turn appears in the transcript, and which origin it gets;
  - how it behaves under the Agent SDK in Headless Mode.

  Idea 1 needs a spike before any commitment.

- **Codex `codex queue --thread … --resume`** (`claude-hook-bridge.cjs:23-31`) wasn't checked against a Codex binary.
- **Coverage was selective,** given 505 domain files. The TUI, web UI, Slack gateway, bundles and workflow engine weren't read in depth.
- **regent's gaps** were checked against its code, and by searching all issues (`gh issue list --state all --search`) for these keywords: timer, schedule, rate limit, usage limit, compact, snapshot, restore, queue, escalat, asyncRewake and allowedChannelPlugins. An issue worded differently could have been missed.
