# Prior art: Orchestmux, compared with regent

Written 2026-12-03 by a research agent. Orchestmux was read at commit `b6c9a1c` (v0.7.0); unprefixed `path:line` citations are relative to the Orchestmux repo root, and `regent:` citations are relative to this repo at `029b179`. Nothing from the clone was installed, built or run. Companion notes: [OpenRig](prior-art-openrig.md), [Cyclops](prior-art-cyclops.md), [Overstory](prior-art-overstory.md).

## Summary

Orchestmux is a small CLI: about 1,100 lines of TypeScript, MIT, 7 stars, last push 2026-09-04. It has no daemon. A coordinator agent opens a tmux pane per worker agent CLI and relaunches the pane with each task. The worker reports by running `orchestmux done` from its own shell, and the coordinator blocks in a `wait` that polls SQLite.

- **Taking over a pane** means typing into it. That works only for `claude` and `codex`, which run as interactive TUIs; the other agents run one-shot print modes, so a person can only watch.
- **There is no hand-back.** Each `dispatch` kills the process and starts a fresh conversation, so there is no session continuity at all.
- **The biggest weakness:** a worker is "done" only if it calls `done` itself or its pane dies (`preamble.ts:59`). A TUI worker that forgets never exits, so the coordinator waits forever. regent's implicit Reply from the Turn ledger avoids this (ADR-0006, ADR-0007).
- **Keystroke injection was tried and dropped** for the same races ADR-0002 cites. The dead code is at `tmux.ts:326-349`, and the reason is at `agents.ts:17-23`.

## 1. Identity

- **Repo:** https://github.com/layl-labs/orchestmux. `gh search repos orchestmux` returns only this repository. Its description reads "dispatch tasks to Claude Code, Codex, Kimi, OpenCode, or Gemini workers and block until they actually report back".
- **Commit:** `b6c9a1cc4da54ee5da2deef88a8b23e65c6e16e5` (2026-09-04, v0.7.0).
- **License and stack:** MIT. TypeScript on Node ≥ 22.13, with no runtime dependencies; it uses `node:sqlite`.
- **Activity:** created 2026-07-22, last push 2026-09-04. 7 stars, 0 forks, one author. It went from v0.1 to v0.7 in about six weeks and has been quiet since.
- **Size:**

  | File              | Lines | Holds               |
  | ----------------- | ----- | ------------------- |
  | `src/cli.ts`      | 1073  | every command       |
  | `src/db.ts`       | 215   | the schema          |
  | `src/tmux.ts`     | 353   | the tmux wrapper    |
  | `src/agents.ts`   | 174   | the agent registry  |
  | `src/preamble.ts` | 61    | the worker prompt   |
  | `src/trust.ts`    | 269   | directory pre-trust |

  It also ships a Claude Code plugin: `skills/orchestmux/SKILL.md` and `commands/run.md`.

**What it is.** A coordinator agent, usually Claude Code following the bundled skill, runs Orchestmux from its Bash tool.

1. `spawn` opens a tmux pane per worker agent CLI.
2. `task add` stores a spec.
3. `dispatch` _relaunches_ the worker's pane, passing the spec plus a "reporting protocol" preamble as the agent's launch argument.
4. The worker reports by running `orchestmux done --task <id> --body …` (or `ask`) from its own shell. That inserts a row in a SQLite `messages` table.
5. The coordinator blocks in `orchestmux wait`, which polls that table every 300 ms.

State lives in `~/.orchestmux/state.db`, scoped per "session" (swarm). `tmux pipe-pane` copies each pane's output to a log file.

## 2. Similarities to regent

- **`task add` + `dispatch` (`cli.ts:349-481`) ≈ Delegate.** Orchestmux separates creating a worker (`spawn`) from giving it work (`dispatch`), and reuses a worker across tasks. regent creates one Child per Delegate.
- **The `done` message (`cli.ts:644-689`) ≈ Reply.** In regent the Reply is implicit: it is the turn's final message (`regent:src/requests/requests.ts:385-426`).
- **`ask` / `reply` (`cli.ts:691-743`) ≈ Question and `regent answer`.**
  - Orchestmux's `ask` blocks the worker's shell tool for up to 540 s, and exits 3 on timeout so the worker retries.
  - `regent_ask` returns at once, and the answer Wakes the asker (`regent:src/adapters/AgentLink.ts:317-321`).
- **`wait --count N` ≈ a Batch with Wake policy `all`; plain `wait` ≈ `each`.** Orchestmux makes the caller pass N; regent fixes the Batch when it is sent.
- **A dead pane leads to an escalation and a failed task (`cli.ts:492-530`) ≈ the Daemon failing Requests whose responder dies.**
  - Orchestmux's escalation names the log file and a `capture-pane` command.
  - regent's failure carries the reason and the Thread's last assistant message (`regent:src/requests/requests.ts:501-514`).
- **`kill`, `down` and `sweep` fail in-flight tasks (`cli.ts:246-260`) ≈ `stop` and `archive` ending the Requests the Thread serves** (`regent:src/requests/requests.ts:440-480`).
- **Refusing a duplicate or non-assignee `done` (`cli.ts:651-669`) ≈ a Request ending once, plus idempotent client request ids on tools.** Both guard against agents retrying commands whose output they missed.
- **Claiming the task before relaunching, and rolling back on failure (`cli.ts:453-478`).** This is the same family of race as #375 and #379.
- **The `AGENTS` registry (`agents.ts:29-132`) ≈ the Harness registry** (ADR-0010).
- **Harnesses strip `$TMUX`.** `spawn --here` finds the caller's tmux window by walking up the process tree (`tmux.ts:45-101`). regent hit the same problem and handles it on purpose: it scrubs pane variables and passes `ownPane` (#66, `regent:src/headless/launchEnv.ts:14-17`).
- **Keystroke injection was abandoned.** `sendPrompt` and `sendEnter` are dead code, and `agents.ts:17-23` names three races:
  - the agent isn't mounted yet;
  - the paste hasn't finished before Enter;
  - the pane is in copy-mode.

  This independently confirms ADR-0002.

- **The coordinator playbook is a skill.** The README's "Scope" leaves judging and merging to the coordinator, which matches ADR-0013.

## 3. Differences

- **How work reaches a worker.** Orchestmux has no in-harness Adapter. Each dispatch relaunches the pane with the prompt as an argv, so each task is a new conversation. regent loads Adapters, keeps one Harness session per Thread for life, and delivers by queue, steer or interrupt.
- **How it knows a worker is done.** Orchestmux knows only when the worker calls `done`, or when the pane's process dies (`#{pane_dead}`, `tmux.ts:254-283`). A TUI worker that forgets `done` never exits, so nothing escalates. The preamble concedes this: "without that call the coordinator waits forever" (`preamble.ts:59`). regent uses the Turn ledger and the implicit Reply.
- **How the coordinator waits.** It blocks inside its own shell tool. The 540 s default was chosen to fit under Claude Code's 10-minute Bash ceiling (`cli.ts:43-50`), and the skill tells the coordinator to raise its Bash timeout (`SKILL.md:59-64`). regent Wakes the Parent instead, and its guidance says "Don't poll a Child" (`regent:src/requests/guidance.ts:24`).
- **Panes always, versus Headless with handoff.** Orchestmux has no Headless Mode beyond the agents' own print modes. A regent Thread is Headless by default and Attaches with a Lease handoff (ADR-0003), or as a second client for Codex (ADR-0012).
- **tmux versus Rex.** Orchestmux hard-codes a `tiled` layout (`tmux.ts:226`). regent leaves placement to the user's Layout commands (ADR-0013).
- **No daemon.** Orchestmux sleeps synchronously (`cli.ts:149-153`) and has no supervision, retry or restart. It checks liveness only while someone runs `wait`.
- **Permissions.** Orchestmux has one switch, `--yolo`, which passes each agent's bypass flag. regent has Permission modes, Approvals, Attention items and Creator caps.
- **Workspaces.** Orchestmux shares one working tree; `spawn --worktree` is only on its roadmap. regent has Workspace providers.
- **Writes to the user's agent config.** With `--yolo`, Orchestmux appends trust entries to `~/.codex/config.toml`, `~/.claude.json`, and the Gemini and Qwen trust files (`trust.ts:36-53`). ADR-0007 and AGENTS.md forbid this for regent.
- **Central case.** Orchestmux centres on a cross-vendor ensemble; regent on a durable tree of Threads.

## 4. Best ideas, ranked

### 1. `regent wait` for scripts, with exit 2 on timeout (S–M)

**What Orchestmux does.** `orchestmux wait [--count n | --all] [--timeout s] [--json]` (`cli.ts:532-596`) blocks until reports arrive and prints them.

- It exits 0 when it has the full set.
- It exits 2 on timeout ("a checkpoint, not a failure"), and still prints what did arrive (`cli.ts:576-595`).
- Claims are atomic: a conditional `UPDATE … WHERE read_at IS NULL` (`cli.ts:558-566`) means two concurrent waits never take the same report.
- Each report is consumed once; `report` re-reads them (`cli.ts:598-642`).

**Why it matters for regent.** ADR-0013 says workflows are scripts that compose the CLI. A script can run `regent delegate`, but it can't block on the outcome:

- `delegate` returns at once.
- `regent inbox` has no follow mode.
- The only asynchronous option is a `post-request-end` Hook.

So a script that wants "delegate three checks, then act on all three" has to poll `regent requests --json`.

**How regent could adopt it.** Add `regent wait <request|batch> [--timeout s] [--json]`, or `regent delegate --wait`.

- Subscribe to Request events as `peek` subscribes to `ThreadPeek` (`regent:src/cli/threads.ts:983-1005`), so there's no polling.
- Print each Reply or failure as its Request ends.
- Exit 0 when the Request or Batch has ended, and 2 on timeout, listing the Requests still open.
- No `--count` flag: the Batch already defines the set.
- The code goes in `regent:src/cli/threads.ts`, plus a stream operation in `regent:src/requests/operations.ts`.

**Fit.** Fits ADR-0013 and ADR-0006, with one conflict to design around. Run from an agent's shell, it would block the turn while the same Reply is also queued to Wake that agent, so the agent would get the Reply twice and would hit the shell-timeout problem again. It should refuse or warn when run from an agent's shell; regent already knows the caller through `partyHere`. Its help should point agents at Wakes.

**Tracked?** No.

### 2. An ensemble example skill (S)

**What Orchestmux does.** It sends the same spec to agents from _different vendors_, holds them with `wait --count`, then applies a synthesis rubric:

1. Lead with what the agents agree on.
2. Check each disagreement against the code yourself.
3. Verify anything only one agent found: it is "either the most valuable result or a hallucination".
4. Say which agent found what.

Sources: `commands/run.md:13-21` and `117-127`, `skills/orchestmux/SKILL.md:116-128`, and `docs/COORDINATOR.md`. It also distinguishes this "ensemble" from a "split" into disjoint pieces of work.

**Why it matters for regent.** regent already has the mechanics: `--targets` with a `harness` or `model` per target, and `wake: all`. But no guide teaches the pattern; section 3 of `compose-workflows.md` shows only a split. regent is unusually well placed for ensembles across Harnesses, because Claude, pi and Codex all answer under one Wake policy.

**How regent could adopt it.**

- Add `docs/user/examples/skills/ensemble-review/SKILL.md` (or `second-opinion`).
- Add a short section to `compose-workflows.md`.
- Optionally add one sentence to `regent:src/requests/guidance.ts`.

Check the word limits in `docs/user/CONTRIBUTING.md` first.

**Fit.** A pure primitives-not-workflows fit. **Tracked?** No.

### 3. Letting the responder declare failure (M)

**What Orchestmux does.** `done --failed` (`cli.ts:671-687`) sets the task to `failed`, and the preamble tells every worker to report failure this way (`preamble.ts:57`).

**Why it matters for regent.** A regent Request can end `failed` (`regent:src/requests/requests.ts:58`), but only the Daemon sets that: when the responder dies, is archived or is on hold (`requests.ts:445-553`). A Child that tried and couldn't do the work ends `replied`, with the failure only in prose. Three consumers then have to parse text:

- `post-request-end` Hooks, such as scripts that close a reviewer or retry elsewhere;
- `regent requests`;
- Parents reading a `wake: all` Batch.

**How regent could adopt it.** One of two options:

- **(a)** A `regent_fail` tool, or `regent_reply` with `failed: true`. It ends the single served Request as `failed` with the agent's reason, reusing `endRequest`.
- **(b)** A flag the responder sets to mark a replied Request as unsuccessful.

Either way, show it in the Hook payload and in `requests --json`. The code is in `regent:src/adapters/AgentLink.ts`, `regent:src/requests/requests.ts`, `operations.ts` and `regent:src/hooks/`.

**Fit.** Compatible with ADR-0006, because the implicit Reply stays the default. It needs care in three places:

- the nudge and "unconfirmed" rule;
- how a Batch counts a responder's failure;
- whether it raises an Attention item when Ben asked.

It changes a schema, so it is Ben's call. **Tracked?** No.

### 4. `-` reads the text from stdin (S)

**What Orchestmux does.** `done`, `ask` and `reply` accept `--body-file <path>` or `--body-file -` (`cli.ts:202-221`). They refuse an empty file, and refuse both forms at once.

**Why it matters for regent.** `regent send`, `answer` and single-task `delegate` take only positional text; only `delegate --targets -` reads stdin (`regent:src/cli/threads.ts:1138`). Scripts that build multi-line Markdown tasks have to fight shell quoting.

**How regent could adopt it.**

1. Accept `-` as the text argument in `regent:src/cli/threads.ts`.
2. Add a line to each command's `--help`.
3. Run `vp run docs:cli`.

**Fit.** A primitive, so it fits. **Tracked?** No.

## 5. Ideas regent should not copy

- **Relaunching the agent per task** (`respawn-pane -k`, `cli.ts:445-467`). It throws away the conversation and whatever a person typed.
- **Completion only when the agent says so,** with pane death as the only backstop (`preamble.ts:49-59`, `cli.ts:492-530`).
- **Coordinators blocking inside their own shell tool,** with timeouts tuned to that tool's ceiling (`cli.ts:43-50`, `SKILL.md:59-64`). It is a symptom of having no Wake.
- **Writing trust entries into the user's agent configs** (`trust.ts`).
- **`--yolo` as the only way to keep workers from stalling.**
- **Polling SQLite every 300 ms** with a synchronous `Atomics.wait` sleep (`cli.ts:42`, `149-153`, `562-574`).
- **Keystroke or paste injection** (`tmux.ts:326-349`, now dead code). It is worth citing in ADR-0002 as independent evidence.
- **A shared working tree,** with advice to split work only if files don't overlap.
- **Mirroring raw pane output with `pipe-pane`** (`tmux.ts:299-312`) plus an ANSI stripper (`cli.ts:897-908`).

## 6. Confidence and gaps

- **High confidence** in the data model, dispatch, reporting, waiting, escalation and cleanup. Every file in `src/` was read in full, plus the README, CHANGELOG, `COORDINATOR.md`, the skill and `run.md`.
- **Not verified by running.** Two claims come from each CLI's launch semantics, not from observation:
  - that `claude "<prompt>"` and `codex "<prompt>"` open the interactive TUI (so the pane never dies);
  - that the `-p`, `run` and `exec` agents exit after the task.
- **Not read:** `trust.ts` past line 80, and the unit tests.
- **regent's side.** No `wait` command, no stdin form for `send`, and no failure the responder can declare were each checked against regent's source. Issues were searched by keyword only.
