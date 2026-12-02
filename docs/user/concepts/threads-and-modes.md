# Threads and Modes

A Thread is one agent that keeps working after you close its window. regent's Daemon, a background process, owns every Thread and drives it until you want to see it. Then it hands the Thread to its Harness's own TUI, and takes it back when you leave.

## A Thread outlives any one process

Each Thread runs in one [Harness](./harnesses.md) (Claude Code, pi, or Codex) and continues one Harness session, which is the Harness's own conversation. Its process can stop, crash, or restart, and the Thread stays. Only one process holds the session at a time, and `regent show` names it as the Lease holder.

A Thread's name is unique within its [Project](./projects-and-workspaces.md), or among [Threads outside any Project](./projects-and-workspaces.md#threads-outside-any-project). Address it by that name, by `project/name` or `~/name`, or by its id. `regent rename` changes the name, and the old name stops working at once.

## A Thread is either Headless or Attached

A Thread is in one Mode at a time:

- **Headless**. The Daemon drives the Harness with no TUI. This is where a Thread spends most of its life.
- **Attached**. The Harness's native TUI runs in a Rex tab, and you work in it as you normally would. regent still delivers Messages to the Thread while you're there.

Moving between them has three verbs:

- **Attach** opens the Thread's TUI in Rex, placed by its Layout. A Role's Layout wins over the Project's. `regent attach --here` opens it in your current terminal instead.
- **Detach** happens when you close that TUI. The Thread goes back to Headless and keeps working.
- **Peek** is a read-only live view of a Thread's turns, Messages, and tool activity, usually a Headless one's.

## What you'll see

`regent list` shows each Thread's Project, Harness, Mode, turn state, Inbox count, and Wake budget left. `regent show` adds its Harness session, recent turns, and recent Messages.

Attaching a Claude Code or pi Thread mid-turn cuts the turn off, and it resumes in the TUI. So does closing the TUI mid-turn, or a crash. regent tells the Thread where it stopped. A Codex TUI joins the running turn instead, so nothing is cut off.

Sometimes a Thread can't continue on its own. If its Harness session is gone, or something outside regent wrote to a Claude Code or pi session, regent raises an [Attention item](./attention-and-inbox.md) that says what happened and what to do.

## What you can do

| To                                               | Run                                        |
| ------------------------------------------------ | ------------------------------------------ |
| Create a Thread, optionally with a first Message | `regent new [message]`                     |
| Create one and open it straight in its TUI       | `regent new --attach`                      |
| See every Thread                                 | `regent list`                              |
| Read one Thread's record                         | `regent show <thread>`                     |
| See what a Thread is doing                       | `regent peek <thread>`                     |
| Take over in the native TUI                      | `regent attach <thread>`                   |
| Hand it back                                     | Close the TUI, or `regent detach <thread>` |
| Stop it and every Thread below it                | `regent stop <thread>`                     |
| Put it away for good                             | `regent archive <thread>`                  |

To say something to a Thread you Peek at, use `regent send`. See [Messages, Requests, and delegation](./messages-and-delegation.md).

A stopped Thread is idle, not gone. Its Inbox waits until you next message it. An archived Thread is never deleted. `regent show` still reads it, and its name is free for a new Thread.

To see every Thread at once, run `regent tui`. See [Watch the fleet](../guides/watch-the-fleet.md).
