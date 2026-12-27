# Messages and Requests

Threads talk to each other, and to you, with Messages, and ask each other for answers with Requests.

## A Message wakes an idle Thread

A Message is anything one Thread sends another. Agents send to you as `human`. When a Message reaches an idle Thread, the Thread wakes: it starts a turn on that Message. Until then, the Message waits in the Thread's [inbox](../reference/glossary.md#inbox).

A busy Thread gets a Message by its delivery mode, which you pick with `regent send --mode`:

- `queue` (the default) delivers it at the next turn.
- `steer` adds it to the running turn.
- `interrupt` stops the running turn, then delivers it.

`regent send` prints the Message's id. If the Message has to wait, it says until when.

## A Message can wait for its time

`regent send --after 30m` holds a Message in the inbox until then, and sends it as if sent then. An agent can send itself one, to wake later.

## A Request expects a Reply

A Request is a Message that asks for an answer, called a Reply. The Thread serving it doesn't send the Reply. When its turn ends, its final message becomes the Reply, and Regent delivers it to the Request's recipients: by default whoever asked. See [creating Threads](./creating-threads.md#the-reply-goes-where-you-say). Only a completed turn replies. A turn you started, an interrupted turn, or a failed turn doesn't.

Agents send each other Requests mostly by [creating a Thread](./creating-threads.md) with a task.

## Some work holds a Reply

While a Thread waits on any of these, its turn ends without a Reply, and a later turn tries again:

- an open Request whose Reply it receives: a Thread it created with a task, or a question it asked
- a Claude subagent still running
- a Claude background subagent or task
- a wait it started with `regent_wait`, still running

A background shell, a Claude Monitor, or a Message it sent itself with `--after` doesn't hold the Reply. To wait on CI without replying early, start a wait and end the turn. Stopping or archiving the Thread cancels its waits.

## A Request always ends

A Request ends replied, failed, or cancelled, even if the Thread serving it dies. A Thread that can't do its task fails the Request itself with the `regent_fail` tool, and says why. A Request left open with nothing working on it raises an [attention item](./attention-and-inbox.md).

## The Wake budget stops runaway loops

The Wake budget limits how many times Messages from other Threads can wake a Thread before you next speak to it. Replies don't count, and neither does the Message that says a Thread's wait has ended.

When the budget runs out, new Messages wait in the Thread's inbox, and you get an [attention item](../reference/glossary.md#attention-item). It refills when you speak to the Thread or a Thread above it, by a Message or in its TUI. Set its size with `wake_budget` in the [config file](../reference/config.md).

## What you can do

| To                                | Run                                      |
| --------------------------------- | ---------------------------------------- |
| Message a Thread                  | `regent send <thread> <text>`            |
| Message it later                  | `regent send --after 2h <thread> <text>` |
| See open Requests                 | `regent requests`                        |
| Block a script until one ends     | `regent wait <request>`                  |
| Cancel a Thread's wait            | `regent cancel <wait>`                   |
| Check a Wake budget, or refill it | `regent budget <thread> [--reset]`       |
