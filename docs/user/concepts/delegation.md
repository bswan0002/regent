# Delegation

Threads hand each other work. To delegate is to create a new Thread with only its task, and send it that task as a [Request](./messages-and-requests.md#a-request-expects-a-reply).

## Delegate creates a child Thread

The new Thread is a child, and the Thread it reports to is its parent. Agents delegate with a tool Regent gives them, and you with `regent delegate`.

- The child starts from a [role](./roles.md), which sets its [harness](../reference/glossary.md#harness), model, and [permission mode](../reference/glossary.md#permission-mode).
- The child shares its parent's workspace or gets an isolated one. See [projects and workspaces](./projects-and-workspaces.md).
- An agent's child never gets a broader permission mode than the agent has. Yours aren't capped.
- Stopping a parent stops every child below it.
- Without `--parent`, your child has no parent, and its Reply comes to your inbox.

## A child can answer to another Thread

A delegate can name any live Thread, in any [project](../reference/glossary.md#project), as the child's parent. The child is created in the parent's project, under its [roles](../reference/glossary.md#role) and limits. Its Reply goes to the parent, not to the Thread that delegated. The child's permission mode is no broader than the delegating agent's or its role's default.

The parent gets a notice naming the child, who delegated it, and its task. The notice never wakes the parent: it comes with the parent's next turn (Codex: its next Message).

## Several tasks make a batch

One delegate can hand out several tasks. Each gets its own child, and their Requests form a batch. Its wake policy decides how the Replies come back:

- `all`, the default, delivers them together once every child has ended. The parent wakes once, or you get one inbox Message.
- `each` delivers each Reply as it comes.

Every Request in a batch ends, so an `all` batch never waits forever.

## A child can ask a question

A child that needs information asks a question. Its parent or you can answer, and the first answer wins. A Thread with no parent asks you. Answer with `regent answer`, using the id that `regent requests` or `regent attention` shows.

## What you can do

| To                                | Run                                        |
| --------------------------------- | ------------------------------------------ |
| Hand off a task                   | `regent delegate <task>`                   |
| Give any Thread a child           | `regent delegate --parent <thread> <task>` |
| Hand off several tasks as a batch | `regent delegate <task> <task>…`           |
| See open Requests and batches     | `regent requests`                          |
| Block a script until they end     | `regent wait <request or batch>`           |
| Answer a question                 | `regent answer <question> <answer>`        |

For a full walk-through, see [delegate and walk away](../guides/delegate-and-walk-away.md).
