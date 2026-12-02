# Attention, Approvals, and the Inbox

When you come back to a busy fleet, two commands tell you what needs you. `regent attention` lists what only you can unblock, including Approvals that Threads wait on. `regent inbox` holds the Messages your Threads sent you.

## Attention items are what needs you

An Attention item is something only you can unblock, or something you should know. regent raises one instead of failing silently. You'll see one when:

- a Thread waits for your Approval, or an Approval expired
- a Question has gone unanswered
- a Thread's Wake budget is spent
- a Request has stayed open with nothing working on it
- a Thread sent you a Message
- a delivery or another background step failed after regent retried it
- regent's Adapter inside a Harness doesn't match the running Daemon
- a Claude Code Thread couldn't start in its hidden TUI, so it started Headless
- regent answered a dialog that a Headless Harness opened for a person, such as a question to you or a proposed plan
- regent couldn't resume a Thread's session, or something outside regent wrote to it
- a Thread kept crashing, so regent stopped restarting it
- archiving a Thread kept its isolated Workspace, because removing it would lose work
- a Hook failed, or regent stopped a chain of Hooks

Each item says how to resolve it. Most items resolve themselves when their cause clears. For example, you answer the Approval, or you message the Thread. You never dismiss an item by hand.

For a notification when an item opens, add a `post-attention` [Hook](../reference/config.md#hooks).

## Approvals stop a Headless Thread

An Approval is a Headless Thread asking to do something outside its Permission mode, such as running a command its mode doesn't allow. The Thread is blocked until you answer. Only you can answer an Approval. An agent can't, even a Parent.

- `regent approve <id>` lets the call run. Add `--session` to allow the same call for the rest of the Thread's session.
- `regent deny <id> [reason]` refuses it. The agent hears your reason.

An Approval expires if it can no longer be answered: its turn ended, its process exited, or the Daemon restarted. The action didn't run, and the Thread doesn't continue on its own until you message it.

When you Attach a Thread, its TUI asks you natively instead, and regent raises no Approval. Not every Harness asks for Approvals. See [Harnesses](./harnesses.md).

## Your Inbox holds Messages sent to you

A Thread's Inbox holds the Messages sent to it that it hasn't received yet. You have one too, which agents send to as `human`. A Thread writes to you when it wants you to know something but doesn't need an answer.

`regent inbox` prints your unread Messages, oldest first, and marks them read. Each Message to you also raises an Attention item, which resolves when you read it or message that Thread.

## What you'll see

`regent attention` lists every open item with the Thread it concerns and how to resolve it, including the id that `approve`, `deny`, or `answer` needs. `regent tui` shows how many items are open.

## What you can do

| To                                     | Run                                 |
| -------------------------------------- | ----------------------------------- |
| See what needs you                     | `regent attention`                  |
| Approve a call                         | `regent approve <id>`               |
| Approve it for the rest of the session | `regent approve <id> --session`     |
| Refuse a call                          | `regent deny <id> [reason]`         |
| Answer a Question                      | `regent answer <question> <answer>` |
| Read Messages sent to you              | `regent inbox`                      |

For a routine to clear all of it after time away, see [Triage after being away](../guides/triage.md).
