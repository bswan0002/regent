# Glossary

The words that Regent prints and that the other pages use. [commands.md](commands.md) describes the commands, and [design.md](design.md) explains why these things exist. The code, its tests and its output use the same words: a change that alters one updates its entry here. *Not* names a word that means something else, or that we do not use.

## Threads

### Thread

One agent: a name, a session, and an inbox. It continues when you close its window, when its process ends, and when the machine restarts.

*Not*: agent, which is what runs in it, or session.

### Child

A Thread that has a parent. It is usually the Thread that an agent created.

*Not*: subagent, which lives inside one harness.

### Parent

The Thread that supervises a child. It receives the child's Replies and questions by default. If you stop the parent, its children stop.

### Creator

Whoever created a Thread. The creator is usually also the parent, but an agent can create a Thread under another parent or under none.

### Fleet

All your Threads, and the view of them that `regent tui` opens.

### Archived

A Thread that is out of the Fleet. Its history stays and its name is free. `regent unarchive` brings it back.

### Role

A named starting point for Threads: a harness, its settings, and instructions. See [roles](configuration.md#roles).

### Project

A directory with one or more Git repositories, and the defaults for the Threads that work there. See [projects](configuration.md#projects).

## Sessions

### Harness

The program that runs the agent: Claude Code, pi, Codex, OpenCode, or a command of yours.

*Not*: provider, which is who serves the model.

### Session

The harness's own record of the conversation. A Thread keeps its session across turns, restarts, and changes between headless and attached. The user docs say *harness session*.

*Not*: a Rex session, which holds terminal tabs.

### Turn

One stretch of work: the harness receives messages, works, and ends with a text.

### Mode

Whether a Thread is headless or attached. It is always one of the two.

### Headless

A Thread that runs without a terminal. This is the normal state.

### Attached

A Thread whose session is open in its harness's own TUI.

### Layout

The program that decides where a TUI opens, such as a new tab. See [layouts](configuration.md#layouts).

### Origin

The terminal pane that an attach was asked from. A layout can open the TUI beside it.

### Chat

The view in the Fleet where you read one Thread and write to it. The Thread keeps its mode.

### Permission mode

What an agent may do without asking. See [permission modes](configuration.md#permission-modes).

### Host

The process that Regent runs beside each working harness. It ends when the harness has been idle for a while.

### Daemon

The one background process that keeps the state and decides what runs. A command starts it when needed.

## Messages

### Message

Anything that a Thread or a person sends to a Thread or a person. It is a note, a Request, or a Reply.

### Note

A Message that wakes the Thread and expects no answer.

### Request

A Message that expects an answer. It stays open until it is done, failed, or cancelled, and it ends once.

*Not*: task, which is only its text, or job.

### Reply

The answer to a Request. It is the final text of the turn that ends the Request.

### Waiting

The state of a Request whose agent has ended its turn while other Requests that it sent, or its background work, are still open. The agent answers after they end.

### Question

A Request for information that an agent sends to its parent or to you with `regent ask`. The first answer counts.

### Batch

The Requests that one `create` sends. Its Replies arrive together, or one at a time with `--wake each`.

### Delivery mode

How a Message reaches a Thread that is in a turn: `queue`, `steer`, or `interrupt`.

### Wake

What a Message does to an idle Thread: it starts a turn.

### Wake budget

How many Messages from other agents and from hooks a Thread accepts before it holds the rest. It stops agents that wake each other in a loop. A Message from you fills it again, and Replies are free.

### Held

A Message that waits in a Thread's inbox because its Wake budget is empty or the Thread was stopped.

## Your side

### Human

You. Agents write to `human`, and it is your name in JSON output.

### Inbox

Your Inbox holds the mail for you and everything that needs you. A Thread's inbox holds the Messages that it has not received yet.

### Overlay

What is open over the Fleet or Chat: the palette, Settings, help, a Thread's menu, a question, the reply line, or a move. One is open at a time, and it gets every key, click and paste.

### Attention item

Something that needs you, or that you should know, such as an approval, a question, or a failure. It resolves by itself when its cause ends.

### Seen

You have noticed an attention item. It no longer asks for you, but its cause is still there.

### Read

A person or an agent has received a Message.

### Approval

An agent's wish to make a tool call that its permission mode does not allow by itself. The agent waits until you allow or deny the call.

### Usage pause

The time that the Threads of one account wait because the account has reached its usage limit.

## Extensions

### Hook

A program of yours that Regent runs when something happens to a Thread. See [hooks](configuration.md#hooks).

### Workspace

The directory that a Thread works in. A shared workspace is the project's or the parent's directory. An isolated one belongs to the Thread and has its own branch.

### Workspace provider

What makes and removes isolated workspaces: Git worktrees, Worktrunk, or your own commands. See [workspaces](configuration.md#workspaces).

### Wait

A command that `regent run` runs in the background. Its end arrives as a Reply.

## Inside Regent

Regent prints few of these. The code and the design notes use them.

### Driver

The part of Regent that starts one kind of harness and talks to it.

### Adapter

What Regent loads into a harness to deliver messages and offer its tools there: an MCP server, a plugin or an extension.

*Not*: driver, which is on Regent's side.

### Launch token

What ties a process to the one start that the daemon committed for it. The daemon refuses an event with an old token.

### Job

Work that might block, such as a worktree, a hook, or a layout. The daemon commits it and a worker runs it.

### Worker

The process that runs one job.

*Not*: a Thread that does work for another, which is a child, or the role that many projects call `worker`.
