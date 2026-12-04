# Hooks

A hook is a command from your own config that Regent runs when something happens to a Thread. Rules such as "open the reviewer beside its implementor" or "archive the Advisor when I close it" aren't Regent features: they're hooks that run Regent's commands. [Compose workflows](../guides/compose-workflows.md) builds both.

## Events

Each hook names the event it runs on:

- **`post-create`** and **`post-archive`** run after a Thread is created or archived.
- **`post-attach`** and **`post-detach`** run after the Thread's TUI opens or closes.
- **`post-parent-attach`** and **`post-parent-detach`** run for each [child](../reference/glossary.md#child) when its [parent](../reference/glossary.md#parent)'s TUI opens or closes.
- **`post-request-end`** runs after a Request the Thread serves ends.
- **`post-attention`** runs after an [attention item](../reference/glossary.md#attention-item) opens.
- **`pre-start`** runs before a new Thread's first turn, and the turn waits for it. It can't stop the Thread. If it [attaches](../reference/glossary.md#attach) the Thread, the first turn runs in that TUI, where you can see it.

A hook reads JSON about the event on stdin: the Thread and its parent as `regent show --json` gives them, and the event's details. It runs in the Thread's workspace. [Config files](../reference/config.md#hooks) gives each event's JSON.

Hooks come from `config.toml` for every Thread, a [project](../reference/glossary.md#project) file for that project's Threads, and a [role](../reference/glossary.md#role) for the Threads started from it. All of them run. A repository's `.regent.toml` can't define a hook, so cloning a repository never makes Regent run its code.

## A hook acts as itself

A hook's `regent` commands act as `hook:<name>`, not as you or an agent. A hook can attach, [detach](../reference/glossary.md#detach), archive, send, [delegate](../reference/glossary.md#delegate), and stop. It can't answer an [approval](../reference/glossary.md#approval) or a [question](../reference/glossary.md#question), or reset a Wake budget: only you unblock agents. Its Messages use up the receiving Thread's Wake budget, as an agent's do.

A Thread a hook creates names `hook:<name>` as its creator. Its [permission mode](../reference/glossary.md#permission-mode) is no broader than that of the Thread whose event ran the hook, so an agent can't gain a mode through a hook. Your own events, such as your attach, leave it uncapped. A hook's delegate counts toward its parent's limits. Without a parent, its Reply skips your [inbox](../reference/glossary.md#inbox), but you still hear if it fails or is cancelled.

A hook never takes over your screen. Its `regent attach` doesn't take focus, and its `regent detach` leaves open a TUI you opened or typed in.

## Make every hook safe to run twice

A hook can run twice for one event if the [daemon](../reference/glossary.md#daemon) stops while it runs. Write it so a second run does no harm:

- Name the Thread by its id from the JSON, not by its name. A name stops working once its Thread is archived.
- Use the commands that are safe to repeat. `regent attach` leaves an [attached](../reference/glossary.md#attached) Thread as it is, `regent detach` leaves a [headless](../reference/glossary.md#headless) one, and `regent archive --if-idle` leaves a Thread that still has work.
- Accept exit code 2. `regent detach` exits with 2 when it leaves open a TUI you opened or typed in, and `regent archive --if-idle` when the Thread still has work.

```sh
regent archive --if-idle "$id" || [ $? -eq 2 ]
```

## Depth stops loops

The JSON's `depth` counts the hooks that led to an event. When hooks keep causing each other, Regent stops after a few levels and raises an attention item that names the chain.

## When a hook fails

A hook that fails, or runs longer than its time limit, raises one attention item for that hook and Thread. The item clears when the hook next succeeds there. `regent show` lists a Thread's recent hook runs and how each ended.

## What you can do

| To                                                | Run                                                 |
| ------------------------------------------------- | --------------------------------------------------- |
| See every hook and the file it comes from         | `regent hooks`                                      |
| See what an event would run, and its JSON, safely | `regent hooks test <event> <thread>`                |
| See what a Thread's hooks did                     | `regent show <thread>`                              |
| Write a hook                                      | Add it to [`[hooks]`](../reference/config.md#hooks) |
