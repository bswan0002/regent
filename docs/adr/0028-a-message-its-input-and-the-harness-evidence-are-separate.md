# A Message, the input sent for it, and the Harness's evidence are separate records

A Harness can rewrite what it is given. pi replaces `/skill:name args` with the skill's file, so text alone can't say which delivery an echo or a dropped input belongs to, and two equal Messages can swap receipts. regent therefore keeps three things apart: what the author wrote and selected (`messages.body` and `mentions`), what the Driver wrote to the Harness (`deliveries.sent_text`), and what the Harness showed of it (`deliveries.input_id` and `skill_loaded`). The delivery's id joins them (#900).

A Driver takes the prompt as text, and also as a skill when the prompt is one Message that opens with the only skill its author selected. Any other selection goes as text, whole and in order, and stays on the Message. That text asks the agent to load each skill its author selected, because a name alone starts none (#903). A skill whose Harness has several of that name also goes as text, with its file. The Driver alone turns the skill into its Harness's form. It chooses the form before the send and never sends the other form afterwards.

| Harness (version checked) | Skill sent as                                                                                                                     | Identity that survives                                                   | Proof in the stream that the skill loaded |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ----------------------------------------- |
| pi 1.10                   | `/skill:name args`, if pi lists it                                                                                                | The message's creation time, equal in the live echo and the session file | The expanded block in the echo            |
| Claude Code 2.1.346       | `/name args`, if Claude lists it. A steer goes as text, because a command waits for the next turn                                 | regent's message `uuid`                                                  | None. Only the transcript shows it        |
| Codex 0.177.3             | `$name args` and a `skill` item, if Codex lists it. A steer goes as text, because `turn/steer` accepts the item and loads nothing | regent's client id                                                       | None                                      |
| OpenCode 2.5.1            | The text and `skills: [{ id }]`, if OpenCode lists it                                                                             | regent's prompt metadata                                                 | None used                                 |

## Considered Options

- **t3code's rule for pi, that an echo is the oldest unread steer**: rejected. A run's opening prompt can be echoed after a steer was sent, and a follow-up can have the steer's text.
- **An id in the prompt's text**: rejected. The model and the user would read it, and an extension can still rewrite it.
- **The RPC answer's id as the identity**: rejected. It says that pi took the command, and names no entry in the stream or the session file.

## Consequences

- pi's echoes and cleared queues are matched by text or skill, queue, and creation time. If two deliveries still fit, regent names neither. The turn's end or the settle then resolves them, under ADR-0017.
- `skill_loaded` is set only on the Harness's own proof. Its absence means nothing, moves no delivery, and never causes another send.
- Chat pairs a Message with a native prompt by `input_id` first. The text-and-time rule remains only for a pair where a side has no id, and never joins two different ids.
- Claude, Codex and OpenCode history already leave out regent's own prompts by id, so only pi records an `input_id`.
- Attached, a skill goes as text: regent's deliveries enter the TUI through a channel or an extension message, which parse no command.
