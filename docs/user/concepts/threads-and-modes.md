# Threads and modes

A Thread is one agent that keeps working after you close its window. Regent's [daemon](../reference/glossary.md#daemon) owns every Thread and drives it until you want to see it. Then it hands the Thread to its [harness](../reference/glossary.md#harness)'s own TUI, and takes it back when you leave.

## A Thread outlives any one process

Each Thread runs in one harness and continues one [harness session](../reference/glossary.md#harness-session), the harness's own conversation. Its process can stop, crash, or restart, and the Thread stays. `regent show` names the process that holds the session as the [lease](../reference/glossary.md#lease) holder.

A Thread's name is unique within its [project](../reference/glossary.md#project) and follows git's branch-name rules, so `feat/login` is valid. Address a Thread by that name, by `project:name`, or by its id. `regent rename` changes the name.

## A Thread is either headless or attached

A Thread is in one mode at a time:

- **Headless**. The daemon drives the harness with no TUI. This is where a Thread spends most of its life.
- **Attached**. The harness's native TUI runs in a Rex tab, and you work in it as you normally would. Regent still delivers Messages to the Thread while you're there.

Moving between them has three verbs:

- **Attach** opens the Thread's TUI in Rex, placed by its [role](../reference/glossary.md#role)'s or project's [layout](../reference/glossary.md#layout). `regent attach --here` opens it in your current terminal instead.
- **Detach** happens when you close that TUI. The Thread goes back to headless and keeps working.
- **Peek** is a read-only live view of a Thread's turns, Messages, and tool activity, usually a headless one's.

## When a turn is cut off

Attaching a Claude Code or pi Thread mid-turn cuts the turn off, and it resumes in the TUI. So does closing the TUI mid-turn, or a crash. A Codex or OpenCode TUI joins the running turn instead.

Mid-turn, the attach's tab shows the command the Thread is running, and the TUI starts when it ends. Press Ctrl-C to stop the command now, or close the tab to call the attach off.

If a Thread can't continue on its own, Regent raises an [attention item](../reference/glossary.md#attention-item) that says what to do.

## What you can do

| To                                         | Run                                        |
| ------------------------------------------ | ------------------------------------------ |
| Create a Thread, optionally with a task    | `regent create [task]`                     |
| Create one and open it straight in its TUI | `regent create --attach`                   |
| See every Thread in play                   | `regent list`                              |
| Read one Thread's record                   | `regent show <thread>`                     |
| See what a Thread is doing                 | `regent peek <thread>`                     |
| Take over in the native TUI                | `regent attach <thread>`                   |
| Hand it back                               | Close the TUI, or `regent detach <thread>` |
| Stop it and every Thread below it          | `regent stop <thread>`                     |
| Set it aside until you need it again       | `regent settle <thread>`                   |
| Put it away                                | `regent archive <thread>`                  |

To say something to a Thread you peek at, use `regent send`. See [Messages and Requests](./messages-and-requests.md).

A stopped Thread is idle, not gone. Its [inbox](../reference/glossary.md#inbox) waits until you next message it.

A [settled](../reference/glossary.md#settled) Thread is done for now. `regent list` leaves it out until you add `--settled`, but it keeps its name, workspace, and any open TUI. A [Message](../reference/glossary.md#message), your attach, or `regent unsettle` brings it back.

An archived Thread is never deleted, and its name is free for a new Thread. `regent unarchive <id>` restores it, with `--no-parent` if its [parent](../reference/glossary.md#parent) stays archived.

To see every Thread, run `regent tui`. See [Watch the fleet](../guides/watch-the-fleet.md).
