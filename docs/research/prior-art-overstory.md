# Prior art: Overstory, compared with regent

Written 2026-12-03 by a research agent. Overstory was read at commit `ff38f3f`. Unprefixed `path:line` citations are relative to the Overstory repo root; `regent:` citations are relative to this repo at `029b179`. Nothing from the clone was installed, built or run. Companion notes: [OpenRig](prior-art-openrig.md), [Cyclops](prior-art-cyclops.md), [Orchestmux](prior-art-orchestmux.md).

## Summary

**Overstory** (github.com/jayminwest/overstory, MIT, TypeScript on Bun, about 1,315 stars) is a multi-agent orchestrator with SQLite mail, worktrees and tiered watchdogs. It is archived. The only stated reason is "Project has reached end of life; active development continues in Warren". Warren is the same author's self-hostable control plane for sandboxed cloud agents. The repo's own docs suggest why it moved:

- A direction doc says "pane scraping is fundamentally lossy".
- Another plans containers, one machine per swarm.
- `STEELMAN.md` is the author's own case against swarms: about 6.7× the tokens for a 2-hour speedup, merge conflicts as the normal case, and too much infrastructure.

**Watchdog tiers.**

| Tier        | What it does                                                                                                                                                                                                             |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0           | A mechanical loop every 30 s. An agent counts as stalled after 5 minutes with no activity, then climbs one level a minute: warn, nudge, AI triage, kill. A kill also sends a synthetic `worker_died` mail to the parent. |
| 1           | One `claude -p` call that classifies the agent's log by substring match.                                                                                                                                                 |
| 2           | An opt-in LLM monitor agent.                                                                                                                                                                                             |
| In the turn | A 10-minute no-event timer kills the process.                                                                                                                                                                            |

**Mail.** One table with a single `read` flag. The hook path marks mail read when it injects it, so delivery is at most once. The headless path redelivers mail until a turn succeeds, with no cap. Agents bash-polled their mail, so Overstory added a regex detector for that.

**Worktrees.** One per agent, rolled back if creation fails. Cleanup always force-removes, because Overstory writes its own files into each worktree. regent's rule of keeping a worktree unless it is clean and merged is better.

## 1. Identity

- **Repo:** https://github.com/jayminwest/overstory. It is the only match: other repos named "overstory" are a Jetpack Compose kit (block/overstory), a Rust crate and school projects. The sibling repo `jayminwest/os-eco` groups it with Mulch, Seeds and Canopy, which Overstory calls as CLIs.
- **Commit:** `ff38f3f76f084abcc34f519bcaa69580f6e53cf1` (2026-05-28), "docs: mark overstory as no longer maintained / archived".
- **License, language, size:** MIT. TypeScript on Bun with `bun:sqlite`. About 126k lines under `src/`, tests included. The last release was 0.11.0 (2026-05-02).
- **Activity:** created 2026-02-12, last push 2026-05-28, `archived: true`. About 1,315 stars and 210 forks.
- **Why archived:** README.md:9 and the archiving commit point to Warren, created 2026-05-08, which describes itself as "Run coding agents like infrastructure, not terminal sessions." There is no post-mortem. The pressures show in three docs:
  - `docs/direction-ui-and-ipc.md`: tmux pane scraping is lossy, so Overstory moved to headless stream-json.
  - `docs/direction-multi-swarm-and-containers.md`: one machine per swarm.
  - `STEELMAN.md`: §2 cost, §6 merge conflicts, §7 infrastructure, §12 restart loops.
- **What it is:** `ov` turns one Claude session into a hierarchy.
  - **Agents:** a coordinator, then leads, then scouts, builders, reviewers and mergers, plus an optional monitor agent.
  - **Worktrees:** workers are "slung" into worktrees on branches named `overstory/<agent>/<task>`.
  - **Mail:** messages travel as SQLite mail, delivered by Claude hooks in tmux mode, or by a poller in headless mode. The poller spawns one `claude -p --resume` process per turn. Headless has been the default since 0.10.
  - **Supervision and merging:** a tiered watchdog runs over the agents, and a FIFO merge queue uses a four-tier conflict resolver with AI at the top tiers.
  - **Other:** `ov serve` is a web UI. It lists 11 runtimes but is Claude-first.

## 2. Similarities to regent

- **Agent session row → Thread.** `AgentSession` (`src/types.ts:233-255`) has `parentAgent`, `depth` and an early-pinned `claudeSessionId`. These map to regent's Thread, Parent and Harness session.
- **Mail → Message and Inbox.** The table is in `src/mail/store.ts:54-67`: indexes on `(to_agent, read)` and `thread_id`, WAL, and a 5 s `busy_timeout`.
- **`ov mail reply` → Request and Reply.** A reply is threaded by `thread_id` (`src/mail/client.ts:203-230`). It is only another message, with no open or ended state.
- **`worker_done` "terminal mail" → the implicit Reply.** Overstory relies on the agent remembering to send it. It detects a "clean exit without terminal mail" afterwards (`src/agents/turn-runner.ts:1249-1262`).
- **A synthetic `worker_died` mail to the parent → the Daemon failing Requests whose responder dies.** See `src/watchdog/daemon.ts:556-620` and `turn-runner.ts:1299-1320`. It was added after leads blocked forever (overstory-c111, `types.ts:333-341`).
- **`decision_gate` exempts an agent from stall escalation → `request-stalled` exempts a responder with open outgoing Requests or Questions.** See `daemon.ts:891-908` and `regent:src/requests/requests.ts:692-720`.
- **The headless loop batches all unread mail into one turn → a Wake with batched delivery.** See `src/agents/headless-mail-injector.ts:131-166`. Overstory polls every 2 s.
- **The turn lock → a Lease.** It is an in-process mutex plus a SQLite lease, stolen when the holder's pid is dead (`src/agents/turn-lock.ts:1-19`).
- **A CAS state matrix → event-sourced deciders.** See `src/sessions/store.ts:43-51`. regent's engine is stricter.
- **Spawn limits → the Wake budget, Hook depth and the crash-loop cap.** `maxDepth`, `maxAgentsPerLead` and `maxConcurrent` are in `src/commands/sling.ts:688-691,775`.
- **A worktree validated after `git worktree add`, and rolled back on failure → an isolated Workspace.** See `src/worktree/manager.ts:54-155`. regent already does this (`regent:src/workspaces/workspaces.ts:5-12`).
- **Persistent roles are exempt from staleness** (`src/watchdog/health.ts:120-136`). In regent an idle orchestrator is never "stalled" anyway, because the check is keyed on Requests.

## 3. Differences

- **No handoff.** Headless or tmux is chosen at spawn (`--no-headless`), and a live session never moves between them.
- **Workflow is baked into the core:** fixed capabilities, typed protocol mail (`src/types.ts:276-307`), a merge queue and resolver, run-completion detection, and coordinator exit triggers. regent rejects these (ADR-0013, ADR-0015).
- **Two mail paths with opposite guarantees:**
  - The hook path marks mail read when it injects it (`src/mail/client.ts:173-179`), so delivery is at most once.
  - The headless path marks mail read only after a turn exits 0 (`headless-mail-injector.ts:150-160`), so delivery is at least once, with no cap.
  - Neither path records an outcome per Message.
- **Signals are text tokens:**
  - Triage reads the model's reply with `includes("retry")`, checked before "terminate" (`src/watchdog/triage.ts:192-205`).
  - A pane counts as busy if it shows "esc to interrupt" (`src/commands/nudge.ts:52-54`).
- **Agents bash-polled their mail,** so Overstory added a regex backstop (`src/agents/mail-poll-detect.ts`). regent's Wake removes the need.
- **Six SQLite files and no engine.** A schema migration is detected by substring-searching the `CREATE TABLE` SQL (`src/mail/store.ts:80-149`).
- **Killing by name went wrong.** An empty `tmux kill-session -t ""` prefix-matched and killed every session (`daemon.ts:489-497`, overstory-74ce). This is the hazard in rule 1 of regent's AGENTS.md.
- **Breadth over depth:** 11 runtimes, against regent's 3 done deeply.

## 4. Best ideas, ranked

### 1. Detect a turn that is open but silent (M)

**What Overstory does.** It catches a hung turn in two places:

- **In the turn:** a per-turn timer resets on every parser event. After 10 minutes with no event it sends SIGTERM, then SIGKILL. The agent becomes a zombie and its parent gets `worker_died` (`src/agents/turn-runner.ts:126-135, 926-963, 1299-1320`). The code comment says why: "Otherwise a hung claude (Anthropic API stall, deadlock) hangs the runner forever."
- **Tier 0:** an agent is stale after 5 minutes and a zombie after 10, measured from `lastActivity` (`health.ts:114-158`, `src/config.ts:82-95`). It prefers `RuntimeConnection.getState()` with a 5 s timeout (`daemon.ts:750-800`). That returns idle, working or error, plus `currentTool` (`src/runtimes/types.ts:81-115`).

**Why it matters for regent.** regent doesn't detect an open turn that makes no progress:

- `stalledRequests` excludes any responder with an open turn (`regent:src/requests/requests.ts:702`).
- Driver activity is "Live activity for Peek only. Not recorded." (`regent:src/headless/Driver.ts:160-165`, `regent:src/headless/Supervisor.ts:365-367`).

So a Headless SDK stream or Codex app-server that hangs mid-turn can't be seen, and its requester waits forever.

**How regent could adopt it.**

- Add a `turn-silent` Attention kind.
- The Supervisor keeps, per Thread, the time of the last Driver event and whether a tool is running.
- It opens the item after `turn_silent_after_seconds` with no event. The item resolves on the next event, or when the turn ends.
- Skip Attached Threads.
- Suppress the check during a tool call, or give it a longer threshold: Claude's stream emits nothing during a long Bash call. Overstory's 10-minute default is a guess, sized "to span long tool calls".
- **Don't kill.** Let a `post-attention` Hook decide the remedy.
- For tests, follow `request-stalled`'s fiber pattern (`regent:src/requests/RequestsModule.ts:37-41`). This relates to #343.

**Tracked?** Not by any open issue. #49 covered idle responders only.

### 2. Steer an Attached Claude TUI mid-turn through a `PostToolUse` hook (M, spike first)

**What Overstory does.** It runs `ov mail check --inject --debounce 500` on PostToolUse, which feeds mail into the running turn after each tool call (`templates/hooks.json.tmpl:49-60`, `src/commands/mail.ts:157-175`).

**Why it matters for regent.** Steering works only for "Headless, or Attached pi and Codex" (`regent:src/requests/RequestsModule.ts:16-17`; GLOSSARY "Delivery mode"). regent's plugin has no PostToolUse hook (`regent:plugins/regent/hooks/hooks.json`). So a Reply, or a `--mode steer` Message, to an Attached Claude Parent waits for the end of its turn.

**How regent could adopt it.** The Daemon answers a PostToolUse hook with any waiting steer-requested Messages and Request endings as `additionalContext`, and marks those Messages steered. UserPromptSubmit already does this for quiet Messages (`regent:src/claude/turns.ts:225-252`).

The cost is ADR-0007's 1 s wait (#81) on every tool call while the Daemon is wedged. A flag file the Daemon writes, which the hook checks with a single `stat`, would avoid it.

**Spike first.** Confirm three things:

- that PostToolUse `additionalContext` works in both the TUI and the SDK;
- how it renders;
- that the Turn ledger doesn't count it as a new prompt.

**Fit.** Fits ADR-0002, since delivery stays in the Harness. **Tracked?** No; #8 used Driver tool boundaries for Headless only.

### 3. The escalation ladder as a Hook recipe (S)

**What Overstory does.** It climbs one level per minute from `stalledSince` (`daemon.ts:912-930, 1115-1255`):

1. warn;
2. nudge ("appears stalled… report status");
3. Tier 1 triage, at most 3 per tick;
4. terminate: abort or kill the process tree, mark a zombie, write a mulch failure record and send `worker_died`.

Fresh activity resets the ladder (`daemon.ts:975-980`). Tier 2 is an LLM monitor agent that follows "warn, nudge twice, escalate" (`agents/monitor.md`, `src/commands/monitor.ts`). `daemon.ts:16` still marks Tier 2 "not yet implemented" in code.

**How regent could adopt it.**

- Ship `docs/user/examples/hooks/nudge-stalled.sh`. On `request-stalled` or `turn-silent` it runs `regent send` once, and can pipe `regent show --json` to `claude -p` to write a note for Ben.
- Document it in `docs/user/guides/compose-workflows.md`.

ADR-0015 already limits the restart loops Overstory suffered (STEELMAN §12): a Hook can't reset the Wake budget, and the causation depth stops at 8.

**Fit.** Fits as a recipe. Built into the Daemon it would conflict with ADR-0013 and ADR-0015. **Tracked?** No.

### 4. `git merge-tree` conflict prediction (S, low priority)

**What Overstory does.** `src/merge/predict.ts:1-12` uses `git merge-tree --write-tree` to list conflicting files without side effects.

**For regent.** It could enrich `workspace-kept` or the `post-request-end` Hook payload. The fit is weak: merging is a workflow, and wt probably already reports conflicts. Prefer passing wt's answer through. **Tracked?** No.

## 5. Ideas regent should not copy

- **A built-in task workflow:** capabilities, `dispatch`, `assign` and `merge_ready` mail, the merge queue and exit triggers. STEELMAN §8 calls this "coordination theater".
- **Killing on silence or on an AI verdict.** About 8 minutes after the last activity an agent is dead, even mid-tool. Triage decides by substring, so "can't retry, terminate" matches "retry" first.
- **AI merge tiers.**
  - Auto-resolve keeps the agent's side of every conflict, and tier 4 reimplements the change (`src/merge/resolver.ts:1-12`).
  - Overstory issue #131 reports a review that was "blindly" accepted and merged.
- **Forced worktree removal.**
  - `worktree remove --force` plus `branch -D` (`src/commands/worktree.ts:253-258`) is needed only because Overstory writes overlay files into each worktree's `.claude/`.
  - Overstory issue #103 reports that the merge commits all uncommitted code.
- **Mail marked read on injection,** and redelivery with no cap.
- **Pane scraping and `tmux send-keys`** (`nudge.ts:41-60`).
- **Liveness by `kill(pid, 0)`, and stealing leases from dead pids** (`health.ts:66-74`, `turn-lock.ts:17`). Pid reuse makes both unsafe.
- **Breadth over depth:** 11 shallow runtimes, 4 sibling tools and 6 SQLite files.

## 6. Confidence and gaps

- **High confidence:** the mail schema and semantics, the watchdog tiers, the turn-runner stall timer, the worktree lifecycle and the archive facts. Each was read in source.
- **Not verified:**
  - Overstory's behaviour at runtime.
  - Claude Code's PostToolUse `additionalContext` (idea 2).
  - Whether wt already predicts conflicts (idea 4).
- **Archive reason:** "end of life; continues in Warren" is the only stated reason. The rest is inferred from the direction docs and STEELMAN. Warren's source wasn't read.
- **Not read in depth:** the web UI, the non-Claude runtimes, metrics and cost tracking, and the full resolver.
- **Weak point of idea 1:** the gap rests on `stalledRequests` and the unrecorded Driver activity. A search of regent's `src/headless`, `src/claude`, `src/pi` and `src/codex` found no turn-level timeout.
