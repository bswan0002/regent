# Hooks

A Hook is a command from your own config that Regent runs when something happens to a Thread. Rules such as "open the reviewer beside its implementor" or "archive the Advisor when I close it" aren't Regent features: they're Hooks that run Regent's commands. [Compose workflows](../guides/compose-workflows.md) builds both.

## Events

Each Hook names the event it runs on:

- **`post-create`** and **`post-archive`** run after a Thread is created or archived.
- **`post-attach`** and **`post-detach`** run after the Thread's TUI opens or closes.
- **`post-parent-attach`** and **`post-parent-detach`** run for each Child when its Parent's TUI opens or closes.
- **`post-request-end`** runs after a Request the Thread serves ends.
- **`post-attention`** runs after an Attention item opens.
- **`pre-start`** runs before a new Thread's first turn, and the turn waits for it. It can't stop the Thread. If it Attaches the Thread, the first turn runs in that TUI, where you can see it.

A Hook reads JSON about the event on stdin: the Thread and its Parent as `regent show --json` gives them, and the event's details. It runs in the Thread's Workspace. [Config files](../reference/config.md#hooks) gives each event's JSON.

Hooks come from `config.toml` for every Thread, a Project file for that Project's Threads, and a Role for the Threads started from it. All of them run. A repository's `.regent.toml` can't define a Hook, so cloning a repository never makes Regent run its code.

## A Hook acts as itself

A Hook's `regent` commands act as `hook:<name>`, not as you or an agent. A Hook can Attach, Detach, archive, send, Delegate, and stop. It can't answer an Approval or a Question, or reset a Wake budget: only you unblock agents. Its Messages use up the receiving Thread's Wake budget, as an agent's do.

A Thread a Hook creates names `hook:<name>` as its creator. Its Permission mode is no broader than that of the Thread whose event ran the Hook, so an agent can't gain a mode through a Hook. Your own events, such as your Attach, leave it uncapped. A Hook's Delegate counts toward its Parent's limits. Without a Parent, its Reply skips your Inbox, but you still hear if it fails or is cancelled.

A Hook never takes over your screen. Its `regent attach` doesn't take focus, and its `regent detach` leaves open a TUI you opened or typed in.

## Make every Hook safe to run twice

A Hook can run twice for one event if the Daemon stops while it runs. Write it so a second run does no harm:

- Name the Thread by its id from the JSON, not by its name. A name stops working once its Thread is archived.
- Use the commands that are safe to repeat. `regent attach` leaves an Attached Thread as it is, `regent detach` leaves a Headless one, and `regent archive --if-idle` leaves a Thread that still has work.
- Accept exit code 2. `regent detach` exits with 2 when it leaves open a TUI you opened or typed in, and `regent archive --if-idle` when the Thread still has work.

```sh
regent archive --if-idle "$id" || [ $? -eq 2 ]
```

## Depth stops loops

The JSON's `depth` counts the Hooks that led to an event. When Hooks keep causing each other, Regent stops after a few levels and raises an Attention item that names the chain.

## When a Hook fails

A Hook that fails, or runs longer than its time limit, raises one Attention item for that Hook and Thread. The item clears when the Hook next succeeds there. `regent show` lists a Thread's recent Hook runs and how each ended.

## What you can do

| To                                                | Run                                                 |
| ------------------------------------------------- | --------------------------------------------------- |
| See every Hook and the file it comes from         | `regent hooks`                                      |
| See what an event would run, and its JSON, safely | `regent hooks test <event> <thread>`                |
| See what a Thread's Hooks did                     | `regent show <thread>`                              |
| Write a Hook                                      | Add it to [`[hooks]`](../reference/config.md#hooks) |
