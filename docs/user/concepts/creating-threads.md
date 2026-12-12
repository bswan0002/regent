# Creating Threads

`regent create`, or the tool Regent gives agents, starts a new [Thread](../reference/glossary.md#thread) from a [role](../reference/glossary.md#role) and, if you give it a task, sends it that task as a [Request](../reference/glossary.md#request).

## A create sets a parent

The Thread that sits above another is its parent, and the one below is its child. An agent's create makes a child of the agent, from the tool or its shell. Your own Threads have no parent unless you name one. A role with `parent = "none"` gives an agent's creates none either, unless they name one.

- The role sets the new Thread's [harness](../reference/glossary.md#harness), model, and [permission mode](../reference/glossary.md#permission-mode). Without `--role`, it's the project's `default_role`, else `general`.
- The Thread shares its parent's workspace or gets an isolated one. See [projects and workspaces](./projects-and-workspaces.md).
- An agent's child gets the permission mode its role or flags say, even a broader one.
- Stopping a parent stops every child below it.

## A task is optional

With a task, the Thread runs its first turn on it as a Request. Without one, it's idle until someone sends it a [Message](../reference/glossary.md#message).

A role with `attach = true` opens the new Thread in its native TUI, in Rex: it's [attached](../reference/glossary.md#attached). `--attach` and `--no-attach` override that.

## The Reply goes where you say

The Thread's final message is its [Reply](../reference/glossary.md#reply). Who receives it is set apart from the parent: any of `parent`, `creator`, and `human` (your [inbox](../reference/glossary.md#inbox)), or nobody. By default it goes to the parent, or to your inbox when there is none. A role can set its own default with `reply`, and a create's own choice beats it.

Only the Threads that receive the Reply are woken by it.

## A child can answer to another Thread

A create can name any live Thread, in any [project](../reference/glossary.md#project), as the parent, or none. The child is created in the parent's project, under its roles and limits. The parent gets a notice naming the child, its creator, and its task, with its next turn.

`regent set` moves a Thread later, with every Thread below it, to another parent in its project or to none. A Reply it owes still goes where it was promised.

## Several tasks make a batch

One create can hand out several tasks. Each gets its own Thread, and their Requests form a batch. Its wake policy decides how the Replies come back:

- `all`, the default, delivers them together once every Request has ended: replied, failed, or cancelled.
- `each` delivers each Reply as it comes.

A Thread that goes idle without replying raises an [attention item](../reference/glossary.md#attention-item).

## A child can ask a question

A child that needs information asks a question. Its parent or you can answer, and the first answer wins. A Thread with no parent asks you.

## What you can do

| To                                | Run                                          |
| --------------------------------- | -------------------------------------------- |
| Start an idle Thread              | `regent create`                              |
| Hand off a task                   | `regent create <task>`                       |
| Open it in its TUI                | `regent create --attach <task>`              |
| Give any Thread a child           | `regent create --parent <thread> <task>`     |
| Make a Thread with no parent      | `regent create --no-parent <task>`           |
| Move a Thread to another parent   | `regent set <thread> --parent <thread>`      |
| Send the Reply to you and me      | `regent create --reply human,creator <task>` |
| Hand off several tasks as a batch | `regent create <task> <task>…`               |
| See open Requests and batches     | `regent requests`                            |
| Block a script until they end     | `regent wait <request or batch>`             |
| Answer a question                 | `regent answer <question> <answer>`          |

For a walk-through, see [hand off and walk away](../guides/hand-off-and-walk-away.md).
