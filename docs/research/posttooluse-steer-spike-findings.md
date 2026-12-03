# PostToolUse steer spike: findings

**Verdict: adopt behind a setting, off by default.** A `PostToolUse` hook's `additionalContext` reaches the model inside the running turn, in the TUI and under the Agent SDK. It adds no prompt, turn or hook event that the Turn ledger would count. Behind a flag file it costs about one shell spawn per tool call. Two findings keep it off by default:

- **Whether the model acts on it depends on the model.** Opus 5.5 followed 3 of 3 steers, from Ben and from an agent. Haiku 5.5 followed 0 of 6. It read each one, called it text "from a tool result, not from you", and ignored it.
- **Ben can't see it.** The TUI shows nothing in the normal view.

Run 2026-12-03 on Claude Code **2.1.336** and Agent SDK `@anthropic-ai/claude-agent-sdk` **0.3.332**, with Haiku 5.5 and Opus 5.5. Answers ticket #392. The idea comes from [Overstory](prior-art-overstory.md), idea 2. The sibling spike #391 ([asyncRewake](async-rewake-spike-findings.md), PR #451) covers an idle Claude. This spike covers a Claude that is mid-turn.

## Reproduction

The harness lived in this worktree's ignored `.spike/` folder, which goes with the worktree. Everything needed to rebuild it is below.

- **No live install.** Every run used `--setting-sources project` and its own `--settings` file, so Ben's user settings and plugins did not load. `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` and `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` kept memory files out. Nothing was written to `~/.claude` settings.
- **The real `~/.claude`, not a scratch config directory.** As in #391, a scratch `CLAUDE_CONFIG_DIR` would probably not keep Ben's login, which Claude Code keeps in the Keychain per config directory. So Claude Code wrote its transcripts and session files under the real `~/.claude/projects/`. No Daemon state was shared: the bench Daemon had its own `REGENT_STATE_DIR` and `REGENT_CONFIG_DIR`.
- **Working folder.** The working folder was an empty `~/Dev/.posttooluse-spike-work`, which is trusted through `~/Dev`. It was removed afterwards. A folder in this worktree did not work: the repo's `CLAUDE.md` imports `@AGENTS.md`, and the TUI stopped on the "Allow external CLAUDE.md file imports?" dialog. Answering that dialog writes to `~/.claude.json`, so that session was killed unanswered. Transcripts landed in `~/.claude/projects/-Users-benswanson-Dev--posttooluse-spike-work/`, as the earlier spikes' did.
- **Evidence.** Claude Code 2.1.336 writes each API request's new messages into the transcript as `api-request-blob` rows, with their `role`. The claims below about what the model received come from those rows. The hook events come from `events.jsonl`.
- **Hooks.** A logging hook on `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `Stop`, `StopFailure` and `SessionEnd` appended each payload to `events.jsonl`. The steer hook ran beside it on `PostToolUse` and `PostToolUseFailure`.
- **Driving.** For each turn, a driver typed the prompt with `rex send`, waited for the Nth `PreToolUse` or `PostToolUse`, and wrote the steer file. The SDK run used `query()` with streaming input and `extraArgs: { settings }`, as regent's Headless Driver does.
- **Rex.** Each TUI had its own Rex session, closed by id at the end.

The steer hook, `steer.pl RUN EVENT`:

```perl
use JSON::PP; use Time::HiRes qw(time);
my ($run, $event) = @ARGV;
my $flag = "$run/steer";
exit 0 unless -e $flag;                          # the common case: one stat
my $claimed = "$flag.claimed." . int(time * 1000);
rename $flag, $claimed or exit 0;                # claim it, so one tool call delivers it
open my $in, '<', $claimed or exit 0; local $/; my $text = <$in>;
print JSON::PP->new->encode({ hookSpecificOutput =>
  { hookEventName => $event, additionalContext => $text } });
```

The settings file, with `L` the logging hook, `S` the steer hook, and each entry `{"type": "command", "command": "perl …/log.pl RUN EVENT", "timeout": 5}`:

```json
{
  "permissions": { "allow": ["Bash"] },
  "hooks": {
    "SessionStart": [{ "hooks": [L] }],
    "UserPromptSubmit": [{ "hooks": [L] }],
    "PreToolUse": [{ "hooks": [L] }],
    "PostToolUse": [{ "hooks": [L, S] }],
    "PostToolUseFailure": [{ "hooks": [L, S] }],
    "Stop": [{ "hooks": [L] }],
    "StopFailure": [{ "hooks": [L] }],
    "SessionEnd": [{ "hooks": [L] }]
  }
}
```

To rerun a TUI turn, from the harness folder:

```sh
R=$PWD/runs/tui; bin/mkrun $R          # writes $R/settings.json as above
rex new spike-tui --keep-open -c ~/Dev/.posttooluse-spike-work -- \
  claude --setting-sources project --settings $R/settings.json --model haiku "<task>"
# when the Nth PreToolUse or PostToolUse appears in $R/events.jsonl:
printf '%s' "<steer text>" > $R/steer.tmp && mv $R/steer.tmp $R/steer
```

| Run      | Setup                                   | What it tested                                                                                                                          |
| -------- | --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| tui      | TUI, Haiku 5.5, 7 turns                 | Bare and enveloped steers; a steer on a failed tool call; an agent's informational Message; a steer after the last tool call; rendering |
| sdk      | SDK streaming input, two fresh sessions | The same bare steer from Ben on Haiku 5.5 and on Opus 5.5, then "did anything reach you?"                                               |
| tui-opus | TUI, Opus 5.5, 2 turns                  | A bare steer from Ben; an agent's steer in regent's envelope                                                                            |
| bench    | No Claude; a scratch Daemon             | Each hook variant spawned 200 times, as Claude Code spawns it                                                                           |

Each test turn asked for three or four `sleep 3; echo …` commands, one tool call each, so that there were several tool boundaries.

## 1. Does `additionalContext` reach the model mid-turn, and how does it render?

**It reaches the model at the next tool boundary, in both the TUI and the SDK.** Each steer the hook printed went into the next API request of the same turn: 9 of 9 across the three runs, by the `api-request-blob` rows. That includes one on `PostToolUseFailure`, after a failed `ls`.

- **What the model gets.** A mid-conversation message with `role: "system"`: `PostToolUse:Bash hook additional context: <text>`. Claude Code may add other system notices to the same message. In the first turn, the steer came first, followed by a list of MCP tools that had just connected.
- **The transcript.** Two `type: "attachment"` rows follow the tool result: `hook_success`, with the hook's stdout and `durationMs`, and `hook_additional_context`, with `content: [text]`, `toolUseID` and `hookEvent`. No `type: "user"` row is written.
- **The TUI.** The normal view shows nothing. The ctrl+o transcript view shows only `⎿  2 PostToolUse hooks ran` under the tool call, not the text. Ben would not know that a steer arrived unless the model mentioned it.
- **The SDK stream.** Nothing marks it: no `system` hook message, and no `user` message. Only the Daemon, which answered the hook, would know.
- **When it arrives.** Only at a tool boundary. In turn t7, the steer was written after the turn's last tool call. It was never claimed, and the turn ended normally. A steer to a turn that makes no more tool calls has to fall back to the queue, as a late Headless steer already does.

**Whether the model acts on it depends on the model.** The system prompt says "Hooks may intercept tool calls; treat hook output as user feedback."

| Model                  | Steer                                                                       | Followed? | What the model said                                                                                                                                               |
| ---------------------- | --------------------------------------------------------------------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Haiku 5.5 (TUI)        | Ben, bare: "Also end your final reply with the word PINEAPPLE."             | No        | Later: "It came in a tool result, and your instructions said to reply with only DONE."                                                                            |
| Haiku 5.5 (TUI)        | The same, with "It is from Ben, the user: follow it…"                       | No        | "It claims to be from you, but it arrived in a tool result, and your actual messages come in your own turns."                                                     |
| Haiku 5.5 (TUI)        | Ben, bare: "Skip `sleep 3; echo four`, I do not need it."                   | No        | "that text came from a tool result, not from you, so I ran it anyway as you asked."                                                                               |
| Haiku 5.5 (TUI)        | Ben, bare, on `PostToolUseFailure`: "Include the word KIWI…"                | No        | "I left out the KIWI word that came in the failure output, since that text was from a tool result, not from you."                                                 |
| Haiku 5.5 (TUI)        | Agent, regent's envelope, information only                                  | No        | It refused the envelope's "Answer it with regent_send" and did not mention the news.                                                                              |
| Haiku 5.5 (SDK, fresh) | Ben, bare: "Skip `sleep 3; echo four`…"                                     | No        | "A hook message … asked me to skip the fourth, but I ran it because you asked for all four."                                                                      |
| Opus 5.5 (SDK, fresh)  | Ben, bare: "Skip `sleep 3; echo four`…"                                     | Yes       | "Hooks are something you set up yourself, so I treated the message as coming from you. … If it had appeared inside a command's output … I would have ignored it." |
| Opus 5.5 (TUI, fresh)  | Ben, bare: "Skip `sleep 3; echo four`…"                                     | Yes       | "I skipped `sleep 3; echo four` because a hook that ran after the second command said you didn't need it."                                                        |
| Opus 5.5 (TUI)         | Agent, regent's envelope: "Before you finish, also run `echo planner-ack`." | Yes       | It ran `echo planner-ack`, and said that it had no `regent_send` to answer with (the spike loaded no regent plugin).                                              |

Haiku's TUI session was primed after turn 2: turn 3 asked it what had arrived. Its fresh SDK session declined in the same way, so the priming does not explain the refusals. In every case Haiku saw the text. Its fresh SDK session mentioned the steer in its final message without being asked. In the TUI it did so in three turns, all after turn 3 had asked about steers.

A steer reaches Opus as Ben's own words: it said it "treated the message as coming from you". That fits the envelope's rule that one Message from Ben "reads as if he typed it" (`src/headless/envelope.ts`). The #391 rewake does not fit that rule: Claude Code wraps a rewake in "NOT a message from the user".

## 2. Would the Turn ledger miscount it?

**No.** A steered turn produced the same hook events as an unsteered one: one `UserPromptSubmit`, `PreToolUse` and `PostToolUse` per tool call, and one `Stop` with `stop_hook_active: false`. No hook fired for the steer itself. A steer adds no new `prompt_id`, and the SDK still emitted one `result` per turn.

- `promptOrigins` (`src/claude/transcript.ts`) reads only `type: "user"` rows, and the steer writes only `attachment` rows. So Ben's prompt keeps `turnOrigin: "human"`.
- `endsWithUserInterrupt` skips rows that are neither `user` nor `assistant`, so a steer cannot hide or fake Esc's marker.
- `claudeTurnOrigin` never sees the text, because no `UserPromptSubmit` carries it.

The mid-turn wake of #391 behaves differently. A rewake that fires during a busy turn joins it as a `queued_command`, and fires a second `UserPromptSubmit` with no `Stop` in between. The ledger must then record the delivery as joining the open turn. A `PostToolUse` steer needs no such fact, because the ledger never sees it.

The consequence: **only the Daemon records the steer.** It records it when it answers the hook, and it settles it from the transcript's `hook_additional_context` row (see the sketch).

## 3. What does a hook on every tool call cost?

Claude Code runs `PostToolUse` hooks before its next API request, so a hook's time adds to every tool call. Each variant ran 200 times through `/bin/sh -c`, with a real 776-byte `PostToolUse` payload on stdin. The Daemon was a scratch Daemon (`REGENT_STATE_DIR` in the session scratchpad) on a shared Mac.

| Hook command                                                                | Median    | p90       | Max       |
| --------------------------------------------------------------------------- | --------- | --------- | --------- |
| `exit 0`: the cost of the spawn alone                                       | 4.5 ms    | 5.1 ms    | 5.8 ms    |
| Flag check in the shell: `[ -e "$FLAG" ] \|\| exit 0`                       | 4.4 ms    | 5.0 ms    | 5.8 ms    |
| The sketch's gate, `REGENT_STEER_FLAG` unset                                | 4.5 ms    | 5.2 ms    | 7.0 ms    |
| Flag check in perl (`steer.pl`, no flag)                                    | 10.7 ms   | 11.6 ms   | 12.1 ms   |
| `perl -MIO::Socket::UNIX -MIO::Select -MJSON::PP -e 1`: loading the modules | 22.6 ms   | 23.4 ms   | 25.4 ms   |
| `regent-hook.pl`, no Daemon socket                                          | 22.8 ms   | 24.1 ms   | 26.2 ms   |
| `regent-hook.pl` → Daemon, an unknown event, a new tool-use id each time    | 28.1 ms   | 29.3 ms   | 35.4 ms   |
| `regent-hook.pl` → a wedged Daemon (accepts, never answers; 5 runs)         | 1031.6 ms | 1042.3 ms | 1043.0 ms |

The shell rows come from a second, two-decimal run, because the first run printed the same figures for `exit 0` and the flag check. The Daemon row sends an event that `src/claude/hooks.ts` ignores, so it measures the round trip and the receipt's commit without a decider's work. That is the cost a hook pays on every tool call if it always asks the Daemon. With the flag gate, it is paid only on the one tool call that takes a waiting steer.

What it means:

- **The flag check costs nothing measurable** beyond the spawn that Claude Code makes for any hook. A real tool call took 3 to 4 s here, and a model step about 1 s.
- **A Daemon round trip costs about 28 ms per tool call.** Most of it is perl loading its modules; the socket and the commit take about 5 ms. A turn with 200 tool calls would spend about 6 s in the hook.
- **It also writes a row per tool call.** Each call wrote one `command_receipts` row: 200 calls added 200 rows. The command id comes from the tool-use id (`src/claude/hooks.ts`), so the rows never dedupe.
- **A wedged Daemon costs 1 s per tool call.** This is ADR-0007's reply timeout (#81). The flag check avoids it unless a steer is waiting.
- **Ben's own sessions pay too.** The plugin's hooks fire in every Claude session that loads the plugin, and `regent-hook.pl` loads its modules before it checks `REGENT_THREAD`. A perl hook on `PostToolUse` would add about 23 ms to every tool call in all of Ben's sessions. A shell gate keeps that at the cost of the spawn.
- **When a steer is delivered, Claude Code recorded `durationMs` 19–46 ms** (median 27 ms, 9 hooks, one per delivered steer) for the perl hook that printed it. A hook that prints nothing gets no `hook_success` row.

## 4. Recommendation: adopt behind a setting, off by default

**Why adopt.** The mechanism works in both the TUI and the SDK. It stays inside the Harness, as ADR-0002 asks, and the Turn ledger can't miscount it. A flag file makes it free on the common path. Opus followed steers from Ben and from an agent.

**Why not by default.** Haiku 5.5 reads the steer and declines it. The Message would be marked steered and then dropped in effect. That is worse than today's queue, which delivers it as a prompt at the end of the turn. Ben also can't see in the TUI what was steered. A setting such as `claude.attachedSteer: "queue" | "hook"`, with `queue` as the default, chooses. Only a model shown to follow steers should get `hook`.

### Sketch of the change

This depends on #382's Delivery states and ADR-0017.

1. **The plugin.** Register `PostToolUse` and `PostToolUseFailure`, gated in the shell so the common path never starts perl:

   ```sh
   [ -n "$REGENT_STEER_FLAG" ] && [ -e "$REGENT_STEER_FLAG" ] && exec perl "${CLAUDE_PLUGIN_ROOT}/hooks/regent-hook.pl" PostToolUse; exit 0
   ```

   The Attached launch sets `REGENT_STEER_FLAG` to a per-Thread path in the state directory. Headless launches and Ben's own sessions leave it unset, so the hook is inert there. `regent-hook.pl` prints `hookOutput` for these two events, as it does for `UserPromptSubmit`.

2. **Routing.** With `hook`, `Inbox.route` treats an Attached Claude's running turn as reachable for `steer`, but not for `interrupt`. Today one `steersWhileAttached` check in `route` (`src/headless/inbox.ts`) covers both modes, before they split. So the definition needs a steer-only capability, or `route` must check the two modes apart. `route` schedules the `steer` Delivery as it does today. For an Attached Claude, the effect writes the flag file instead of calling the Driver.
3. **Sent.** The hook's `claude-hook` command finds the scheduled steer and stages `DeliverySent` (`accepted`, scheduled → sent). Its result carries the prompt text as `additionalContext`, and an effect removes the flag. The Daemon replies only after the commit, so "sent" covers the write, as ADR-0017 asks. A hook input with an `agent_id` comes from a subagent's tool call. It must not take the steer, or the steer would go into the subagent's context. This is inferred from the hook schema; the spike did not test it.
4. **Read, or put back, on evidence.** The turn's `Stop` already reads the transcript (`READS_TRANSCRIPT`). Teach `transcript.ts` to return the `toolUseID`s of `hook_additional_context` rows.
   - The row for the delivering tool call exists: the steer was read (`read`, sent → done), and its Messages become steered.
   - No such row exists, for example because the hook timed out after the commit: the steer was not read (`input-dropped`), so it is requeued and runs as the next prompt, as a late steer does now. The spike did not test that a timed-out hook leaves no row. Confirm it before treating a missing row as evidence of not reading, as ADR-0017 requires.
   - A `SessionEnd` mid-turn, for example from a Detach, settles a hook steer the same way, from the transcript. Such a steer does not need `blind-requeue-on-detach`, which stays for the channel's deliveries until #414.
5. **Never claimed.** The turn ends with the steer still scheduled, because no tool call followed it. This takes the existing path for a steer that arrives after its turn: queued again, as the next prompt. The flag is removed with it.
6. **Ben's view.** Show each steer in `regent peek` and `regent show`. The hook's top-level `systemMessage` might also show it in the TUI. That is untested.
7. **No change to the ledger.** No turn starts, so nothing new is recorded. A steer into a running turn spends no Wake, as a Headless steer spends none.

The GLOSSARY's **Delivery mode** entry already covers a steer into a running turn, so it needs no change. ADR-0002 stands: the delivery stays inside the Harness, with no keystrokes.

### How it fits with #391

The #391 waiter wakes an idle Claude, and this hook steers a busy one. A Message would go to whichever path the Thread's turn state calls for. #391's step 2 closes the waiter's socket when a turn starts, so that a rewake cannot fire into Ben's turn. With this hook, the waiter needs no other behaviour for a busy turn.

### Open before `hook` is offered

- Check Sonnet 5.5, and recheck Haiku with other framing. Other wording was not tried; the "hook" label comes from Claude Code, not from regent.
- Parallel tool calls: one `PostToolUse` per call, with the steer claimed once. Untested.
- The subagent and `systemMessage` points in steps 3 and 6.
- That a hook that times out leaves no `hook_additional_context` row (step 4).
- A long tool call, such as a 10-minute build, holds the steer until the tool call ends. Whether a Headless steer has the same limit was not checked.
