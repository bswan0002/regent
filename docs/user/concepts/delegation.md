# Delegation

Threads hand each other work. To delegate is to create a new Thread with only its task, and send it that task as a [Request](./messages-and-requests.md#a-request-expects-a-reply).

## Delegate creates a child Thread

The new Thread is a child, and the Thread it sits under is its parent. The parent is the Thread that delegated, its creator, unless the delegate names another or none. Agents delegate with a tool Regent gives them, and you with `regent delegate`.

- The child starts from a [role](./roles.md), which sets its [harness](../reference/glossary.md#harness), model, and [permission mode](../reference/glossary.md#permission-mode).
- The child shares its parent's workspace or gets an isolated one. See [projects and workspaces](./projects-and-workspaces.md).
- An agent's child gets the mode its role or flags say, as yours does, even one broader than the agent's.
- Stopping a parent stops every child below it.
- Your own child has no parent, as you are no Thread.

## The Reply goes where you say

The child's final message is its [Reply](../reference/glossary.md#reply). Who receives it is set apart from the parent: any of `parent`, `creator`, and `human` (your [inbox](../reference/glossary.md#inbox)), or nobody. By default it goes to the parent, or to your inbox when the child has no parent. A role can set its own default with `reply`, and a delegate's own choice beats it.

Each Thread that receives the Reply is woken by it. A Thread that doesn't is never woken or kept busy by the child. With nobody, the Reply stays on the child's Request.

## A child can answer to another Thread

A delegate can name any live Thread, in any [project](../reference/glossary.md#project), as the child's parent. The child is created in the parent's project, under its [roles](../reference/glossary.md#role) and limits. By default its Reply goes to the parent, not to the Thread that delegated.

The parent gets a notice naming the child, who delegated it, and its task. The notice never wakes the parent. It comes with the next Message Regent delivers to the parent, or, on Claude and pi, with a turn you start in the parent's TUI.

A delegate can also ask for no parent. An agent's child is then created in the agent's project, or the one it names, and still counts against the agent's own limits.

## Several tasks make a batch

One delegate can hand out several tasks. Each gets its own child, and their Requests form a batch. Each task can name its own parent, or none. Its wake policy decides how the Replies come back:

- `all`, the default, delivers them together once every Request has ended, whether replied, failed, or cancelled. Each recipient wakes once, or you get one inbox Message.
- `each` delivers each Reply as it comes.

A Request ends even if its child dies, so an `all` batch doesn't wait on a dead child. A child that goes idle without replying raises an [attention item](./attention-and-inbox.md).

## A child can ask a question

A child that needs information asks a question. Its parent or you can answer, and the first answer wins. A Thread with no parent asks you. Answer with `regent answer`, using the id that `regent requests` or `regent inbox` shows.

## What you can do

| To                                | Run                                            |
| --------------------------------- | ---------------------------------------------- |
| Hand off a task                   | `regent delegate <task>`                       |
| Give any Thread a child           | `regent delegate --parent <thread> <task>`     |
| Make a child with no parent       | `regent delegate --no-parent <task>`           |
| Send the Reply to you and me      | `regent delegate --reply human,creator <task>` |
| Hand off several tasks as a batch | `regent delegate <task> <task>…`               |
| See open Requests and batches     | `regent requests`                              |
| Block a script until they end     | `regent wait <request or batch>`               |
| Answer a question                 | `regent answer <question> <answer>`            |

For a full walk-through, see [delegate and walk away](../guides/delegate-and-walk-away.md).
