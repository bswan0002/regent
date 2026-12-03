# `asyncRewake` spike: findings

**Verdict: adopt behind a flag.** A Stop hook with `asyncRewake: true` that exits 2 woke an idle Claude every time: 22 of 22 times in the TUI and 5 of 5 under the Agent SDK. It needs no managed settings. Claude Code kills the waiter cleanly on Detach, `/exit` and timeout. Before it can replace the channel, regent's design must handle five things the channel does not have:

- The model sees every wake as a system notification that is "NOT a message from the user".
- A waiter that fires mid-turn is steered into the running turn.
- A waiter survives `/clear` and a typed turn, so stale waiters build up.
- An expired waiter leaves the session deaf until its next turn.
- Eight fast wakes in a row are held back.

Here a lowercase "wake" is Claude Code's rewake. A **Wake** is regent's, as in the GLOSSARY.

Run 2026-12-03 on Claude Code **2.1.336** (`~/.local/share/claude/versions/2.1.336`) and Agent SDK `@anthropic-ai/claude-agent-sdk` 0.3.332, on Haiku 5.5. Answers ticket #391. The idea comes from [OpenRig](prior-art-openrig.md), idea 1.

## Reproduction

The scratch harness is in `~/Dev/relay/rewake-spike/`, beside the earlier spikes. `work/` is a folder under the trusted `~/Dev`. Every run used `--setting-sources project` and that run's `--settings` file, so neither Ben's user settings nor his plugins loaded. Each run had its own Rex session, and closed only what it created, by id.

The ticket asked for a scratch Claude config directory. The runs used the real `~/.claude` instead: a scratch `CLAUDE_CONFIG_DIR` would probably not have kept Ben's login, which Claude Code stores in the Keychain per config directory. Nothing was written to his settings. Transcripts landed in `~/.claude/projects/-Users-benswanson-Dev-relay-rewake-spike-work/`, as the earlier spikes' did. In r1, the model read `~/.claude/settings.json` on its own (see question 2). No Daemon ran, so no regent state directory was needed.

- **`bin/waiter.pl`** is the `asyncRewake` hook. It logs `armed`, `fire`, signals and `exit` with times to `waiter.log`. It polls every 0.2 s for a `trigger` file and renames the file to claim it. To fire, it prints the file to stderr and exits 2.
- **`bin/log.pl`** is a synchronous hook on `SessionStart`, `UserPromptSubmit`, `Stop`, `StopFailure` and `SessionEnd`. It appends each payload to `events.jsonl`.
- **`bin/drive RUN N 3`** drives N wakes. For each wake, it waits until a waiter is armed, waits 3 s, writes the trigger, and waits up to 90 s for the next `Stop`.
- **`bin/sdk.mjs`** runs `query()` with streaming input, as regent's Headless Driver does, and drives the same triggers.

The Stop entry of the settings file:

```json
"Stop": [{"hooks": [
  {"type": "command", "command": "perl …/bin/log.pl Stop", "timeout": 5},
  {"type": "command", "command": "perl …/bin/waiter.pl stop", "asyncRewake": true, "timeout": 60,
   "rewakeMessage": "regent delivered these Messages to you:", "rewakeSummary": "regent: 1 Message"}
]}]
```

`rewakeMessage` and `rewakeSummary` were set only in run 2.

| Run | Setup                | What it tested                                                                                      |
| --- | -------------------- | --------------------------------------------------------------------------------------------------- |
| r1  | TUI, timeout 60 s    | 22 wakes; timeout expiry; a trigger after expiry; Detach (SIGHUP to the TUI pid)                    |
| r2  | TUI, timeout 30 s    | `rewakeMessage` and `rewakeSummary`; the wake cap; a waiter that ignores SIGTERM; `/clear`; `/exit` |
| r3  | SDK, streaming input | 5 wakes, the first carrying a multi-sender envelope; closing input with a waiter pending            |
| r4  | TUI, timeout 300 s   | a wake over Ben's half-typed draft; a wake during a busy turn                                       |

To rerun, from `~/Dev/relay/rewake-spike`:

```sh
R=$PWD/runs/rN; mkdir -p $R; bin/mksettings 60 > $R/settings.json   # bin/mksettings2 adds the rewake fields
rex new rewake-spike-rN -c $PWD/work -- $PWD/bin/tui $R "Reply with only the word READY."
bin/drive $R 22 3                                                   # TUI wakes
SPIKE_RUN=$R node bin/sdk.mjs 5                                     # SDK wakes, then close input
```

Static facts below come from the strings in the 2.1.336 binary (`strings -n 6`). They are marked _(binary)_.

## 1. Does exit 2 reliably wake an idle TUI?

**Yes: 22 of 22 in the TUI (r1) and 5 of 5 under the SDK (r3).** Across all four runs, 40 of 40 idle wakes started a turn. Two other wakes did not start a turn of their own: one was held by the cap, as designed, and one fired into a busy turn (question 3). The time from the trigger to the woken turn's `Stop` was 1.0–6.6 s in r1 (median 1.3 s). Each wake gave exactly one `UserPromptSubmit` and one `Stop`, and each final message held the requested `ACK-n`. All 22 wakes in r1 came in a row with no typed turn between, so the cap below did not apply.

r4 showed that the wake leaves Ben's draft alone. With `half-typed draft from ben` in the prompt box, a wake ran its turn (`ACK-DRAFT`). The draft stayed in the box, unsent.

**The wake cap _(binary, confirmed in r2)_.** Claude Code counts wakes from hooks that exited in under 2 s (`EIr=2000`). When more than `CLAUDE_CODE_STOP_HOOK_BLOCK_CAP` (default 8) come in a row, it holds the rest. The count resets when a turn starts that was not a hook wake, on `SessionStart` other than compact, and whenever a waiter ran 2 s or longer. A waiter that ran 60 s or longer is never held. In r2, a counter file made each waiter fire at once, ten times. Each woken turn's `Stop` armed the next waiter, so the ten came as a chain. The first had waited about 10 s, so it reset the count. The next eight fired after 0.0 s and woke Claude. The ninth (`FAST-1`) started no turn, and the TUI showed `⚠ background hooks hit their wake limit · their output waits for your next message`. Its text then rode on Ben's next typed turn as a `queued_command` attachment, with the summary `… (started no turn: hook wake limit reached)`. That turn's `UserPromptSubmit` prompt did not include it. **A waiter that never exits 2 before it has run for 2 s never meets the cap.** r1 confirms this: 22 waiters that each ran over 3 s were never held.

## 2. How the rewoken turn looks, and how regent would class it

The hook's output becomes a queued notification, not a user prompt _(binary: `pso`, `mode: "task-notification"`, `priority: "next"`)_. The `UserPromptSubmit` payload of a woken turn (r1):

```text
<task-notification>
<summary>Stop hook feedback</summary>
</task-notification>
<system-reminder>
Stop hook blocking error from command "Stop": regent-delivery 1: reply with only the word ACK-1

</system-reminder>
```

With `rewakeSummary` and `rewakeMessage` set (r2), the summary reads `regent: 1 Message`, and `Stop hook blocking error from command "Stop":` becomes `regent delivered these Messages to you:`. Since the ticket was written, the [hooks docs](https://code.claude.com/docs/en/hooks) have added `asyncRewake`: "If `true`, runs in the background and wakes Claude on exit code 2." They do not describe these two fields. The binary's schema marks them `@internal`.

- **Transcript.** The row is `type: user` with `origin: {kind: "task-notification", producer: "session-task"}`, `promptSource: "system"` and `turnOrigin: "task_notification"`. The same values appear under the SDK, with `entrypoint: sdk-ts`. A `queue-operation` enqueue and dequeue pair comes before it.
- **Hooks.** The woken turn's `Stop` has `stop_hook_active: true`. A turn Ben typed has `false`. That includes a typed turn a wake joined mid-turn (r4), so the field cannot mark a delivery on its own.
- **SDK stream.** Each woken turn emits `system/init`, the assistant messages and a `result`. No `user` message marks it.
- **What the model sees.** The API request wraps the text in a fixed preamble: `[SYSTEM NOTIFICATION - NOT USER INPUT] This is an automated background-task event, NOT a message from the user. Do NOT interpret this as user acknowledgement, confirmation, or response to any pending question. …`
- **Escaping _(r3)_.** A realistic envelope came through intact: two senders, `<note>a < b && c > d</note>` and line breaks. The one change: a literal `</system-reminder>` became `&lt;/system-reminder>`.

**Classification by today's code.** `claudeTurnOrigin` (`src/claude/turnOrigin.ts`) checks `delivered` before it checks the `<task-notification` prefix. `deliveryForPrompt` (`src/claude/turns.ts:118`) sets `delivered` when the prompt contains the trimmed prompt of a delivery that is still unfinished. So, if the Daemon recorded the delivery before the waiter printed it, the turn classes as **`regent`**. Without a recorded delivery it classes as **`harness`**, never as Ben's. The match fails if a Message contains `</system-reminder>`, because of the escaping.

**The framing matters to the model.** With the default text, Haiku answered the first six wakes plainly. From wake 7, it read the wakes as a looping, broken hook. It ran `grep` over `~/.claude/settings.json` and `~/Dev/regent`, blamed the `regent@regent` plugin, and offered to disable it. It also queued a `SendFeedback` bug report, which was never sent: the TUI was closed without approving it. With `rewakeMessage` and `rewakeSummary` (r2, 12 wakes), every answer was plain. The fixed preamble also means a Message from Ben reaches the model as "NOT a message from the user". That conflicts with the envelope's rule that one Message from Ben "reads as if he typed it" (`src/headless/envelope.ts`).

## 3. A waiting hook on Detach, `SessionEnd`, `/clear`, a busy turn, and Headless

| Event (run)                                | What happened to the pending waiter                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Detach: SIGHUP to the TUI pid (r1, r4)     | SIGTERM at once. `SessionEnd` `reason: "other"`. A `ps` check found Claude gone within 0.5 s. No orphan.                                                                                                                                                                                                                               |
| `/exit` (r2)                               | SIGTERM, then `SessionEnd` `reason: "prompt_input_exit"` 0.13 s later. Claude was gone within 2 s.                                                                                                                                                                                                                                     |
| `/clear` (r2)                              | **No signal.** `SessionEnd` `clear`, then `SessionStart` `clear` with a new session id. A trigger written after the clear woke the **new** session (`POSTCLEAR`). That turn's `Stop` armed a waiter for the new session.                                                                                                               |
| Ben types while a waiter waits (r4)        | **The waiter survives the turn's start.** Fired during the turn's `sleep 15`, its text was queued and attached to the running turn after the tool result, as a `queued_command`. A second `UserPromptSubmit` fired mid-turn, with no `Stop` between. The model answered `ACK-BUSY` and never gave Ben's `DONE`. One `Stop` ended both. |
| Agent SDK, streaming input (r3)            | Wakes work (5 of 5). Closing input with a waiter pending: **the process took 30.4 s to exit**, and the waiter got SIGTERM at 30.3 s. This is `flushPendingAsyncRewakeHooks`, whose wait is capped at 30 s _(binary: `Ozi=30000`)_.                                                                                                     |
| `claude -p`, not streaming _(binary only)_ | `asyncRewake` is backgrounded only when the session is interactive or has streaming input (`mH`). Otherwise the hook runs synchronously. regent does not run Claude this way, and it was not tested.                                                                                                                                   |

Claude Code spawns the waiter `detached`, in its own process group (observed `pgrp` = the waiter's pid). Inference, not tested: if Claude is killed with SIGKILL, nothing signals the waiter, so the waiter must exit on its own when its parent is gone.

## 4. Timeout and lifetime

- **Default:** 600 s (`Mh=600000`), the command-hook default. OpenRig sets 7200.
- **Enforced, unlike plain `async`.** The docs say that `timeout` isn't enforced on an `async: true` hook. For `asyncRewake` it was enforced: SIGTERM at exactly 60.0 s (r1) and 30.0 s (r2). A waiter that ignored SIGTERM logged `TERM … ignored`. Within 30 s its process was gone, with no exit line logged, so it was killed without a signal it could catch.
- **At expiry nothing is shown and no turn starts.** Only a `Stop` (or, untested, a `SessionStart`) arms a waiter, so **the session is deaf to Wakes until its next turn**. In r1, a trigger written after expiry was still unclaimed 10 s later, and no hook event fired. It was then deleted by hand.
- **No upper bound** appears in the code: `asyncTimeout` is `timeout * 1000`. A JavaScript timer overflows above 2³¹−1 ms (about 24.8 days), so keep `timeout` well below that.
- **A held socket, not polling.** A waiter is a plain process, so it can hold a connection to the Daemon instead of polling once a second as OpenRig does.

## 5. Recommendation: adopt behind a flag

**Why adopt.** The wake is reliable and needs no sudo step. It leaves Ben's draft alone, it dies cleanly on Detach and `/exit`, and the hooks regent already reads can tell its turns apart. `asyncRewake` is now in the public docs. The channel's install burden (`channelsEnabled`, plus `allowedChannelPlugins` in managed settings, `src/claude/doctor.ts`) is the hardest step of setup.

**Why behind a flag, not yet the default.** The items under "Open before `hook` becomes the default" are unsettled. The largest is the framing, which changes how Ben's own Messages read to the model. A setting such as `claude.idleWake: "channel" | "hook"` would choose, with `channel` as the default. Once the open items below are settled, `hook` can become the default, and the doctor's allowlist check then applies only to `channel`.

### Sketch of the change

This depends on #382's Delivery states.

1. **The waiter.** Teach `plugins/regent/hooks/regent-hook.pl` a `Wait` event. This breaks the script's rule that it "always exits 0, so a Daemon that is down never blocks a turn". The waiter still exits 0 whenever the Daemon is unreachable, and exits 2 only after the Daemon hands it a delivery. Register it on `Stop` and `SessionStart` with `asyncRewake: true`, a `timeout` of at most 86400, and regent's own `rewakeMessage` and `rewakeSummary`. It is inert without `REGENT_THREAD`, and also under `REGENT_HEADLESS`, where the Driver delivers and a pending waiter would hold the process open for 30 s. It exits 0 when its parent is gone.
2. **One waiter per Thread.** The waiter sends `claude-wait` to the Daemon and holds the socket open, like the channel's `link.listen`. A newer waiter supersedes an older one: the Daemon closes the older socket, and that waiter exits 0. Turn start, meaning a `UserPromptSubmit` that is not regent's, also closes the socket. That keeps a waiter from firing into Ben's turn, which r4 showed it otherwise would.
3. **Sent.** To deliver, the Daemon commits the Delivery as **sent**, then writes the prompt down the waiter's socket: "sent" covers the write itself (#382). The waiter waits until it has run for at least 2 s, which avoids the wake cap, prints the prompt to stderr, and exits 2.
4. **Read.** The acknowledgement is the `UserPromptSubmit` whose prompt contains the delivery. `deliveryForPrompt` already finds it and classes the turn `regent`. Teach the matcher Claude's `</system-reminder>` escaping, or put the delivery id in the text.
5. **Put back, on evidence.**
   - The waiter's socket closed before it confirmed that it received the frame: the prompt never left regent, so it can be sent again.
   - The waiter confirmed it, the process ended (`SessionEnd` with a reason other than `clear`), and no `queue-operation` enqueue row holds its text: provably unread, so put it back. A `SessionEnd` for `/clear` is not evidence, because the waiter survives it and wakes the next session (r2).
   - An enqueue row with no `user` row or `queued_command` attachment after it: undecided. Follow #382's rule for inconclusive evidence.
6. **The turn ledger.** In the race where Ben's Enter lands just as a waiter fires, a regent delivery's `UserPromptSubmit` arrives inside an open turn. Record it as a named fact that the delivery joins the open turn, like a steer. Do not record it as an interruption of Ben's turn.
7. **Expiry.** The waiter exits 0 a little before its timeout. Until a turn's `Stop` arms a new waiter, the Thread cannot be woken: its Messages wait in the Inbox, and `regent show` should say so. The other option is a once-a-day empty wake to re-arm the waiter. That spends a turn, so it is left out of the default.
8. **Tools.** With `idleWake: "hook"`, the channel server keeps serving `regent_send` and the other tools, without the `claude/channel` capability, and the TUI launches without `--channels`. Neither then needs managed settings.

**What it amends in ADR-0002.** The Consequences paragraph says that the Claude channel needs a managed-settings allowlist entry. Amend it: an Attached Claude receives idle Wakes from either the channel or a plugin `asyncRewake` waiter, chosen by configuration. The waiter needs no managed settings, but Claude Code frames its text as a system notification, not user input. The ADR's decision stands: delivery stays inside the Harness, with no keystrokes. The GLOSSARY's **Adapter** entry ("a channel in Claude Code") would need the same amendment.

### Open before `hook` becomes the default

- Run a `SessionStart` waiter on an idle `claude --resume`, which is the Attach case.
- Check that a waiter exits when Claude is killed with SIGKILL.
- Decide whether Ben's Messages may lose "reads as if he typed it" while Attached.
- Watch `rewakeMessage` and `rewakeSummary` across Claude Code releases, because they are `@internal`.
