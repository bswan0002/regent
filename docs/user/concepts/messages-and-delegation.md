# Messages, Requests, and delegation

Threads talk to each other, and to you, with Messages. A Thread can hand work to a new Thread and get the answer back, and so can you.

## A Message wakes an idle Thread

A Message is anything one Thread sends another. Agents send to you as `human`. When a Message reaches an idle Thread, the Thread Wakes: it starts a turn on that Message. Until a Thread receives a Message, the Message waits in that Thread's Inbox.

A busy Thread gets a Message by its delivery mode, which you pick with `regent send --mode`:

- `queue` (the default) delivers it at the next turn.
- `steer` adds it to the running turn.
- `interrupt` stops the running turn, then delivers it.

## A Request expects a Reply

A Request is a Message that asks for an answer, called a Reply. The Thread that gets a Request works on it for as many turns as it takes. When that Thread has nothing outstanding, its final message becomes the Reply, and regent delivers it to the Thread that asked.

A Request always ends: replied, failed, or cancelled. It never stays open because the Thread serving it died. A Request left open with nothing working on it raises an [Attention item](./attention-and-inbox.md).

## Delegate creates a Child Thread

To Delegate is to create a new Thread with only its task, and send it that task as a Request. The new Thread is a Child, and the Thread it reports to is its Parent. Agents Delegate with a tool regent gives them. You Delegate with `regent delegate`.

- The Child starts from a [Role](./roles.md), which sets its Harness, model, and Permission mode.
- The Child shares its Parent's Workspace or gets an isolated one. See [Projects and Workspaces](./projects-and-workspaces.md).
- An agent's Child never gets a broader Permission mode than the agent has. Your own Delegates aren't capped, even with `--parent`.
- Stopping a Parent stops every Child below it.
- Without `--parent`, your Child has no Parent, and its Reply comes to your Inbox.

## A Child can ask a Question

A Child that needs information asks a Question. Its Parent or you can answer, and the first answer wins. A Thread with no Parent asks you. Answer with `regent answer`, using the id that `regent requests` or `regent attention` shows.

## The Wake budget stops runaway loops

Threads that message each other can keep each other busy without end. The Wake budget limits how many times Messages from other Threads can Wake a Thread before you next speak to it. Replies don't count.

When the budget runs out, new Messages wait in the Thread's Inbox, and you get an Attention item. The budget refills when you speak to the Thread or to a Thread above it, by a Message or by typing in its TUI. Set its size with `wake_budget` in the [config file](../reference/config.md).

## What you'll see

`regent send` prints the first outcome of a Message, such as woke, queued, or held. `regent list` shows each Thread's Inbox count and Wake budget left. `regent requests` lists open Requests: who asked whom, how long ago, and the task's first line.

## What you can do

| To                                | Run                                        |
| --------------------------------- | ------------------------------------------ |
| Message a Thread                  | `regent send <thread> <text>`              |
| Hand off a task                   | `regent delegate <task>`                   |
| Give an existing Thread a Child   | `regent delegate --parent <thread> <task>` |
| Answer a Question                 | `regent answer <question> <answer>`        |
| Check a Wake budget, or refill it | `regent budget <thread> [--reset]`         |

For a full walk-through, see [Delegate and walk away](../guides/delegate-and-walk-away.md).
