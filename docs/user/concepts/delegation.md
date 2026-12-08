# Delegation

Threads hand each other work. To delegate is to create a new Thread with only its task, and send it that task as a [Request](./messages-and-requests.md#a-request-expects-a-reply).

## Delegate creates a child Thread

The new Thread is a child, and the Thread it reports to is its parent. A child with no parent reports to you. Agents delegate with a tool Regent gives them, and you with `regent delegate`.

- The child starts from a [role](./roles.md), which sets its [harness](../reference/glossary.md#harness), model, and [permission mode](../reference/glossary.md#permission-mode).
- The child shares its parent's workspace or gets an isolated one. See [projects and workspaces](./projects-and-workspaces.md).
- An agent's child gets the mode its role or flags say, as yours does, even one broader than the agent's.
- Stopping a parent stops every child below it.
- Without `--parent`, your child has no parent, and its Reply comes to your inbox.

## A child can answer to another Thread

A delegate can name any live Thread, in any [project](../reference/glossary.md#project), as the child's parent. The child is created in the parent's project, under its [roles](../reference/glossary.md#role) and limits. Its Reply goes to the parent, not to the Thread that delegated. When an agent delegates this way, the child gets the narrower of the agent's permission mode and the default of the child's role.

The parent gets a notice naming the child, who delegated it, and its task. The notice never wakes the parent. It comes with the next Message Regent delivers to the parent, or, on Claude and pi, with a turn you start in the parent's TUI.

An agent can also name [`human`](../reference/glossary.md#human) as the parent. The child is created in the agent's project with no parent, and its Reply comes to your inbox, not to the agent. The agent learns the child started and carries on. To pass the findings back, `regent send` them to the agent.

## Several tasks make a batch

One delegate can hand out several tasks. Each gets its own child, and their Requests form a batch. Its wake policy decides how the Replies come back:

- `all`, the default, delivers them together once every Request has ended, whether replied, failed, or cancelled. The parent wakes once, or you get one inbox Message.
- `each` delivers each Reply as it comes.

A Request ends even if its child dies, so an `all` batch doesn't wait on a dead child. A child that goes idle without replying raises an [attention item](./attention-and-inbox.md).

## A child can ask a question

A child that needs information asks a question. Its parent or you can answer, and the first answer wins. A Thread with no parent asks you. Answer with `regent answer`, using the id that `regent requests` or `regent attention` shows.

## What you can do

| To                                | Run                                        |
| --------------------------------- | ------------------------------------------ |
| Hand off a task                   | `regent delegate <task>`                   |
| Give any Thread a child           | `regent delegate --parent <thread> <task>` |
| From an agent, report to you      | `regent delegate --parent human <task>`    |
| Hand off several tasks as a batch | `regent delegate <task> <task>…`           |
| See open Requests and batches     | `regent requests`                          |
| Block a script until they end     | `regent wait <request or batch>`           |
| Answer a question                 | `regent answer <question> <answer>`        |

For a full walk-through, see [delegate and walk away](../guides/delegate-and-walk-away.md).
