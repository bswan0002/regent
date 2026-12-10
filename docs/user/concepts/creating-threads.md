# Creating Threads

`regent create`, or the tool Regent gives agents, starts a new Thread from a [role](./roles.md) and, if you give it a task, sends it that task as a [Request](./messages-and-requests.md#a-request-expects-a-reply).

## A create sets a parent

The Thread that sits above another is its parent, and the one below is its child. An agent's create makes a child of the agent, whether it uses the tool or runs `regent create` in its shell. A create can name another parent, or none. Your own Threads have no parent unless you name one, as you are no Thread.

- The role sets the new Thread's [harness](../reference/glossary.md#harness), model, and [permission mode](../reference/glossary.md#permission-mode). Without `--role`, it's the project's `default_role`, else `general`.
- The Thread shares its parent's workspace or gets an isolated one. See [projects and workspaces](./projects-and-workspaces.md).
- An agent's child gets the mode its role or flags say, as yours does, even one broader than the agent's.
- Stopping a parent stops every child below it.

## A task is optional

With a task, the Thread runs its first turn on it as a Request. Without one, it's idle until someone sends it a Message.

A role with `attach = true` opens the new Thread in its native TUI, in Rex. `--attach` and `--no-attach` change that for one create. An attached Thread given a task starts on it in the TUI.

## The Reply goes where you say

The Thread's final message is its [Reply](../reference/glossary.md#reply). Who receives it is set apart from the parent: any of `parent`, `creator`, and `human` (your [inbox](../reference/glossary.md#inbox)), or nobody. By default it goes to the parent, or to your inbox when there is none, attached or not. A role can set its own default with `reply`, and a create's own choice beats it.

Each Thread that receives the Reply is woken by it. A Thread that doesn't is never woken or kept busy by the child. With nobody, the Reply stays on the Request, and the Thread isn't told to send one.

## A child can answer to another Thread

A create can name any live Thread, in any [project](../reference/glossary.md#project), as the parent. The child is created in the parent's project, under its [roles](../reference/glossary.md#role) and limits. By default its Reply goes to the parent, not to the creator.

The parent gets a notice naming the child, its creator, and its task. The notice never wakes the parent: it comes with the parent's next turn.

An agent's create with no parent counts against the agent's own limits, in whatever project it is created.

## Several tasks make a batch

One create can hand out several tasks. Each gets its own Thread, and their Requests form a batch. Each task can name its own parent, or none. Its wake policy decides how the Replies come back:

- `all`, the default, delivers them together once every Request has ended, whether replied, failed, or cancelled. Each recipient wakes once, or you get one inbox Message.
- `each` delivers each Reply as it comes.

A Request ends even if its Thread dies. A Thread that goes idle without replying raises an [attention item](./attention-and-inbox.md).

## A child can ask a question

A child that needs information asks a question. Its parent or you can answer, and the first answer wins. A Thread with no parent asks you. Answer with `regent answer`, using the id that `regent requests` or `regent inbox` shows.

## What you can do

| To                                | Run                                          |
| --------------------------------- | -------------------------------------------- |
| Start an idle Thread              | `regent create`                              |
| Hand off a task                   | `regent create <task>`                       |
| Open it in its TUI                | `regent create --attach <task>`              |
| Give any Thread a child           | `regent create --parent <thread> <task>`     |
| Make a Thread with no parent      | `regent create --no-parent <task>`           |
| Send the Reply to you and me      | `regent create --reply human,creator <task>` |
| Hand off several tasks as a batch | `regent create <task> <task>…`               |
| See open Requests and batches     | `regent requests`                            |
| Block a script until they end     | `regent wait <request or batch>`             |
| Answer a question                 | `regent answer <question> <answer>`          |

For a full walk-through, see [hand off and walk away](../guides/hand-off-and-walk-away.md).
