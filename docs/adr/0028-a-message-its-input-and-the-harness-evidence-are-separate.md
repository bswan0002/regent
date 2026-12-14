# A Message, the input sent for it, and the Harness's evidence are separate records

A Harness can rewrite what it is given. pi replaces `/skill:name args` with the skill's file, so text alone can't say which delivery an echo or a dropped input belongs to, and two equal Messages can swap receipts. regent therefore keeps three things apart: what the author wrote and selected (`messages.body` and `mentions`), what the Driver wrote to the Harness (`deliveries.sent_text`), and what the Harness showed of it (`deliveries.input_id` and `skill_loaded`). The delivery's id joins them (#900).

A Driver takes the prompt as text that works by itself, and beside it what its authors selected (#904). A name alone starts no skill, so that text asks the agent to load each one (#903). The Driver alone decides whether its Harness's own form says the same thing. It chooses before the send, gives the Harness all of the skills or none of them, and never sends the other form afterwards.

- **One skill that opens its one Message** can be a command with arguments. That is all pi and Claude Code have: `/name` elsewhere in a prompt is text to them, so any other selection goes as text.
- **Any selection** can go beside the text to Codex and OpenCode, which load several skills and leave the text whole and in order.

| Harness (version checked) | Skills sent as                                                                                                  | As text instead                                                                                                                                   | Identity that survives                                                   | Proof in the stream that the skill loaded |
| ------------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ----------------------------------------- |
| pi 1.10                   | `/skill:name args`, if pi lists it, also in a steer                                                             | Any but one opening skill, and a name with a space. The note gives the files pi lists                                                             | The message's creation time, equal in the live echo and the session file | The expanded block in the echo            |
| Claude Code 2.1.346       | `/name args`, if exactly one command has that name, or its full name as an alias, and the session has the skill | Any but one opening skill, and a steer, because a command waits for the next turn                                                                 | regent's message `uuid`                                                  | None. Only the transcript shows it        |
| Codex 0.177.3             | `$name` in the text and a `skill` item with its file for each                                                   | A steer, because `turn/steer` accepts the item and loads nothing; a name with several files and none chosen. The note gives the files Codex lists | regent's client id                                                       | None                                      |
| OpenCode 2.5.1            | The text and `skills: [{ id }]`, also in a steer. The text says they are loaded, or the model loads each again  | A skill OpenCode still does not list after about two seconds of asking. A new server lists none at first                                          | regent's prompt metadata                                                 | None used                                 |

## Considered Options

- **t3code's rule for pi, that an echo is the oldest unread steer**: rejected. A run's opening prompt can be echoed after a steer was sent, and a follow-up can have the steer's text.
- **An id in the prompt's text**: rejected. The model and the user would read it, and an extension can still rewrite it.
- **The RPC answer's id as the identity**: rejected. It says that pi took the command, and names no entry in the stream or the session file.

## Consequences

- pi's echoes and cleared queues are matched by text or skill, queue, and creation time. If two deliveries still fit, regent names neither. The turn's end or the settle then resolves them, under ADR-0017.
- `skill_loaded` is set only on the Harness's own proof. Its absence means nothing, moves no delivery, and never causes another send.
- Chat pairs a Message with a native prompt by `input_id` first. The text-and-time rule remains only for a pair where a side has no id, and never joins two different ids.
- Claude, Codex and OpenCode history already leave out regent's own prompts by id, so only pi records an `input_id`.
- Attached to pi or Claude, a skill goes as text: regent's deliveries enter the TUI through an extension message or a channel, which parse no command. Codex and OpenCode share their process with the TUI, so there the Driver still chooses.
- Claude's Skill tool refuses a skill with `disable-model-invocation`, and says not to work around it. So one that does not open its Message, or that is steered or sent to an attached Claude, is not loaded. The note asks the agent to say so.
- Claude names its session's skills only as a turn opens. Before a session process's first turn, a skill Claude comes with, such as `code-review`, goes as text: its command looks like `/clear`, which is no skill.
