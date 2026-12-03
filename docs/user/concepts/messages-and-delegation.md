# Messages, Requests, and delegation

Threads talk to each other, and to you, with Messages, and hand each other work.

## A Message wakes an idle Thread

A Message is anything one Thread sends another. Agents send to you as `human`. When a Message reaches an idle Thread, the Thread Wakes: it starts a turn on that Message. Until then, the Message waits in the Thread's Inbox.

A busy Thread gets a Message by its delivery mode, which you pick with `regent send --mode`:

- `queue` (the default) delivers it at the next turn.
- `steer` adds it to the running turn.
- `interrupt` stops the running turn, then delivers it.

## A Message can wait for its time

`regent send --after 30m` holds a Message in the Inbox until then, and sends it as if sent then. An agent can send itself one, to Wake later.

## A Request expects a Reply

A Request is a Message that asks for an answer, called a Reply. When the Thread that gets it has nothing outstanding, its final message becomes the Reply, and regent delivers it to whoever asked.

A Request always ends: replied, failed, or cancelled, even if the Thread serving it dies. A Thread that can't do its task fails the Request itself with the `regent_fail` tool, and says why. A Request left open with nothing working on it raises an [Attention item](./attention-and-inbox.md).

## Delegate creates a Child Thread

To Delegate is to create a new Thread with only its task, and send it that task as a Request. The new Thread is a Child, and the Thread it reports to is its Parent. Agents Delegate with a tool regent gives them, and you with `regent delegate`.

- The Child starts from a [Role](./roles.md), which sets its Harness, model, and Permission mode.
- The Child shares its Parent's Workspace or gets an isolated one. See [Projects and Workspaces](./projects-and-workspaces.md).
- An agent's Child never gets a broader Permission mode than the agent has. Yours aren't capped.
- Stopping a Parent stops every Child below it.
- Without `--parent`, your Child has no Parent, and its Reply comes to your Inbox.

## A Child can answer to another Thread

A Delegate can name any live Thread, in any Project, as the Child's Parent. The Child is created in the Parent's Project, under its Roles and limits. Its Reply goes to the Parent, not to the Thread that delegated. The Child's Permission mode is no broader than the delegating agent's or its Role's default.

The Parent gets a notice naming the Child, who delegated it, and its task. It never Wakes the Parent, and comes with its next turn (Codex: its next Message).

## Several tasks make a Batch

One Delegate can hand out several tasks. Each gets its own Child, and their Requests form a Batch. Its Wake policy decides how the Replies come back:

- `all`, the default, delivers them together once every Child has ended. The Parent Wakes once, or you get one Inbox Message.
- `each` delivers each Reply as it comes.

Every Request in a Batch ends, so an `all` Batch never waits forever.

## A Child can ask a Question

A Child that needs information asks a Question. Its Parent or you can answer, and the first answer wins. A Thread with no Parent asks you. Answer with `regent answer`, using the id that `regent requests` or `regent attention` shows.

## The Wake budget stops runaway loops

The Wake budget limits how many times Messages from other Threads can Wake a Thread before you next speak to it. Replies don't count.

When the budget runs out, new Messages wait in the Thread's Inbox, and you get an Attention item. It refills when you speak to the Thread or a Thread above it, by a Message or in its TUI. Set its size with `wake_budget` in the [config file](../reference/config.md).

## What you'll see

`regent send` prints a Message's first outcome: woke, queued, held, or delayed. `regent show` lists delayed Messages with their times. `regent list` shows each Thread's Inbox count and Wake budget left. `regent requests` lists open Requests and their Batches. `regent wait` blocks a script until a Request or Batch ends.

## What you can do

| To                                | Run                                        |
| --------------------------------- | ------------------------------------------ |
| Message a Thread                  | `regent send <thread> <text>`              |
| Message it later                  | `regent send --after 2h <thread> <text>`   |
| Hand off a task                   | `regent delegate <task>`                   |
| Give any Thread a Child           | `regent delegate --parent <thread> <task>` |
| Hand off several tasks as a Batch | `regent delegate <task> <task>…`           |
| Answer a Question                 | `regent answer <question> <answer>`        |
| Check a Wake budget, or refill it | `regent budget <thread> [--reset]`         |

For a full walk-through, see [Delegate and walk away](../guides/delegate-and-walk-away.md).
