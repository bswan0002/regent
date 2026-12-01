# Handoff-fidelity spike: findings

**Verdict: headless-with-native-handoff holds for both Claude Code and pi**, provided that regent enforces the lease. Neither harness locks sessions, and a second writer forks the transcript silently. Claude has one further condition: the daemon must create sessions with the `claude_code` system-prompt preset and an explicit permission mode. Claude Code fixes the prompt and tool set for the session's lifetime when the session is created.

Run 2026-11-30 on Claude Code 2.1.332 (Agent SDK `@anthropic-ai/claude-agent-sdk` 0.3.332, bundled CLI 2.1.332) and pi 1.7.0 with Ben's normal `pi` launcher (`openai-codex/gpt-6.2-sol`, Codex-conversion package). TUIs were driven in Rex tabs with `rex send` and `rex capture`. Every test tab was closed afterwards.

## Claude Code matrix

Test dir: `work-claude/`, whose `CLAUDE.md` names a mascot (PELLUCID) to prove project context loads. Transcripts: `~/.claude/projects/-Users-benswanson-Dev-relay-handoff-spike-work-claude/<sid>.jsonl`.

| # | Cell | Result | Evidence |
|---|---|---|---|
| 1 | SDK → TUI | **Pass**, with a caveat | Session `0dbaa9eb…`. SDK turn 1 wrote `codeword.txt` (MARZIPAN-7) through Bash. Turn 2 recalled the codeword and PELLUCID. `claude --resume 0dbaa9eb…` showed the full history. The TUI recalled MARZIPAN-7 without reading files and appended TUI-TURN-QUINCE. **Caveat:** the first TUI open in that folder showed the workspace-trust dialog. The SDK never asks for trust. |
| 2 | TUI → SDK | **Pass** | Same session. The SDK resume answered "In the last turn I added the line TUI-TURN-QUINCE" (`out-c2.log`). |
| 3 | TUI first → SDK → TUI | **Pass** | Session `58508591…`. The TUI wrote OKAPI-42. The SDK resume recalled it and appended SDK-LEG-WOMBAT. The TUI resume answered "OKAPI-42, then SDK-LEG-WOMBAT." |
| 4 | Transcript integrity | **Pass** | After each round trip, `bin/chain`: 1 root, 1 leaf, 0 branch points, one `sessionId`, one file. Entrypoints `sdk-ts` and `cli` interleave in the same chain. Resume never minted a new id (no `forkSession`). |
| 5 | Config parity | **Caveat: needs launch options** | See "Claude config parity" below. CLAUDE.md, user/project skills, plugins, MCP servers, and SessionStart/Stop hooks load headless. The default SDK system prompt and permission mode differ from the TUI's. |
| 6 | `interrupt()` mid-tool-call, then TUI | **Pass**, with a caveat | Session `4ab98d40…`. `interrupt()` returned in under 50 ms (`{"still_queued":[]}`). Result `error_during_execution`. The foreground shell loop was killed, with no orphan (`pgrep`, `out-c6b.log`). The transcript records a tool_result ("…this call was stopped while running…") and `[Request interrupted by user for tool use]`, as an Esc in the TUI would. The TUI shows "Interrupted · What should Claude do instead?". The next TUI prompt worked and recalled CINNABAR. **Caveats:** partial tool output is lost ("No result recorded for 1 call"; the model can't say which step it reached). The SDK async iterator then **throws** `Claude Code returned an error result: [ede_diagnostic] … stop_reason=tool_use`, so the driver must catch it. |
| 7 | Two processes on one session | **Fork confirmed** | With the TUI open and idle on `58508591…`, an SDK resume added "Remember GHOSTFORK". The TUI, asked next, said "NONE". `bin/chain`: 2 leaves, 1 branch point at the same parent (SDK turn on one branch, TUI turn on the other). Neither side warned. A later resume followed the **newest leaf** (the TUI's) and replied "NONE, and yes, I answered NONE…". The SDK branch was silently orphaned. |
| 8 | Close TUI mid-turn (bonus) | **Pass**, needs handling | Closing the Rex tab mid-Bash killed the TUI. The transcript ended on an `assistant` `tool_use` with **no tool_result and no interrupt marker**. On the next SDK resume, Claude Code repaired it by appending a synthetic `tool_result` (`is_error`, "[Tool call interrupted: the session ended before this call's result was recorded, so its outcome is unknown…]") and an assistant "No response requested.". The chain stayed linear. The model recalled both codewords and knew the loop's outcome was unknown. It did **not** resume the work by itself. |

Extra cwd check: `claude --resume <sid>` finds the session from **any** cwd (tried the parent dir and `~/Downloads`), but runs in the **launch** cwd. The TUI footer showed `~/Downloads`. Tools, CLAUDE.md, and later transcript `cwd` fields would come from the wrong directory. In the SDK, `options.cwd` decides both the transcript directory and the recorded `cwd`. With `cwd` set explicitly, the relay spike's plugin-dir mismatch did not recur.

### Claude config parity

`settingSources: ['user','project','local']` (equal to the SDK's default "all") loaded CLAUDE.md (mascot recalled), the same 10 plugins, MCP servers including `plugin:relay:relay`, the SessionStart hook (rex) and the Stop hook. User skills matched. Two differences remained, and both matter:

1. **System prompt and tool set are fixed by whichever side creates the session.** The session records a `prompt_snapshot` at creation, and every later turn reuses it. All `api-request` rows in a session share one `shapeHash`: `057bac…` for SDK-created `0dbaa9eb…`, including its TUI turns, and `2984ef…` for TUI-created `58508591…`, including its SDK turns. With no `systemPrompt`, the SDK records a 436-char prompt ("You are a Claude agent, built on Anthropic's Claude Agent SDK."). Attaching does not fix this: **the TUI keeps running on that minimal prompt.** With `systemPrompt: {type:'preset', preset:'claude_code'}`, the recorded prompt is the Claude Code prompt minus interactive-only sections. The remaining diff is Claude-in-Chrome guidance, Artifact-publish guidance, the `!` shell tip, and EndConversation. Tools: the SDK has 12 top-level tools and the TUI 14 (the TUI adds `Artifact`, `SendFeedback`). Skills: headless lacks `artifact-*`, `claude-in-chrome`, `ship-local`, `steward`. These stay absent after attach, because the session was born headless.
2. **Permission mode does not travel with the session.** The TUI records `permission-mode: auto`. An SDK resume without `permissionMode` came up `default` and asked `canUseTool`. `permissionMode: 'auto'` works headless (`out-c6b.log`: `perm=auto`).

Other observations:
- **Inherited env leaks.** When the driver ran from inside a Claude Code session, the child recorded `derived-from … via: subprocess` pointing at the parent session (`a641f8b4…`, discarded run). `bin/sdk` strips `CLAUDE*` env vars, which removed it. A daemon started from a Claude pane would inherit these vars.
- **Hooks fire headless.** Ben's `Stop` hook (`afplay Glass.aiff`) and the rex SessionStart hook run for headless turns too, so every headless agent turn plays a sound.
- **`pathToClaudeCodeExecutable: ~/.local/bin/claude` works** (`out-c6b.log`). The bundled CLI matched today (2.1.332 on both sides), but the npm-pinned bundle and the self-updating `claude` will drift.
- **Timing:** SDK spawn to `init` takes 0.6–4 s (4 s on the first cold run). The TUI is usable about 5 s after `rex window new`.
- **Session-owner rows** (`type: session-owner`) record the account, not a process, so they are not a lock.

## pi matrix

Test dir: `work-pi/`, whose `AGENTS.md` names a mascot (QUILLON). Sessions: `~/.pi/agent/sessions/--Users-benswanson-Dev-relay-handoff-spike-work-pi--/`.

| # | Cell | Result | Evidence |
|---|---|---|---|
| 1 | RPC → TUI | **Pass** | Session `01a22e8c…`. RPC turn 1 wrote BERGAMOT-3 through `exec`/`exec_command` (Codex conversion active). Turn 2 recalled it and QUILLON. `get_state.sessionFile` gives the path. `pi --session <file>` showed the history and recalled BERGAMOT-3 without reading files. The TUI turn appended PI-TUI-TURN-SORREL. |
| 2 | TUI → RPC | **Pass** | RPC resume answered "PI-TUI-TURN-SORREL" (`out-p2.log`). Also round-tripped a TUI-created session (`01a22e8d…`): TUI wrote NARWHAL-9 → RPC recalled it and appended RPC-LEG-IBEX → TUI answered "NARWHAL-9, RPC-LEG-IBEX". |
| 3 | Session file integrity | **Pass** | `bin/pichain`: 1 root, 1 leaf, 0 branch points, one header, one file, the same `sessionId` throughout. |
| 4 | Config parity | **Pass** | RPC uses the same `pi` launcher, so `settings.json` packages load. Model `openai-codex/gpt-6.2-sol`, thinking `medium`. `get_commands`: 28 (16 extension, 12 skill). pi records the system prompt in the session. RPC-created and TUI-created sessions have **identical** system sections (`preamble, project_context, skills, cwd, exec_tools, runtime_guidelines`, the same lengths) and the identical 15-tool list (`read,bash,edit,write,browser,imagegen,web_run,exec,wait,notebook,exec_command,write_stdin,apply_patch,view_image,change_reasoning`). The same extension entries appear (`plannotator`, `codex-toolkit-update`, `codex-notebook-status`, `pi-codex-conversion-native-nested-selection`). The TUI's "fast" badge comes from `pi-codex-conversion.json` (`openai.fast.sol: true`), which the same extension reads in RPC. I did not confirm the service tier on the wire. |
| 5 | `abort` mid-turn, then TUI | **Pass** | Session `01a22e8f…`. `abort` 6 s into a 25 s foreground loop: the tool result was "This operation was aborted", the assistant `stopReason: aborted`, and `agent_settled aborted=true` came about 2 s later. No orphaned shell. The TUI showed the aborted call. The next TUI prompt recalled CINNABAR and knew the command was aborted. |
| 6 | Close TUI mid-turn (bonus) | **Pass** | Closing the Rex tab mid-loop made pi shut down in order: it wrote an aborted `toolResult` and an `assistant(aborted)` entry, and left no orphaned shell or pi process. This is cleaner than Claude's dangling `tool_use`. The RPC resume recalled both codewords and knew the loop was aborted. The tree stayed linear. |

Extra pi checks:
- **Two writers fork pi too.** With the TUI open on `01a22e8d…`, an RPC prompt added GHOSTFORK, and the TUI then answered "NONE". `pichain`: 2 leaves, 1 branch point. The next open followed the newest leaf (the TUI's) and replied "NONE. Yes, I previously answered NONE."
- **cwd:** `pi --session <file>` runs in the session's recorded cwd, even when launched from `~/Downloads` (footer `work-pi`; documented in `docs/sessions.md`). An id-only `--session <id>` that only matches another directory's sessions **offers to fork** instead.
- **Timing:** RPC spawn to `get_state` takes about 1.3 s, and the TUI is usable about 5 s after launch.

## Candidate decisions for the grilling session

These are proposals; ratify or reject them in the grilling session.

1. **The lease is mandatory.** Both harnesses fork silently under two writers, and the next open follows the newest leaf. The other branch is lost from context with no error. The lease must cover every writer: daemon headless process, attached TUI, and any `claude -p` or `pi -p` someone runs by hand. Attach must wait until the headless process has **exited**, not merely gone idle, before opening the TUI. Detach must wait until the TUI process has exited.
2. **Claude headless launch options (fixed):** `systemPrompt: {type:'preset', preset:'claude_code'}`, `settingSources: ['user','project','local']`, an explicit `permissionMode` per thread, `cwd` = the thread's worktree, `pathToClaudeCodeExecutable` = the installed `claude`, and an env scrubbed of `CLAUDE*`. Attach launches `claude --resume <sid> --permission-mode <same mode>` with Rex `-c <worktree>`.
3. **Claude thread record stores `sessionId` + `cwd`.** `--resume` finds a session from any cwd but runs it in the wrong directory, so the cwd must come from regent.
4. **pi thread record stores the session file path** (from `get_state.sessionFile`), not the id. Attach is `pi --session <file>` with RPC on the same file. pi restores the cwd itself.
5. **Sessions born headless lack interactive-only Claude features for life** (Artifact tool and guidance, Chrome guidance, `artifact-*`, `claude-in-chrome`, `ship-local`, `steward`). Options: (a) accept it; (b) always create Claude threads in the TUI and detach immediately, which costs a Rex tab per spawn; (c) use the SDK's `append` to add back what matters. Recommendation: (a), and revisit if attached work misses the Artifact tool.
6. **The first attach in a new folder hits Claude's trust dialog.** Every new wt worktree will show it. Options: accept one keypress per worktree, or have regent pre-trust worktrees it creates, which means editing Claude's config. That is Ben's call.
7. **"Detach" mid-turn is a real state.** Neither harness resumes interrupted work by itself. Proposal: attach and detach prefer `interrupt()`/`abort` or wait-for-idle. If a TUI dies mid-turn, the daemon marks the thread `interrupted` and resumes it **idle**. It does not auto-continue. Detection rules: on Claude, the last chain entry is an `assistant` `tool_use` with no `tool_result`, or a user prompt with no reply; on pi, the last assistant has `stopReason: "aborted"`. The question of what to send on resume stays open, but the transcript now gives the model "outcome unknown" either way.
8. **Interrupt semantics:** Claude `interrupt()` is immediate and kills the running tool, and partial tool output is dropped. pi `abort` settles in about 2 s and also kills the tool. The Claude driver must treat the post-interrupt SDK exception as normal.
9. **Hooks and plugins run headless.** Channel plugins start in headless sessions too (relay was `connected`), so the "inert unless launched for regent" rule covers headless as well as attached. Ben's Stop-hook sound will fire for every headless turn; it may need a regent-aware guard.
10. **Runtime:** the Agent SDK does not load on Bun 1.1.7 (`Export named 'X509Certificate' not found in module 'crypto'`). The spike ran its drivers on Node 24 with native TypeScript. If regent stays on Bun, upgrade Bun first and recheck.

## Rerun commands

From `~/Dev/relay/handoff-spike` (`bun install` or `npm i` first). Drivers run on Node 24 through the `bin/` wrappers. Open TUIs with `rex window new <name> -c <dir> -- <cmd>`, and drive them with `rex send -b B "…"`, `rex send-key -b B Enter`, and `rex capture -b B --trim`.

```sh
# Claude 1: SDK, 2 turns (prints SESSION_ID=…)
bin/sdk --cwd "$PWD/work-claude" -- "Write a file codeword.txt containing exactly the word MARZIPAN-7. Reply with just 'done'." "What codeword did you write, and what is the project mascot's name? One line."
rex window new c-tui -c "$PWD/work-claude" -- claude --resume $SID      # accept trust if asked; ask for the codeword; append a line
# Claude 2: back to SDK
bin/sdk --cwd "$PWD/work-claude" --resume $SID -- "Without reading files: what line did you append to codeword.txt in the most recent turn?"
# Claude 3: start with `rex window new c-tui -c "$PWD/work-claude" -- claude`, find the newest jsonl, then repeat 2 and the TUI resume
# Claude 4: transcript tree
bin/chain $SID --cwd "$PWD/work-claude" [-v]
# Claude 5: parity launch (preset + auto + installed binary); init dumped to out/init-<sid>.json
bin/sdk --cwd "$PWD/work-claude" --preset --perm auto --exe ~/.local/bin/claude -- "Reply with just 'hi'."
# Claude 6: interrupt 7 s after the last prompt, then open the TUI
bin/sdk --cwd "$PWD/work-claude" --interrupt-after 7000 -- "Remember codeword CINNABAR. Reply 'ok'." 'Run this exact command in the foreground (not background) and then report the last number printed: for i in $(seq 1 25); do echo step-$i; sleep 1; done'
# Claude 7: keep a TUI open on $SID, then run bin/sdk --resume $SID; prompt the TUI; bin/chain shows the branch
# Claude 8: in an open TUI, start a 30 s foreground loop, then `rex block close $B`; then bin/sdk --resume $SID and bin/chain -v

# pi 1: RPC, 2 turns (prints SESSION_FILE=…)
bin/pirpc --cwd "$PWD/work-pi" -- "Write a file codeword.txt containing exactly the word BERGAMOT-3. Reply with just 'done'." "What codeword did you write, and what is the project mascot's name? One line."
rex window new p-tui -c "$PWD/work-pi" -- pi --session "$FILE"         # one TUI turn, then /quit
# pi 2: back to RPC
bin/pirpc --cwd "$PWD/work-pi" --session "$FILE" -- "Without reading files: what line did you append in the most recent turn?"
# pi 3: tree
bin/pichain "$FILE" [-v]
# pi 4: compare out/pi-state-<id>.json and the system-message sections between an RPC-born and a TUI-born session file
# pi 5: abort 8 s after the last prompt
bin/pirpc --cwd "$PWD/work-pi" --abort-after 8000 -- "Remember codeword CINNABAR. Reply 'ok'." 'Run this exact shell command and wait for it to fully finish before replying (do not background it, do not return early), then report the last line printed: for i in $(seq 1 25); do echo step-$i; sleep 1; done'
# pi 6: as Claude 8, with pi --session "$FILE" and bin/pirpc --session "$FILE"
```

Logs for each run are in `out-*.log`. The init and state dumps are in `out/`, which is gitignored.
