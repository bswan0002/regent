# Hooks

A hook is a command from your own config that Regent runs when something happens to a Thread. Rules such as "open the reviewer beside its implementor" or "settle a worker when it replies" aren't Regent features: they're hooks that run Regent's commands. [Compose workflows](../guides/compose-workflows.md) builds them.

## Events

Each hook names the event it runs on:

- **`post-create`** and **`post-archive`** run after a Thread is created or archived.
- **`post-settle`** and **`post-unsettle`** run after a Thread is [settled](../reference/glossary.md#settled) or back in play.
- **`post-attach`** and **`post-detach`** run after the Thread's TUI opens or closes.
- **`post-parent-attach`** and **`post-parent-detach`** run for each [child](../reference/glossary.md#child) when its [parent](../reference/glossary.md#parent)'s TUI opens or closes.
- **`post-request-end`** runs after a [Request](../reference/glossary.md#request) the Thread serves ends.
- **`post-attention`** runs after an [attention item](../reference/glossary.md#attention-item) opens.
- **`pre-start`** runs before a new Thread's first turn, which waits for it. It can't stop the Thread. If it [attaches](../reference/glossary.md#attach) the Thread, the first turn runs in that TUI.

A hook reads JSON about the event on stdin, such as the Thread and the Request that ended. It runs in the Thread's [workspace](../reference/glossary.md#workspace). [Config files](../reference/config.md#hooks) gives each event's JSON.

Hooks come from `config.toml` for every Thread, a [project](../reference/glossary.md#project) file for that project's Threads, and a [role](../reference/glossary.md#role) for the Threads started from it. All of them run. A repository's `.regent.toml` can't define one, so cloning a repository never runs its code.

## A hook acts as itself

A hook's `regent` commands act as `hook:<name>`, not as you or an agent. A hook can attach, [detach](../reference/glossary.md#detach), archive, send, [delegate](../reference/glossary.md#delegate), and stop. It can't answer an [approval](../reference/glossary.md#approval) or a [question](../reference/glossary.md#question), or reset a Wake budget, though you and your agents can. Its Messages use up the receiving Thread's Wake budget, as an agent's do.

A Thread a hook creates gets a [permission mode](../reference/glossary.md#permission-mode) no broader than that of the Thread whose event ran the hook, so an agent can't gain a mode through a hook. Your own events, such as your attach, leave it uncapped. A hook's delegate counts toward its parent's limits. Without a parent, only its failure or cancel reaches your [inbox](../reference/glossary.md#inbox).

A hook never takes over your screen: its `regent attach` doesn't take focus.

## Make every hook safe to run twice

A hook can run twice for one event if the [daemon](../reference/glossary.md#daemon) stops while it runs. So:

- Name the Thread by its id from the JSON, not by its name. A name stops working once its Thread is archived.
- Use the commands that are safe to repeat. `regent attach` leaves an [attached](../reference/glossary.md#attached) Thread as it is, and `regent detach` a [headless](../reference/glossary.md#headless) one. `regent settle --if-idle` and `regent archive --if-idle` leave a Thread that still has work.
- Accept exit code 2. `regent detach` exits with 2 when it leaves open a TUI you opened or typed in, and `--if-idle` when the Thread still has work.

## Settle a worker when it replies

A `post-request-end` hook in a worker's role can run `regent settle --if-idle` once the worker replies, as [Compose workflows](../guides/compose-workflows.md#_6-work-in-another-project) shows. A follow-up Message brings it back.

## When hooks fail or loop

A hook that fails, or runs past its time limit, raises one attention item, which clears when the hook next succeeds on that Thread. When hooks keep causing each other, Regent stops after a few levels, which the JSON's `depth` counts, and raises an item that names the chain.

## What you can do

| To                                                | Run                                                 |
| ------------------------------------------------- | --------------------------------------------------- |
| See every hook and the file it comes from         | `regent hooks`                                      |
| See what an event would run, and its JSON, safely | `regent hooks test <event> <thread>`                |
| See what a Thread's hooks did                     | `regent show <thread>`                              |
| Write a hook                                      | Add it to [`[hooks]`](../reference/config.md#hooks) |
