# Glossary

The terms regent prints, one line each. Each links to the page that explains it.

| Term                                                                                              | Meaning                                                                                   |
| ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| [Approval](../concepts/attention-and-inbox.md#approvals-stop-a-headless-thread)                   | A Headless Thread's request to act outside its Permission mode. Only you answer it.       |
| [Attach](../concepts/threads-and-modes.md#a-thread-is-either-headless-or-attached)                | Open a Thread in its Harness's native TUI.                                                |
| [Attached](../concepts/threads-and-modes.md#a-thread-is-either-headless-or-attached)              | The Mode in which a Thread runs in its native TUI in a Rex tab.                           |
| [Attention item](../concepts/attention-and-inbox.md#attention-items-are-what-needs-you)           | Something only you can unblock, or should know. It resolves itself when its cause clears. |
| [ben](../concepts/attention-and-inbox.md#your-inbox-holds-messages-sent-to-you)                   | You, as the sender and recipient of Messages.                                             |
| [Born](../concepts/harnesses.md#claude-code-is-born-in-a-hidden-tui)                              | How a Thread's Harness session starts: in a hidden TUI or Headless.                       |
| [Child](../concepts/messages-and-delegation.md#delegate-creates-a-child-thread)                   | A Thread with a Parent, usually created by Delegate.                                      |
| [Daemon](../concepts/threads-and-modes.md)                                                        | The background regent process that owns every Thread.                                     |
| [Delegate](../concepts/messages-and-delegation.md#delegate-creates-a-child-thread)                | Create a Child with only its task, and send it that task as a Request.                    |
| [Delivery mode](../concepts/messages-and-delegation.md#a-message-wakes-an-idle-thread)            | How a Message reaches a busy Thread: `queue`, `steer`, or `interrupt`.                    |
| [Detach](../concepts/threads-and-modes.md#a-thread-is-either-headless-or-attached)                | Close the TUI. The Thread goes back to Headless.                                          |
| [Harness](../concepts/harnesses.md)                                                               | The agent program a Thread runs in: Claude Code, pi, or Codex.                            |
| [Harness session](../concepts/threads-and-modes.md#a-thread-outlives-any-one-process)             | The Harness's own conversation, which a Thread continues across Modes.                    |
| [Headless](../concepts/threads-and-modes.md#a-thread-is-either-headless-or-attached)              | The Mode in which the Daemon drives a Thread with no TUI.                                 |
| [Inbox](../concepts/attention-and-inbox.md#your-inbox-holds-messages-sent-to-you)                 | The Messages sent to a Thread, or to you, that haven't been received yet.                 |
| [Layout](../concepts/roles.md#what-a-role-sets)                                                   | How Rex arranges an Attached Thread's TUI.                                                |
| [Message](../concepts/messages-and-delegation.md#a-message-wakes-an-idle-thread)                  | Anything one Thread sends another, or that you send a Thread.                             |
| [Mode](../concepts/threads-and-modes.md#a-thread-is-either-headless-or-attached)                  | Whether a Thread is Headless or Attached.                                                 |
| [Parent](../concepts/messages-and-delegation.md#delegate-creates-a-child-thread)                  | The Thread that supervises a Child. Stopping it stops its Children.                       |
| [Peek](../concepts/threads-and-modes.md#a-thread-is-either-headless-or-attached)                  | A read-only live view of a Headless Thread.                                               |
| [Permission mode](../concepts/roles.md#what-a-role-sets)                                          | What a Thread may do without asking.                                                      |
| [Project](../concepts/projects-and-workspaces.md)                                                 | The repositories a group of Threads works on, with shared defaults.                       |
| [Question](../concepts/messages-and-delegation.md#a-child-can-ask-a-question)                     | A Thread's request for information. Its Parent or you answer it.                          |
| [Reply](../concepts/messages-and-delegation.md#a-request-expects-a-reply)                         | The answer to a Request.                                                                  |
| [Repo](../concepts/projects-and-workspaces.md#a-project-is-a-file-you-write)                      | One git repository in a Project.                                                          |
| [Request](../concepts/messages-and-delegation.md#a-request-expects-a-reply)                       | A Message that expects a Reply.                                                           |
| [Role](../concepts/roles.md)                                                                      | A named preset a Thread starts from.                                                      |
| [Thread](../concepts/threads-and-modes.md)                                                        | One agent that keeps working after you close its window.                                  |
| [Thread name](../concepts/threads-and-modes.md#a-thread-outlives-any-one-process)                 | A Thread's name, unique within its Project.                                               |
| [Wake](../concepts/messages-and-delegation.md#a-message-wakes-an-idle-thread)                     | Start a turn in an idle Thread because a Message arrived.                                 |
| [Wake budget](../concepts/messages-and-delegation.md#the-wake-budget-stops-runaway-loops)         | How many times other Threads' Messages can Wake a Thread before you next speak to it.     |
| [Workspace](../concepts/projects-and-workspaces.md#when-a-thread-gets-its-own-workspace)          | The directory a Thread runs in: shared or isolated.                                       |
| [Workspace provider](../concepts/projects-and-workspaces.md#when-a-thread-gets-its-own-workspace) | How a Project makes isolated Workspaces.                                                  |
