# Threads and modes

A Thread is one agent that keeps working after you close its window. Regent's daemon, a background process, owns every Thread and drives it until you want to see it. Then it hands the Thread to its [harness](../reference/glossary.md#harness)'s own TUI, and takes it back when you leave.

## A Thread outlives any one process

Each Thread runs in one [harness](./harnesses.md) (Claude Code, pi, Codex, or OpenCode) and continues one harness session, which is the harness's own conversation. Its process can stop, crash, or restart, and the Thread stays. Only one process holds the session at a time, and `regent show` names it as the lease holder.

A Thread's name is unique within its [project](./projects-and-workspaces.md), or among [Threads outside any project](./projects-and-workspaces.md#threads-outside-any-project). It follows git's branch-name rules, so `feat/login` is a valid name, but `:` isn't. Address a Thread by that name, by `project:name`, by `:name` for one outside any project, or by its id. `regent rename` changes the name, and the old name stops working at once.

## A Thread is either headless or attached

A Thread is in one mode at a time:

- **Headless**. The daemon drives the harness with no TUI. This is where a Thread spends most of its life.
- **Attached**. The harness's native TUI runs in a Rex tab, and you work in it as you normally would. Regent still delivers Messages to the Thread while you're there.

Moving between them has three verbs:

- **Attach** opens the Thread's TUI in Rex, placed by its [layout](../reference/glossary.md#layout). A [role](../reference/glossary.md#role)'s layout wins over the [project](../reference/glossary.md#project)'s. `regent attach --here` opens it in your current terminal instead.
- **Detach** happens when you close that TUI. The Thread goes back to headless and keeps working.
- **Peek** is a read-only live view of a Thread's turns, Messages, and tool activity, usually a headless one's.

## When a turn is cut off

Attaching a Claude Code or pi Thread mid-turn cuts the turn off, and it resumes in the TUI. So does closing the TUI mid-turn, or a crash. Regent tells the Thread where it stopped. A Codex or OpenCode TUI joins the running turn instead, so nothing is cut off.

The attach's tab opens at once. Mid-turn, it shows the command the Thread is running, and the TUI starts when that command ends. Press Ctrl-C in the tab to stop the command now, or close the tab to call the attach off and leave the turn running headless.

If a Thread can't continue on its own, such as when its harness session is gone, Regent raises an [attention item](./attention-and-inbox.md) that says what happened and what to do.

## What you can do

| To                                               | Run                                        |
| ------------------------------------------------ | ------------------------------------------ |
| Create a Thread, optionally with a first Message | `regent new [message]`                     |
| Create one and open it straight in its TUI       | `regent new --attach`                      |
| See every Thread in play                         | `regent list`                              |
| Read one Thread's record                         | `regent show <thread>`                     |
| See what a Thread is doing                       | `regent peek <thread>`                     |
| Take over in the native TUI                      | `regent attach <thread>`                   |
| Hand it back                                     | Close the TUI, or `regent detach <thread>` |
| Stop it and every Thread below it                | `regent stop <thread>`                     |
| Set it aside until you need it again             | `regent settle <thread>`                   |
| Put it away                                      | `regent archive <thread>`                  |

To say something to a Thread you peek at, use `regent send`. See [Messages and Requests](./messages-and-requests.md).

A stopped Thread is idle, not gone. Its [inbox](../reference/glossary.md#inbox) waits until you next message it.

A [settled](../reference/glossary.md#settled) Thread is done for now. `regent list` leaves it out until you add `--settled`, but it keeps its name, workspace, and any open TUI. A Message that wakes it, your attach, or `regent unsettle` brings it back. Settle a Thread you may follow up with, such as a worker whose branch isn't merged yet.

An archived Thread is never deleted. `regent show` still reads it, and its name is free for a new Thread. Archive it when you're finished. If that was too soon, `regent unarchive <id>` brings it back in play.

To see every Thread at once, run `regent tui`. See [Watch the fleet](../guides/watch-the-fleet.md).
