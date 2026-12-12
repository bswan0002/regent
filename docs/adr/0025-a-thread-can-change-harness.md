# A Thread can change harness in place

A Thread used to keep one harness for life. To move a lead from Claude Code to pi, the user had to create a second Thread, and the first one's children, open Requests, and inbox stayed behind (#851).

`regent set <thread> --harness <harness>` now changes it in place. The Thread's row and id stay, so everything that points at it stays too: its name, parent, children, Requests in both directions, inbox, waits, workspace, and role. Its harness, its model settings, and its harness session change.

- **Idle only.** A Thread that is attached, mid-turn, waiting on a delivery, or running background work in its harness is refused, with the command that frees it. Regent then stops its headless process, so no two processes ever serve the Thread.
- **A fresh session, with no history translation.** The incoming agent's first turn opens with a note of the swap, the role's instructions, the Requests the Thread serves and has open, and the brief, if any. It does not get the earlier Messages or replies. `regent show` lists the recent ones.
- **The user may open the TUI first.** A turn they type in a Claude Code or pi TUI gets the same opening through the harness's hook. Regent cannot add to a turn typed in a Codex or OpenCode TUI, so the session's instructions hold it there. The next Message Regent delivers then repeats it once, which puts it in the conversation, where a later process still has it.
- **`--brief`.** The outgoing agent first runs one turn, on its old harness, that writes a brief for the incoming one. Regent asks for it and waits for its end. That turn is never the Reply of a Request the Thread serves. If it fails, is cut off, says nothing, or its process ends before Claude Code confirms it, the Thread keeps its harness.
- **The inbox is held meanwhile.** Whatever arrives during a swap goes to the incoming agent. The Requests it is told of are those open when its first turn starts.
- **Model and effort** are the harness's own words, so they are not carried over. Without `--model` or `--effort`, the Thread runs at the new harness's defaults.
- **Role `[launch] args`** are flags of the harness the Thread was created on, so a launch on another harness leaves them out. The role's `env` still applies.

## When the new harness cannot start

Nothing starts at the swap itself: as with `regent set --model`, the next Message does. Until the new harness completes a turn, the Thread remembers the harness, settings, and session it left. It goes back to them, with its Messages returned to the inbox, when the new harness:

- fails to start after the delivery's retries;
- refuses the prompt, or exits before it starts a turn, once what it was sent is settled on its own record (ADR-0017);
- reaches the crash-loop cap, which would otherwise stop the Thread and fail its Requests.

`regent show` names the harness it can go back to. The user gets a `swap-failed` attention item with the error. A turn that starts and then fails raises the usual `turn-failed` item instead, since a Message was read. Until a turn completes, `regent set --harness` with the old harness also resumes the old session.

## Prior art

t3code (commit 73c1866) keeps a thread across a provider switch and opens a new native thread for the other provider (`ProviderSessionTransitionPolicy.ts`, `ProviderSwitchService.ts`). Regent follows that. It deviates in three ways:

- t3code renders the earlier conversation into the new session, within a token budget (`ContextHandoffService.ts`). Regent's record has Messages and turn finals only. The agent that did the work can say what matters in far fewer tokens.
- t3code resumes a provider's earlier native thread when the user returns to it, with the part it missed. A finished Regent swap starts fresh in both directions, so there is one rule to learn.
- t3code stays on a provider that fails. Nobody may be watching a Regent Thread, so it goes back.

When t3code moves a thread to another machine, the agent may attach a prompt for its successor (`ThreadHandoff.ts`, `continuationPrompt`). `--brief` is that idea.

## Considered Options

- **A second command, `regent swap`.** Rejected: the harness is one more launch setting, beside the model and effort that change with it.
- **Wait for a busy Thread to go idle.** Rejected for now: the user would not know when the swap happens, and work they did not expect could run first.
- **Make a new Thread and move the children under it.** Rejected: open Requests, waits, and Messages all name the old Thread's id.
- **Seed the new session with Regent's record**, as a lost session is. Rejected: the record was made for a Thread with no other source, and costs context on every swap.
- **Start the new harness at once, to prove it works.** Rejected: a start without a prompt proves little, and a prompt would spend a turn the user did not ask for.
