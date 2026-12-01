# Turn-boundary spike: findings

**Verdict: a plugin-shipped Stop hook can supply regent's turn ends, with one gap.** The Stop hook fires for every *completed* turn. It fires in the attached TUI and in headless SDK sessions, with the same payload. The payload includes `last_assistant_message`, so an implicit Reply needs no transcript read. A hook can reach an outside socket in under 1 ms. **The gap: an interrupted turn fires no hook at all.** This covers Esc, a declined or cancelled permission prompt, and SDK `interrupt()`. A TUI closed mid-turn fires only `SessionEnd`. regent must therefore infer "interrupted" when a turn starts and no Stop follows. `UserPromptSubmit` fires for typed prompts and for channel-delivered wakes. The transcript row tells them apart (`origin.kind` / `turnOrigin`).

**Snapshot:** Claude fixes the session's system prompt and tools at the **first model request**. Opening the TUI does not fix them, and neither does writing a transcript row. A TUI turn started by an initial-prompt argument fixes the TUI shape, and SDK resumes keep it. The snapshot is model-specific, so a cheap-model creation turn does not work.

**Unattended TUI creation works** in a trusted folder: no keypress, Stop in 1.7–4.5 s, and the whole create-and-close takes about 5 s. In an untrusted folder the trust dialog blocks it, and no hook fires. `rex capture` detects the dialog in 0.35 s.

Run 2026-11-30 on Claude Code **2.1.333** (TUI and `pathToClaudeCodeExecutable`), Agent SDK 0.3.332, Bun 1.4.5, Node 24, pi 1.7.0. TUIs ran in detached Rex sessions (`rex new`), never in Ben's session. Every Rex session the spike created was killed (`rex ls` shows only `relay`, `regent`), and no stray server processes remain.

## Setup

- **`plugin/turnspy/`** is the test plugin, loaded per session with `--plugin-dir` (TUI) or `plugins: [{type:'local', path}]` (SDK). It contains:
  - `hooks/hooks.json`: 16 events, all running `hooks/hook.pl EVENT`.
  - `hooks/hook.pl`: appends `{ts, event, pid, env, input}` to `out/hooks.jsonl`. If `out/sock/$TURNSPY_ID.sock` exists, it also writes the line to that unix socket.
  - `server.ts`: an MCP channel server. It listens on that socket and records the latency of each hook event. It also `fs.watch`es `hooks.jsonl` to compare latencies, and forwards `{"push": …}` lines into the session as channel messages.
- **Channel caveat.** `--dangerously-load-development-channels` would not accept a `--plugin-dir` plugin. `plugin:turnspy@inline` gave "plugin not installed", and `server:turnspy` gave "no MCP server configured". The channel therefore ran from a session-scoped `--mcp-config` copy of the same server (`ch-mcp.json`, `server:turnspy-ch`). Claude then **deduplicated** the plugin's identical server, so in sessions a3, a4, and C only the `-ch` copy ran. In production, the Adapter is an installed, allow-listed marketplace plugin, as relay is today. Its hooks and channel live in one plugin.
- The `bin/` drivers come from handoff-spike: `sdk` (adds `--plugin`, `--tsid`, `--session-id`, `--model`), `pirpc`, `tui`, `plain`, `launch`, `hidden`, `say`, `push`, `hooks`, `waitev`. `tools/shape.py` prints each transcript's `api-request` `shapeHash`es and the tool names in its shape.
- Test folder: `work/` (has a `CLAUDE.md`). Transcripts: `~/.claude/projects/-Users-benswanson-Dev-relay-turn-spike-work/<sid>.jsonl`. Hook logs: `evidence/hooks*.jsonl`, `evidence/server.jsonl`.

## A. Turn ends in an attached Claude TUI

| # | Question | Result | Evidence |
|---|---|---|---|
| 1 | Plugin Stop hook sees every turn end in an attached TUI | **Yes, for completed turns.** `--plugin-dir` loads the plugin's hooks for that session only. Stop fired once per completed turn: typed prompts, channel wakes, turns that ran tools or a subagent, and turns that finished after an approved permission prompt. | Sessions `11111111…a1`, `2367e757…` (a3), `7a47bc0e…` (a4). Example Stop payload (a1): `{"session_id":"11111111-…-0000000000a1","transcript_path":"…/11111111-…a1.jsonl","cwd":"…/work","scratchpad_dir":"…","prompt_id":"ad6ee7f4-…","permission_mode":"auto","effort":{"level":"medium"},"hook_event_name":"Stop","stop_hook_active":false,"last_assistant_message":"ok","background_tasks":[],"session_crons":[]}` |
| 2 | Payload has what regent needs | **Yes.** It has `session_id`, `transcript_path`, `cwd`, and **`last_assistant_message`** (the full final text; no transcript read needed). It also has **`prompt_id`**, which equals the `prompt_id` of that turn's `UserPromptSubmit` and the transcript rows' `promptId`, so a Stop pairs exactly with the turn that started it. `background_tasks` and `session_crons` show whether the session has unfinished work. | All Stop rows in `evidence/hooks.jsonl` |
| 3a | Esc mid-tool | **No hook fires.** There is no Stop, StopFailure, PostToolUseFailure, or later Notification. The transcript gets a rejected `tool_result` and `[Request interrupted by user for tool use]`, and **no `turn_duration` row**. | a3, prompt `0e3cfd55…`, 6 s into a 25 s loop |
| 3b | Esc before any output (while thinking) | **No hook fires, and the transcript gets no marker at all.** It ends at the user prompt and an `api-request`. The TUI **puts the interrupted prompt back in the input box**. My next typed prompt was appended to it (`"…Do not use any tools.Use the Agent tool…"`, prompt `888a8c02…`). | a3, prompt `255b3ff3…` |
| 3c | Pending permission prompt | `PreToolUse`, then **`PermissionRequest`** (with `tool_name`, `tool_input`, `permission_suggestions`), then `Notification{notification_type:"permission_prompt"}` about 6 s later. No Stop while it waits. **Esc** on the dialog, or choosing **"No"**, makes the turn an interrupt ("Interrupted · What should Claude do instead?"). Neither fires a hook, not even `PermissionDenied`. **Approving** gives `PostToolUse` then Stop as normal. | a4, prompts `13ebe720…` (Esc), `d4616ac6…` (No), `c96c3014…` (Yes) |
| 3d | TUI closed mid-turn (`rex kill`) | **Only `SessionEnd{reason:"other"}`**, which still carries the in-flight `prompt_id`. It came 124 ms after the kill. No Stop. Killing with a permission prompt pending behaves the same. The channel server was already dead, so it received nothing, but the hook process still ran. No orphaned shell loop. | a3 prompt `8c7665f3…`; a4 prompt `03423ebd…` |
| 3e | Subagents | `SubagentStart{agent_id, agent_type}` → `SubagentStop{agent_id, agent_type, agent_transcript_path}`. The Agent tool ran **in the background**: `PostToolUse(Agent)` returned at once, and the parent turn ended (Stop) while the subagent ran. The subagent's hand-back **started a new parent turn**: `UserPromptSubmit` with prompt `<agent-message from="a6363d…">[Subagent hand-back]…`, then its own Stop (`"sub-ok"`). **Noise:** after some Stops, a `SubagentStop` with `agent_type:""` and no matching `SubagentStart` fires about 1 s later. Its transcript file does not exist (an internal fork). It followed 3 of 5 TUI Stops. | a3, prompts `888a8c02…`, `8928677e…`; agent ids `a84bbbaa…`, `ab9eab32…`; a4 `a135e86f…` |
| 3f | Can the hook tell completed from interrupted? | **Only by absence.** Stop means the turn completed. An interrupted turn produces nothing. The schema also has `StopFailure{error, error_details, last_assistant_message}` for API-error endings (not triggered here). | |
| 4 | Hook → channel server / daemon | **Unix socket: 0–1.3 ms** from the hook's timestamp to receipt (median about 0.4 ms, n=18). **File + `fs.watch`: 1.4–64 ms** (median 12 ms, n=54). The hook starts about **50 ms** after the final assistant row is written (48–57 ms over 4 turns). Both processes inherit the launcher's env (`TURNSPY_ID` here), so regent can give the hook a daemon socket path through env. The channel server also gets `CLAUDE_CODE_SESSION_ID`. **Reliability:** `SessionEnd` on close fires after the channel server is gone. Send hook events **straight to the daemon**, not through the channel server. | `evidence/server.jsonl` (`via: socket` / `fswatch`) |
| 4b | Stop is not the last thing in a turn | The other Stop hooks (Ben's `afplay`, wt) run in parallel. The transcript's `system:stop_hook_summary` + `system:turn_duration` rows land **1.8–2.4 s after** our Stop hook. If the TUI is closed in that window, those rows are never written (see C). | c1 has no `turn_duration`; c3 has it 2.35 s after Stop |
| 5 | Turn start / who spoke | `UserPromptSubmit` fires for **typed prompts** and for **channel-delivered wakes of an idle TUI**. A channel prompt arrives wrapped: `"<channel source=\"turnspy-ch\" from=\"spike\">\n…\n</channel>"`. The hook payload has no origin field, but the transcript row with the same `promptId` does: typed → `origin:{kind:"human"}, promptSource:"typed", turnOrigin:"human"`; channel → `origin:{kind:"channel",server:"turnspy-ch"}, promptSource:"system", turnOrigin:"peer", isMeta:true`. Subagent hand-backs start with `<agent-message from=…>`. | a1 `ad6ee7f4…` (typed), a3 `7f107777…` (channel) |
| 6 | Same hook headless (SDK) | **Yes, the same payload shape.** `SessionStart{source:"startup"}` → `UserPromptSubmit` → `Stop{last_assistant_message:"ok", prompt_id, …}` → `SessionEnd{reason:"other"}` when the input stream closes. `interrupt()` mid-tool: **no Stop** (as with Esc), then `SessionEnd`. The SDK also gives `result error_during_execution`. Socket latency 0–0.4 ms. The SDK `result` arrived about 1.9 s after the Stop hook, because it waits for all Stop hooks. | `out-a6.log` (`36ab4ed0…`), `out-a6b.log` (`05cfd197…`) |
| 7 | pi | **Matches the docs, in the TUI and in RPC.** `input{source:"interactive"|"rpc"|"extension"}` → `agent_start` → `turn_start`/`turn_end{outcome}` … → `agent_end` → **`agent_settled{aborted}`** (final; about 2–2.5 s after `agent_end`). Esc or RPC `abort`: `turn_end{outcome:"aborted"}`, then `agent_settled{aborted:true}`. Close or quit: `session_shutdown{reason:"quit"}`. Unlike Claude, pi reports interruption **positively**. | `pi/turnspy.ts`; `evidence/pi-events-tui.jsonl`; RPC sessions `01a22f11-3936…`, `01a22f11-555c…` |

## B. When Claude fixes the session snapshot

`claude --help` (2.1.333) states it directly: *"the prompt is rendered on the conversation's first request … sent, and recorded; every later request and resume sends the record as-is … until the conversation is compacted."* The tests agree.

| # | Case | Result | Evidence |
|---|---|---|---|
| 1 | `claude --session-id U`, quit before any prompt | **No transcript is written.** The only trace is a `history.jsonl` row for `/exit`. SDK `resume: U` fails: `No conversation found with session ID: 22222222-…b1`. | `out-b1.log` |
| 2 | `claude --session-id U "Reply with just ok"`, finish, `/exit`, SDK resume | **The TUI snapshot sticks.** Both the TUI and SDK `api-request`s have `shapeHash f9b4b306…`: 16 tools including **Artifact, SendFeedback**, and a 13.6k-char system prompt. For contrast, an SDK-born session (same preset and flags) has `716ac24c…`: 14 tools, no Artifact or SendFeedback, 8.4k chars. The SDK turn recalled "I replied "ok"". The turn finished 3.65 s after launch. | `out-b2.log`, `out-b2-sdkborn.log` (`1bda1ff3…`) |
| 3a | A no-model action in the TUI | `! echo …` (bash mode) **triggers a model turn** in this version, so it saves nothing. `/rename spike-b4` writes a transcript with **no model call and no `prompt_snapshot`**. That session is resumable, but the first SDK request then records the **SDK shape** (`cccb74c8…`, 14 tools). | `22222222-…b3`, `…b4`, `out-b3.log` |
| 3b | A cheaper model for the creation turn | `--model claude-haiku-5-5` creates the TUI shape for $0.008 (`392e2864…`, 16 tools), and an SDK resume with `model: claude-opus-5-5` keeps it. **But the snapshot is model-specific.** The Haiku-born system prompt is 16.0k chars, with extra Haiku-targeted sections ("Ending your turn stops all work…", `<total_tokens>`), and it lacks the Opus lines (EndConversation, original-games rule). An Opus thread would run on the Haiku prompt for life, so this is not usable. **Also:** a resume **without** `model` inherited Haiku from the session. | `22222222-…b5`, `out-b3-haiku.log`, `out-b3-opus.log`, `out/sys-b2.txt` vs `out/sys-b5.txt` |

There is no cheaper path. The snapshot comes from whichever process makes the first model request, with whatever model it uses. The cheapest TUI-born session therefore **carries the thread's real first message as the TUI's initial prompt**, on the thread's real model. That way the creation turn does useful work.

## C. Creating a TUI-born session unattended

| # | Case | Result | Evidence |
|---|---|---|---|
| 1 | Detached Rex session, trusted folder, initial prompt, plugin hooks (no dev channels) | **No keypress needed.** SessionStart at +0.8 s. The Stop hook came at +4.5 s (a Bash write) and +1.7–1.9 s ("Reply with just: done"). The file was written (`HIDDEN-OK`). An SDK resume recalled it and kept the TUI shape (`f9b4b306…`, 16 tools). `bin/chain`: 1 root, 1 leaf, 0 branch points. **Total wall time: 5.2 s** (kill right after Stop), **2.9 s** (`/exit` right after Stop), **5.0–5.4 s** (wait for `turn_duration`, then `/exit`). | `out-c1.log`, `out-c1-resume.log` (`33333333-…c1`), `out-c1b.log` (`…c2`), `out-c1c.log` (`…c3`) |
| 1b | Closing too early | Killing (c1) or `/exit`ing (c2) within about 0.7 s of Stop **loses the `stop_hook_summary` and `turn_duration` rows**, because the other Stop hooks are still running. The chain stays linear and the session resumes fine. But the transcript then resembles an interrupted turn. Waiting for the `turn_duration` row (c3, +2.4 s) gives a complete transcript. `/exit` produces `SessionEnd{reason:"prompt_input_exit"}`. A kill produces `reason:"other"`. | `…c1`, `…c2`, `…c3` |
| 2 | Brand-new folder | **Under `~/Dev`: no dialog.** A new `turn-spike/fresh-…` ran unattended (`out-c2a.log`, `…c4`), because `~/Dev` has `hasTrustDialogAccepted: true` and children inherit it. No project entry is written for the child. **Outside any trusted parent** (a new folder in the session scratchpad under `/private/tmp`): **the trust dialog blocks it** ("Quick safety check: Is this a project you created or one you trust?"), with **`❯ No, exit` selected by default**. **No hook fires at all**, not even SessionStart. Detection: `rex capture -s S --trim \| grep 'Yes, I trust this folder'` matched **0.35 s** after `rex new`. | `out-c2b.log`, `evidence/trust-screen-…c5.txt` |

Note: handoff-spike's `work-claude/`, also under `~/Dev`, did show the trust dialog. `~/Dev` must have been trusted after that run. I didn't change any trust settings.

## Candidate decisions for regent

1. **Ship regent's Stop hook in the Adapter plugin and send it straight to the daemon.** Have regent set a daemon socket path in env when it launches the TUI or SDK. The hook writes one JSON line there (under 1 ms; Perl or another small binary; budget about 50 ms for the hook to start). Don't route through the channel server, which is already dead at `SessionEnd`. Use one code path for both Modes, since headless fires the same hooks. Keep the SDK `result` as the headless cross-check.
2. **Implicit Reply = `Stop.last_assistant_message`**, keyed by `prompt_id`. Ignore Stop when `background_tasks` is non-empty? Proposal: still treat it as the turn's end, but don't count the Request as answered while a background subagent the thread started is running. Its hand-back arrives as a new turn.
3. **Turn ledger:** each `UserPromptSubmit` opens `prompt_id`, its Stop closes it, and `SessionEnd` closes the session. **"Interrupted" means the turn was opened and never closed**, which shows up at any of these points:
   - the next `UserPromptSubmit` while it is still open;
   - a `SessionEnd` while it is open (cut off; gets a Continuation);
   - for Esc while attached, Ben is evidently present, so regent can wait for his next prompt.

   Ignore a `SubagentStop` with no matching `SubagentStart` (the `agent_type:""` noise).
4. **Wake budget reset.** Detect "Ben spoke" from `UserPromptSubmit` by looking up the transcript row by `prompt_id`: `turnOrigin:"human"` / `origin.kind:"human"`. Don't rely on prompt-text prefixes. Cheaper, if good enough: the Adapter knows which prompts it delivered (it pushed them), so any `UserPromptSubmit` it did not cause is Ben. The `<channel source=…>` and `<agent-message…>` prefixes are a quick first check.
5. **Pending Approval while attached:** `PermissionRequest` (and the `permission_prompt` Notification) means the thread is waiting on Ben. Declining or cancelling ends the turn **silently**, so that open `prompt_id` stays unanswered until Ben prompts again.
6. **"Settled" = transcript `system:turn_duration`, not the Stop hook.** Before Detach or a hidden-TUI close, wait for the `turn_duration` row (≈2 s after Stop with Ben's current hooks), then send `/exit`. Better: rely on the handoff rule "wait for the process to exit". Treat a missing `turn_duration` as "cut off" only when no Stop was seen.
7. **Create Claude threads TUI-born when the interactive features matter.** Use `rex new` (a separate, detached session) running `claude --session-id <uuid> --model <thread model> --permission-mode <mode> "<first Request>"` in the Workspace. Wait for Stop and then `turn_duration`, `/exit`, then continue headless with `resume` **and an explicit `model`** (a resume without one inherits the session's model). Cost: about 5 s and one hidden Rex session per thread. No extra model turn is needed, because the first Request is the creation turn. Never use a cheaper model for the creation turn.
8. **Trust:** in a folder that is not trusted, a hidden TUI hangs on a dialog whose default choice exits. Detect it with "no `SessionStart` hook within ~3 s" plus a `rex capture` match on `Yes, I trust this folder`. Then raise an Attention item, or fall back to SDK-born creation (the SDK never asks for trust). Workspaces under an already-trusted parent (`~/Dev`) don't hit this. Choosing where wt worktrees live is the cheapest fix and needs no edits to Claude's config. **That's Ben's call.**
9. **Channels need an installed plugin.** Dev channels reject `--plugin-dir` plugins, and an identical MCP server from `--mcp-config` deduplicates the plugin's server. The production Adapter should be an installed, allow-listed marketplace plugin (like `relay@relay-local`) that carries both the channel and the hooks. Its own hooks and server then run in every session, so they must stay inert unless the regent env is set (as relay's `RELAY_NAME` gate does).
10. **pi:** use `agent_settled{aborted}` for turn end and interruption, and `input.source` for who spoke (`interactive` = Ben). pi needs no inference.

## Rerun commands

From `~/Dev/relay/turn-spike` (`node_modules` links to `../handoff-spike/node_modules`; `bun install` in `plugin/turnspy`). Drivers strip `CLAUDE*` env. `bin/hooks [LINE]` prints `out/hooks.jsonl` compactly.

```sh
# A1/A5: attached TUI with plugin hooks + session-scoped channel (accepts the dev-channels dialog)
S=$(bin/launch a1 "$PWD/work")                       # prints the Rex session id
bin/say $S "Reply with just: ok"; bin/waitev Stop     # typed turn → UserPromptSubmit + Stop
bin/push a1 "Channel ping: reply with just pong."     # channel wake → UserPromptSubmit(<channel …>) + Stop
# A3: Esc mid-tool / mid-thinking
bin/say $S 'Run this exact command in the foreground (not background) and then report the last number printed: for i in $(seq 1 25); do echo step-$i; sleep 1; done'; sleep 6; rex send-key -s $S Escape
# A3: permission prompt (then Escape, `rex send -s $S 4`, or `rex send -s $S 1`)
S=$(bin/launch a4 "$PWD/work" --permission-mode default); bin/say $S 'Run this exact shell command: touch x && echo made'
# A3: close mid-turn: start the loop above, then
rex kill $S
# A6: headless, same plugin (add --interrupt-after 8000 for interrupt())
bin/sdk --cwd "$PWD/work" --preset --perm auto --exe ~/.local/bin/claude --plugin "$PWD/plugin/turnspy" --tsid h1 -- "Reply with just: ok"
# A7: pi
bin/pirpc --cwd "$PWD/work-pi" [--abort-after 8000] -- "Reply with just: ok"; cat out/pi-events.jsonl
rex new ts-pi -c "$PWD/work-pi" -- pi -e "$PWD/pi/turnspy.ts"

# B1/B2/B3: snapshot (then: bin/sdk --cwd "$PWD/work" --preset --perm auto --exe ~/.local/bin/claude [--model M] --resume $U -- "…")
rex new b -c "$PWD/work" -- "$PWD/bin/plain" --session-id $U [--model claude-haiku-5-5] ["Reply with just ok"]
python3 tools/shape.py ~/.claude/projects/-Users-benswanson-Dev-relay-turn-spike-work/$U.jsonl

# C1/C2: unattended creation (GRACEFUL=1 → /exit and wait for SessionEnd; always waits for turn_duration; exit 3 = trust dialog)
GRACEFUL=1 bin/hidden "$PWD/work" $(uuidgen | tr A-Z a-z) "Reply with just: done"
F=$SCRATCH/untrusted-$(date +%s); mkdir -p $F; bin/hidden $F $(uuidgen | tr A-Z a-z) "Reply with just: done"
```
