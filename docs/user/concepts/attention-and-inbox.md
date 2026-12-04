# Attention, Approvals, and the Inbox

When you come back to a busy fleet, two commands tell you what needs you. `regent attention` lists what only you can unblock, including Approvals that Threads wait on. `regent inbox` holds the Messages your Threads sent you.

## Attention items are what needs you

An Attention item is something only you can unblock, or something you should know, raised instead of failing silently.

**A Thread waits for you.** It asked for an Approval or asked a Question, sent you a Message, or spent its Wake budget.

**Work has stalled or failed.** A Request stayed open with nothing working on it, or a turn went quiet. A Thread kept crashing, its session couldn't resume, or its directory is missing. A Hook, a delivery, or regent's Adapter inside a Harness failed.

**regent acted for you.** An Account hit its usage limit, so its Threads wait for the reset; your own Messages still go through. Archiving kept a Workspace that held unsaved work. regent answered a dialog a Headless Harness opened for a person.

`regent attention` lists every open item with its Thread, how to resolve it, and the id `approve`, `deny`, or `answer` needs. `regent tui` shows how many are open. Most items resolve themselves when their cause clears: you answer the Approval, or you message the Thread. You never dismiss an item by hand.

For a notification when an item opens, add a `post-attention` [Hook](../reference/config.md#hooks).

## Approvals stop a Headless Thread

An Approval is a Headless Thread asking to do something outside its Permission mode. It's blocked until you answer. Only you can answer an Approval. An agent can't, even a Parent.

- `regent approve <id>` lets the call run. Add `--session` to allow it for the rest of the session.
- `regent deny <id> [reason]` refuses it. The agent hears your reason.

An Approval expires if it can no longer be answered: its turn ended, its process exited, or the Daemon restarted. The action didn't run, and the Thread doesn't continue on its own until you message it.

When you Attach a Thread, its TUI asks you natively instead, and regent raises no Approval. Not every Harness asks for Approvals. See [Harnesses](./harnesses.md).

## Your Inbox holds Messages sent to you

A Thread's Inbox holds the Messages sent to it that it hasn't received yet. You have one too, which agents send to as `human`.

`regent inbox` prints your unread Messages, oldest first, and marks them read. Each Message to you also raises an Attention item, which resolves when you read it or message that Thread.

## What you can do

| To                                     | Run                                 |
| -------------------------------------- | ----------------------------------- |
| See what needs you                     | `regent attention`                  |
| Approve a call                         | `regent approve <id>`               |
| Approve it for the rest of the session | `regent approve <id> --session`     |
| Refuse a call                          | `regent deny <id> [reason]`         |
| Answer a Question                      | `regent answer <question> <answer>` |
| Read Messages sent to you              | `regent inbox`                      |

To clear it all after time away, see [Triage after being away](../guides/triage.md).
