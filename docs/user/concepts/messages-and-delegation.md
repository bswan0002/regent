# Messages, Requests, and delegation

Threads talk to each other, and to you, with Messages, and hand each other work.

## A Message wakes an idle Thread

A Message is anything one Thread sends another. Agents send to you as `human`. When a Message reaches an idle Thread, the Thread wakes: it starts a turn on that Message. Until then, the Message waits in the Thread's [inbox](../reference/glossary.md#inbox).

A busy Thread gets a Message by its delivery mode, which you pick with `regent send --mode`:

- `queue` (the default) delivers it at the next turn.
- `steer` adds it to the running turn.
- `interrupt` stops the running turn, then delivers it.

`regent send` prints what happened first: woke, queued, held, or delayed.

## A Message can wait for its time

`regent send --after 30m` holds a Message in the inbox until then, and sends it as if sent then. An agent can send itself one, to wake later.

## A Request expects a Reply

A Request is a Message that asks for an answer, called a Reply. The Thread serving it doesn't send the Reply: when its turn ends, its final message becomes the Reply, and Regent delivers it to whoever asked. Only a completed turn replies. A turn you started, an interrupted turn, or a failed turn doesn't.

## Some work holds a Reply

While a Thread waits on any of these, its turn ends without a Reply, and a later turn tries again:

- an open Request it sent: a child it delegated to, or a question it asked
- a Claude subagent still running
- a Claude background subagent or task

A background shell, a Claude Monitor, or a Message it sent itself with `--after` doesn't hold the Reply. So a Thread that ends its turn to wait on CI replies before CI finishes, with whatever it said last.

A Request always ends: replied, failed, or cancelled, even if the Thread serving it dies. A Thread that can't do its task fails the Request itself with the `regent_fail` tool, and says why. A Request left open with nothing working on it raises an [attention item](./attention-and-inbox.md).

## Delegate creates a child Thread

To delegate is to create a new Thread with only its task, and send it that task as a Request. The new Thread is a child, and the Thread it reports to is its parent. Agents delegate with a tool Regent gives them, and you with `regent delegate`.

- The child starts from a [role](./roles.md), which sets its [harness](../reference/glossary.md#harness), model, and [permission mode](../reference/glossary.md#permission-mode).
- The child shares its parent's workspace or gets an isolated one. See [projects and workspaces](./projects-and-workspaces.md).
- An agent's child never gets a broader permission mode than the agent has. Yours aren't capped.
- Stopping a parent stops every child below it.
- Without `--parent`, your child has no parent, and its Reply comes to your inbox.

## A child can answer to another Thread

A delegate can name any live Thread, in any [project](../reference/glossary.md#project), as the child's parent. The child is created in the parent's project, under its [roles](../reference/glossary.md#role) and limits. Its Reply goes to the parent, not to the Thread that delegated.

## Several tasks make a batch

One delegate can hand out several tasks. Each gets its own child, and their Requests form a batch. Its wake policy decides how the Replies come back:

- `all`, the default, delivers them together once every child has ended. The parent wakes once, or you get one inbox Message.
- `each` delivers each Reply as it comes.

## A child can ask a question

A child that needs information asks a question. Its parent or you can answer, and the first answer wins. A Thread with no parent asks you. Answer with `regent answer`, using the id that `regent requests` or `regent attention` shows.

## The Wake budget stops runaway loops

The Wake budget limits how many times Messages from other Threads can wake a Thread before you next speak to it. Replies don't count, and neither does the Message that says a Thread's wait has ended.

When the budget runs out, new Messages wait in the Thread's inbox, and you get an [attention item](../reference/glossary.md#attention-item). It refills when you speak to the Thread or a Thread above it, by a Message or in its TUI. Set its size with `wake_budget` in the [config file](../reference/config.md).

## What you can do

| To                                | Run                                        |
| --------------------------------- | ------------------------------------------ |
| Message a Thread                  | `regent send <thread> <text>`              |
| Message it later                  | `regent send --after 2h <thread> <text>`   |
| Hand off a task                   | `regent delegate <task>`                   |
| Give any Thread a child           | `regent delegate --parent <thread> <task>` |
| Hand off several tasks as a batch | `regent delegate <task> <task>…`           |
| See open Requests and batches     | `regent requests`                          |
| Block a script until they end     | `regent wait <request or batch>`           |
| Answer a question                 | `regent answer <question> <answer>`        |
| Check a Wake budget, or refill it | `regent budget <thread> [--reset]`         |

For a full walk-through, see [delegate and walk away](../guides/delegate-and-walk-away.md).
