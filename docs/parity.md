# Blood parity ledger

Target [main at 83eeed60ff7321e245ab2900202a2fda2dc05ef0](https://github.com/bswan0002/regent/tree/83eeed60ff7321e245ab2900202a2fda2dc05ef0). Verified against GitHub and origin/main on 2026-12-23. Base [blood-rewrite at e4c9d89d](https://github.com/bswan0002/regent/pull/964). New store and interfaces are intentional. An empty box includes partial or unverified work. Only mark a row complete with evidence for the whole row. A simulated protocol test alone cannot verify a real harness or terminal.

## Inventory

Read paths below against the pinned tree. The sources are docs/user/{get-started,concepts,guides,reference,examples}, all 31 commands in reference/cli, reference/config.md, src/cli, bin, src/protocol.ts, adapters, drivers, the plugin, the 249 test/*.test.ts suites and the integration evidence under docs/{adr,research}. Suite names below omit the test suffix. Keep this ledger separate from measurements of the earlier daemonless experiment.

### First slice and service boundaries

- [x] D1 One auto-started daemon per private home, versioned Unix API, one bsqlite writer, lock contention, stale sockets, simultaneous clients and long paths. daemon.writer, handshake, daemonLifetime
- [x] D2 Process-free inbox, atomic transitions and pending actions, crash seeds, command idempotency and bounded event replay. engine, staging, boundedFeed, senderOperations
- [x] D3 One socket host per working Thread, lease and launch token, capture pid before work, stale process refusal, full duplex large input and log, crash cleanup. processTracker, launchToken, watchedProcess
- [x] D4 Same warm Claude session for multiple turns, steer into a running turn, answer an approval, interrupt and continue, observe in Fleet and attach. claude.live, claudeInterrupt.live, chatAttached
- [x] D5 Restart daemon mid-turn, reconnect to host, replay only unacknowledged results, no second launch or duplicate Reply. daemonRestart, recovery, restart.process
- [x] D6 daemon status/stop/restart, preflight incompatible database and build, downgrade guard, exit report, idle timeout, clean shutdown. daemonStop, buildIdentity, cliDaemon
- [x] D7 Command agent, manual next/settle, Markdown role, custom workspace, nested fan-out and preserved crash and prompt protections from #964. tests/e2e.sh

### Threads, messages and time

- [ ] M1 create idle/task/stdin, name allocation, explicit overrides, branch names, global and scoped IDs, parent defaults/none, notices, creator and recipient independent. createParent, parentNotice
- [x] M2 Multi-target create including JSON defaults, partial workspace failures, batch handles, all vs each, separate delivery per recipient including none. batchAll, batchHandle, batchWorkspaces
- [ ] M3 send queue/steer/interrupt, first outcome, compound delay, later self-wake, cancellation/stop/hold and due timers across restarts. sendAfter, due, deliveryModes
- [ ] M4 Request/Note/Reply, explicit fail, cancellation chain, no early answer while waiting, late work keeps origin, human turns never answer. responderFail, turnLedger, replyDelivery
- [x] M5 requests open/all/id/batch, wait streaming through restart, timeout 2, summarize once at 120 characters, metadata stays out of prompt. requestSummary, wait
- [x] M6 Command waits in workspace, detached from harness, log tail, success/failure/timeout/cancel, wake with status, stop cancels. realWait, waits.process
- [ ] M7 ask parent or human by ID, first answer wins, timeout attention and cancellation. questions
- [ ] M8 Wake budget, agent and hook charges, exempt Replies and waits, human subtree refill, reset releases held inbox. wakeBudget, drainHeld
- [x] M9 Account pause, scheduled reset and growing fallback, implausible reset, optional continuation, user bypass and early success. accountPauseFallback, usageLimitLoop
- [ ] M10 Approval once/session/deny reason, expire withdrawn calls, stale decision refused and hook restrictions. approvals, permissionCap
- [ ] M11 inbox ordering and history, attention deduplication/auto-resolve/seen vs read, silence thresholds for idle/tool/request, adapter, session, workspace, failure and hook diagnostics. attentionSeen, turnSilent, failureAttention
- [x] M12 list project/all/archived/descendants/watch, show leases, waits, turns, hooks and messages, peek activity, changes only and clean broken pipe. listWatch, cliText, fleetScope
- [ ] M13 set parent/order and subtree restrictions, limits, same workspace and promised recipients after move, rename without changing identity. moveThread, unarchive
- [ ] M14 stop child first with reason, no stray work, idle until human wake, archive subtree, attached guards/force and if-idle exit 2, unarchive by ID, reusable name. cancelStop, archiveAttached, archiveIfIdle

### Sessions and tools

- [ ] H1 Warm Claude SDK, context/resume, permissions, model and effort live, subagent/background holds and monitors, limits and native dialogs. ClaudeDriver, sessionHold, claudeFailure
- [ ] H2 Warm pi RPC, resume, steer/abort, idle reconfigure, live effort, advisory permissions, extension and skills. piDriver, piInputs, pi.live
- [ ] H3 Codex shared app-server, native attach, MCP, sandbox, approvals, steer, interrupt, turn overrides, resume and compaction. codexTransport, attachCodex.live, contextReinjection
- [ ] H4 OpenCode shared server, attach, model/variant and permissions live, MCP, approvals, steering, abort, resume. openCodeServer, openCode.live
- [ ] H5 Agent shell and MCP identity, credentials, retries, safe quoting, unidentified agent accounting, no sandbox inheritance. agentScope, agentShell.live, shellIdentity
- [ ] H6 Tools regent_{threads,roles,create,send,request,cancel,ask,answer,fail,stop,wait} from every harness. AdapterModule, AgentLink, pi/extension
- [ ] H7 Per-delivery receipts and native evidence, lost, dropped and identical prompts, possible repeat warning, transcript changes and recovery, skill expansion. ADRs 17 and 28, *Evidence, settle, transcriptTip
- [ ] H8 Idle timeout, model/effort/clear/permission changes, idle harness swap, brief and rollback, session birth and resume failure, external writers. harnessSwap, sessionChanges, resume
- [ ] H9 Claude plugin marketplace, channel inert outside Regent, hooks, turn origin, interrupt and live child band with click. plugins/regent, channelServer, claudeBand.live
- [ ] H10 Launch args/env, login PATH, colour, cwd, role refresh, instructions at first typed prompt and after compaction, headless dialog handling. launchEnv.live, roleInstructions.live
- [ ] H11 Claude and pi attach, tool-boundary handoff, attached delivery, user turns, delegated work continues after close/crash, restart. attachClaude, piExtension, detachOnClose.live
- [ ] H12 Codex and OpenCode attach join active session, live delivery, approvals routed natively, detach continues and survives restart. attachCodex, attachOpenCode

### Projects, configuration and integrations

- [x] P1 TOML reload, unknown keys and scoped errors, project add/list/rename/rm including manual rename and disabled entries, git root and deepest project, projectless cwd and missing directory. projectCli, projectless
- [x] P2 roles and provenance, general/default, inheritance and layer precedence, parent/reply, launch validation, role hooks and project overrides. roles, launchEnv, create
- [x] P3 Shared and isolated single/multi-repo git worktrees, inherited base, existing branches, safe rename, concurrent create, rollback. workspaces, workspaceProviders
- [x] P4 Command and wt providers, environment, repo-owned defaults without executable commands, restore hook and failed restore rollback. workspaces.live, unarchive
- [x] P5 Keep dirty, unpushed or in-use workspace, attention and workspace rm/force, branch rules, restore at same path. workspaces, archiveIfIdle
- [x] P6 hooks list/test, sources and exact inputs for pre-start and ten post events across global/project/role. hookConfig, hookLayers, modeHooks
- [x] P7 Ordered durable hooks, timeouts, recursion bound, failure recovery, principal and permission cap, pre-start attach barrier. hookPrincipal, hooks.process, preStart.live
- [x] P8 attach here/dry-run/role/project/override and named layout JSON, Rex tab/float, origin, session, focus, fallback binary, readiness, block watch. fakeLayout, defaultLayout.live, rexScratch.live
- [x] P9 Pane first, cancellable wait, failure/timeout, detach guard for user activity, idempotent close, human-only read receipts. attachPaneFirst, attachOpenTimeout, detach
- [x] P10 gh workspace PR discovery, polling after turns, branch and owner matching, link/unlink/refresh, state, badge, URL, hooks only for genuine workspace transitions. pullRequestMatch, pullRequestLinks, pullRequestHooks
- [ ] P11 init interactive and unattended, plugin handling, doctor dependencies/adapters/trust/stuck delivery fix and actionable output. doctor, cliProjects
- [ ] P12 Managed install/upgrade by ref, rollback, restart report, retained active builds, pruning safeguards and uninstall. upgrade, get-started/install
- [ ] P13 Help/version, JSON success and failure, stdin and flag validation, completions, wizard/log controls, regent-<name> extension precedence and status. cliReference, customSubcommands

### Fleet, Inbox and Chat

- [ ] T1 Live scoped tree, modes, state, details, badges, counts, ages, PR links, refresh and ASCII, fold, archive visibility, reconnect and retry. tuiFeed, tuiRows, tuiDetail
- [ ] T2 Keyboard and mouse bindings, scroll and hidden selection safety, jump to attention, contextual menu/layout, wait cancel, archive confirmation and help. tuiBindings, tuiTreeScroll, tuiMenu
- [ ] T3 Drag and keyboard reorder/reparent, validation, confirmation, unfold, autoscroll, cross-client order. tuiMove
- [ ] T4 Inbox groups, read and seen receipts, detail safety, approvals, denial and reply composer, questions, reset, chat/attach. tuiInbox, tuiSeen
- [ ] T5 Stable command palette, fuzzy search, scope and commands filter, waiting/recent, no stale row actions. tuiCommandPalette
- [ ] T6 Settings open/click/hints, atomic edits preserving comments and symlinks, errors, theme and config editor with terminal restore. editSettings, tuiSettings, tuiEditor.process
- [ ] T7 Chat native history and Regent timeline, streaming, tool activity, delivery and read receipts, paging, truncation and anchors. nativeHistory, tuiChatHistory, chatFinals
- [ ] T8 Markdown, tables, narrow and short panes, Unicode, selection, OSC 52 and mouse toggle. tuiChatMarkdown, tuiShort, mouse
- [ ] T9 Composer multiline/paste, undo/redo, per-thread drafts, failed send retry without duplicates, questions and approvals with stale protections. tuiChatComposer, tuiChatApproval, tuiChatDrafts
- [ ] T10 Slash commands, @file and directory search, ignore rules, harness skill discovery, selected mentions and invocation or safe fallback. tuiChatPicker, skillDiscovery.live, skillInvocation.live
- [ ] T11 Visit-local enter/leave commands with opaque state, limits, no agent execution, safe terminal restore. tuiChatLifecycle, tuiExit.process

### Whole workflows and release evidence

- [ ] V1 Walk get-started/first-thread, write-a-role, hand-off-and-walk-away and triage on scratch state.
- [ ] V2 Compose examples including reviewer follows parent, PR review, UI fan-out, ensemble, advisor, cross-project create, nudge, summary and layouts.
- [ ] V3 Real Claude Code, pi, Codex and OpenCode. Record versions and results per mode. No shared settings, live data or installed Regent.
- [ ] V4 scripts/check.sh, extended crash run, macOS and Linux CI, benchmark method and ranges, two independent reviews with disposition.

## Verification record

The test references below are relative to the Blood checkout. Each real-harness run uses a disposable home, project, settings, daemon, and model endpoint. `tests/live.py` runs the vendor programs against a scripted loopback provider. That exercises their session files, RPC, approval UI, streaming and process lifecycle. It cannot verify a remote model's judgment, authentication, billing or availability.

| Rows | Reproduction and evidence | Limit |
| --- | --- | --- |
| D4, D5 | `python3 tests/live.py claude --attach` passed on macOS, Claude Code 2.1.356 and Agent SDK 0.3.332. A real Write waited for approval through a daemon restart. Fleet rendered the pending ID. Claude read a steer at the tool boundary, wrote in the disposable project only after approval, interrupted a blocked response, retried and continued on one PID and session. The native TUI received a request before any typing, ran a typed turn, answered another request after restart and resumed headless. `lost ack on either side` injects repeated prompts and finals. | Attached delivery used `--idle-wake hook`. Claude reported channels unavailable in this new profile. The development channel has only a stand-in result here. |
| D7 | `tests/e2e.sh build/regent command_agent custom_adapter roles_and_workspace nested_delegation fan_out_answers_once forged_heading host_crash answer_that_crashes_fails_its_request` passed. The latter two exit the host itself on three consecutive deliveries. | Synthetic commands and SDK double. |
| M3, M8, M13, M14 | `daemon`, `daemon_crash`, `many_senders`, `big_messages`, `tree`, `delivery` and the pure inbox tests exercise parts of these rows. | Open until the rest of each row is verified. |
| H1–H4, H11, H12, V3 | Repeated the extended `tests/live.py --attach` sequence on Claude Code 2.1.357, pi 1.11.0, Codex CLI 0.179.0 and OpenCode 2.5.1. The harnesses saw a steer after restart, interrupted a blocked response, then processed the urgent request, the original and another prompt. For each, the native TUI showed prior work, accepted a typed prompt, and took another request after a restart. The same Codex app-server and OpenCode server PIDs survived detach. OpenCode used its [custom provider settings](https://opencode.ai/docs/providers/) pointed at the disposable model. | Scripted responses only. This sequence does not cover every harness feature. |
| H5, H6, M1–7 | `python3 tests/live.py claude pi codex opencode --tools --attach` passed on the four versions above. Each harness called send with its launch identity, then created a new agent, waited for its Reply and used the Reply in the final response. Codex required an MCP elicitation approval, and OpenCode used its native execute tool. `tests/e2e.sh build/regent agent_tools batch question wait_command` exercises all eleven MCP operations, duplicate request IDs, first answer, all and each wakes, and command completion and timeout. | Two tool workflows per real harness so far. The full catalog test uses the stdio transport and deterministic agents. |
| P1, P2, H10 | `tests/e2e.sh build/regent config roles_and_workspace` uses a temporary linked checkout and nested roots, rename by CLI and by hand, archived records and re-declaration, unknown keys, role errors, precedence, the child cap, environment and instructions on relaunch, and a missing directory that returns. `blood test -k "layer role"` checks launch replacement and reserved flags for all four drivers. | Hook and layout inheritance are covered below. H10 also needs re-injection and terminal checks. |
| P3, P4, P5, M2 | `TEST_WT=1 tests/e2e.sh build/regent worktrees branches multi_repo workspace_commands worktrunk` passed on macOS. Used actual Git worktrees and Worktrunk under a fresh profile. Exercised inherited commits, collision suffixes, linked adoption and main refusal, parallel clients, partial batch and rollback, removal after a squash merge, retained dirty, shared, unpushed and pushed branches, forced removal, command environment and repo restrictions, restore failure and retry, and a daemon restart during a command. See `tests/workspaces.py`. | Worktrunk is opt-in. The retained workspace opened an attention item and removal cleared it in the follow-up run. |
| P6, P7, M7, M8, M11 | `tests/e2e.sh build/regent hook_layers hook_permissions hook_prestart hook_modes hook_failures hook_chain question human_answers` passed. Layer order, event replacement, dry-run, unread inbox, credential expiry, hook charge, cap and refusal, pre-start across restart and attach, child attach events, error resolution, and recursion cutoff. `TEST_SLOW=1 tests/e2e.sh build/regent hook_timeouts` passed at the real 30 and 60 second limits. `blood test -k "attention opens"` checks seen, read, quiet tool vs quiet turn, deduplication and history. | The pull request event is covered below. Attach used the deterministic test driver. |
| P6, P10 | `tests/e2e.sh build/regent pull_requests hook_layers hook_modes` passed against a temporary checkout with two remotes. Includes matching the owner and branch, ignoring a terminal pull request from before creation, turn-triggered reads, 429, missing then rediscovered, consecutive and repeated states, a different link on a child, restart, the JSON preview, and a single post hook for each real change. `blood test -k "remote identities"` covers remote forms, unsafe URLs and timing. | Offline `gh api` fixture. No changes on GitHub. The Fleet visual is tracked in T1. |
| P2, P8, P9 | `tests/e2e.sh build/regent layouts pane_first block_watcher hook_modes attach_takes_over_a_turn attach_that_never_comes` passed. Tested create and attach, per-call, role and project selection, fallback Rex executable, JSON and environment, a late wrapper, failure recovery, read receipts by opener, refusal after typing, force, block gone vs lookup failure and Ctrl-C or Esc while waiting at a tool boundary in a private PTY. `TEST_SLOW=1 tests/e2e.sh build/regent layout_timeout` passed with a 30 s wait. | Block disappearance and focus calls use a fake Rex client. |
| P8, H11, H12, V3 | `TEST_REX=1 tests/e2e.sh build/regent rex` used a fresh Rex 1.0.1 foreground server. Tested actual tab, float, placement in the origin window, block lookup, refocusing, another project session and close. `python3 tests/live.py claude pi codex opencode --tools --rex` passed the PTY and delegation sequence above, then each harness answered in a new private Rex pane and resumed its session headless on detach. The Codex and OpenCode server PIDs stayed the same. | No existing Rex configuration, sessions or clients. Desktop app focus is tested through the client selection unit test. Scripted provider. |
| D1–D3, D6 | `tests/e2e.sh build/regent service versions emergency long_path daemon daemon_crash many_senders big_messages warm_restart a_late_harness_does_nothing host_crash`. Concurrent startup, socket drop and replay bound to the sender and payload, stale writer and pid refusal, long path, regular file guard, read-only SQLite integrity check after stop, schema preflight, stamped versions, downgrade, reports, idle stop, missing socket and re-entry. The concurrent startup and disconnect sequence also passed 22 runs in fresh stores. `blood test -k 'lost ack'` and the crash seeds cover commit and replay. | The daemon handles emergency shutdown itself with a generation-specific file. The CLI never signals a persisted pid. Restart reconnects all four drivers, including active Codex and OpenCode TUIs. |
| D2, M5, M12, T7 | `tests/e2e.sh build/regent history watch summaries streaming tree config` tested ordered, bounded history pages in both directions, an active reader over restart and rename, watch changes only, broken pipes, a summary supplied twice and cut at a Unicode boundary, prompt isolation, wait streaming and timeout status, scoped and descendant lists and recent turns. | Peeking pages through committed events retains a slow reader's history on disk. Native transcript and chat rendering are separate tests. |
| M6, M8 | `tests/e2e.sh build/regent wait_lifecycle wait_command agent_tools failure_reaches_the_sender recipients_run_outside_the_senders_shell` tested the workspace, zero child and Wake limits, no terminal, combined stdout and stderr, 20-line and 16 KiB tails, a failed command, cancellation, stop, timeout, restart in flight and a Reply after the wait. `blood test -k 'a lost wait'` verifies a lost host fails its wait without running the command again. | Cancelling or timing out an active wait uses its host's own child handle. |
| M9 | `blood test -k limits` covers overlapping limits, non-account errors, reported windows, 8-day guard, backoff through 5 h, opted-out and attached failures, and stopping after 3 failed scheduled retries. `tests/e2e.sh build/regent accounts` checks the SDK events, two separate profiles, billing vs quota, timer and early success through a daemon restart. `python3 tests/live.py pi codex opencode --limits` delivered the continuation on the same native session through restart. | Local provider with synthetic errors. No paid account was put under load. |
