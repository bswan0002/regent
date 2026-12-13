# Attention, approvals, and the inbox

When you come back to a busy fleet, one command tells you what needs you: `regent inbox`. It lists the same things, in the same order, as the Inbox tab of `regent tui`.

## Attention items are what needs you

An attention item is something only you can unblock, or something you should know, raised instead of failing silently.

**A Thread waits for you.** It asked for an approval or asked a [question](../reference/glossary.md#question), sent you a Message, or spent its Wake budget.

**Work has stalled or failed.** A Request stayed open with nothing working on it, or a turn went quiet. A Thread kept crashing, its session couldn't resume, or its directory is missing. A [hook](../reference/glossary.md#hook), a delivery, or Regent's adapter inside a [harness](../reference/glossary.md#harness) failed.

**Regent acted for you.** An account hit its usage limit, so its Threads wait for the reset; your own Messages still go through. Archiving kept a workspace that held unsaved work. Regent answered a dialog a [headless](../reference/glossary.md#headless) harness opened for a person.

`regent inbox` lists every open item with its Thread and the id `approve`, `deny`, or `answer` needs, and each item but a Message with how to resolve it. `regent tui` shows how many are open and how many are new to you. Looking at one there marks it seen, not resolved. A Message stays new until you read it. Most items resolve themselves when their cause clears: you answer the approval, or you message the Thread. You never dismiss an item by hand.

For a notification when an item opens, add a `post-attention` [hook](../reference/config.md#hooks).

## Approvals stop a headless Thread

An approval is a headless Thread asking to do something outside its [permission mode](../reference/glossary.md#permission-mode). It's blocked until someone answers. You usually do, but an agent can too: an agent runs every `regent` command you can, on any Thread, and its own permission mode decides whether it may run that command at all. An agent whose mode lets it run any command, such as `bypassPermissions` or any [pi Thread](./harnesses.md#pi-has-no-permission-prompts), runs them without asking you. Regent records which agent did it.

- `regent approve <id>` lets the call run. Add `--session` to allow it for the rest of the session.
- `regent deny <id> [reason]` refuses it. The agent hears your reason.

An approval expires if it can no longer be answered: its turn ended, its process exited, or the [daemon](../reference/glossary.md#daemon) restarted. The action didn't run, and the Thread doesn't continue on its own until you message it.

When you [attach](../reference/glossary.md#attach) a Thread, its TUI asks you natively instead, and Regent raises no approval. Not every harness asks for approvals. See [harnesses](./harnesses.md).

## Your inbox holds everything that needs you

A Thread's inbox holds the Messages sent to it that it hasn't received yet. You have one too, which agents send to as `human`, and it also holds your attention items.

`regent inbox` lists approvals, questions and Messages first. It marks the Messages it lists read. [Chat](../reference/glossary.md#chat) reads the ones you see. Attaching reads all from that Thread. `--all` includes read Messages and resolved items.

## What you can do

| To                                     | Run                                 |
| -------------------------------------- | ----------------------------------- |
| See what needs you                     | `regent inbox`                      |
| Approve a call                         | `regent approve <id>`               |
| Approve it for the rest of the session | `regent approve <id> --session`     |
| Refuse a call                          | `regent deny <id> [reason]`         |
| Answer a question                      | `regent answer <question> <answer>` |

To clear it all after time away, see [Triage after being away](../guides/triage.md).
