# A sent delivery is never requeued without evidence that it was not read

A delivery is sent from the moment the Driver is about to write its prompt to the Harness. A command records it, and commits, before the write. From then on regent never puts its Messages back in the Inbox, or prompts it again, unless the evidence shows the Harness did not read it. The evidence is a refusal from the Harness or a dropped input while the process lives. After the process is gone, it is the Harness's own record: the Claude transcript, the pi session file, or the Codex rollout and queue. Before this rule a delivery stayed `scheduled` until the Harness answered, so a prompt the Harness already held looked exactly like one never sent. Attach, process exit, recovery and the effect retry could each send it again, and a Request could run twice (#382, #379, #375).

## Considered Options

- **Cyclops's rule: never retry after the write, and send everything past it to a person** (`docs/research/prior-art-cyclops.md`, idea 1): rejected. Cyclops types into a human's composer and can't see what happened. regent owns the process and can usually prove from the Harness's record whether the prompt was read, so an Attention item after every restart would be noise.
- **Record the boundary in the deliver effect, before it calls the Supervisor**: rejected. Starting a process and resuming its session happen before the write, so their failures would land past the boundary. With the boundary at the write, any error raised before it is safe to retry and any error after it isn't, with no list of error kinds to maintain.
- **A separate "handing over" status between `scheduled` and `sent`**: rejected. Both statuses would follow the same rule, and nothing acts on the difference. `sent` now means "handed to the Harness, not yet known to be read".

## Consequences

- One table of allowed delivery transitions is enforced in the commands. The boundary command and every requeue are ordered against each other, and the boundary is refused once its process's Lease is gone.
- When the evidence can't decide, regent resends into the same session with a note that the Message may be a repeat. The agent can see its own context; regent can't.
- A new attach that cancels a pending settle ends it with no evidence (#705). The settle's deliveries go to the new TUI, which resumes the same session, as possible repeats, as when the evidence can't decide.
- Each Harness settles in its own way. Claude and Codex match an id that regent derives from the delivery. Headless pi has no id, so a prompt counts as unread only if no new user prompt appears at all. Codex may later run a prompt left in its on-disk queue, so regent deletes such a leftover before calling it unread.
- An attached Claude TUI that still runs can hold a delivery that no turn took: a crash cut its push, or no report of the turn that read it reached regent (#560). With no turn open, regent settles it from the transcript as a detach would, while the TUI stays open. A live TUI's queue is evidence too: a prompt Claude Code has queued is in hand, so it counts as read. A transcript not found proves neither read nor loss, so the delivery goes again, marked as a possible repeat. Only a TUI regent can't steer is settled this way: it holds one delivery at a time, and only while idle. t3code has no counterpart, because it has no attached TUI.
