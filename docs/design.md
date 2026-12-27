# Design

What the code cannot say by itself: why it is shaped like this. Nothing here is binding, and a change need not update it.

[configuration.md](configuration.md) lists the settings. [parity.md](parity.md) records what has been verified and what has not. A description here is not evidence that a harness behaves this way.

## Processes

    regent commands, Fleet, agent tools, hooks
                      │  private Unix socket
                      ▼
                   daemon ─────────── regent.db
                    │    │
                    │    └─ worker     one job: a worktree, hook, layout, or command wait
                    ▼
                   host                one for each working Thread
                    ▼
                 harness               Claude Code, pi, Codex, OpenCode, or a command

**The daemon decides, and only it writes.** It has every current record in memory and one SQLite database behind it. There is no lock to take, and two commands cannot interleave.

**A host owns one harness process and no state.** It forwards the daemon's commands and reports events. It repeats an event until the daemon says that the event is committed, and the daemon ignores a repeat. So a daemon can die or restart in the middle of a turn. The host waits for the next one, and the harness notices nothing.

**A worker does what might block.** Git, a hook, a layout, and a waiting command can each take minutes. The daemon commits the job, a worker runs it, and the result comes back as one more command. Jobs in the same lane run in order. Worktree changes in one project share a lane.

The first version of the rewrite had no daemon. The kernel's file locks did the work, and each turn started the harness again. That was smaller. It could not steer a running turn, answer an approval, keep a harness warm, or show a live Fleet, and nothing noticed a crash until the next command. [evaluation.md](evaluation.md) is the record of that version.

### The daemon's life

The first command that needs a daemon starts one. The daemon holds `daemon.lock` while it lives, and the kernel releases the lock however the daemon dies. After ten minutes with no open work, no host, no TUI, and no unread mail, it exits.

`regent daemon restart` leaves the hosts running. `regent daemon stop` closes them first and leaves their Requests open. A client never signals a daemon by a pid from a file, because the pid may belong to another process by then. When the socket does not answer, the client leaves a stop file that names that daemon's generation, and the daemon exits by itself.

A client and a daemon from different builds can meet after an upgrade. Each frame carries a protocol number. A newer client restarts an idle daemon by itself, and tells you when the daemon is busy. The database carries a storage number, and an older build refuses a newer database unless you pass `--downgrade`.

### The environment of a Thread

A Thread runs with the daemon's environment, not with that of the shell that sent the message. The daemon puts your login shell's `PATH` first and drops the variables that mark a nested harness or a terminal pane. Otherwise a Thread that an agent created would inherit that agent's session and sandbox.

## Storage

State is three tables: the current value of each record, the history of each Thread, and the receipt of each command. A command's changes, history events, outgoing jobs, and receipt commit in one transaction. Only after the commit does the daemon answer the client or start a process.

- **A failed commit ends the daemon.** Memory may then hold what the disk does not. The next daemon reads what was really committed.
- **A client can retry any command.** The receipt ties the request's id to a hash of the sender and the payload. The same request returns the first response, and a changed one is refused.
- **Nothing is deleted.** Archived Threads, ended messages, and logs stay. Every current record is loaded at start, so growth costs memory and start time. History stays on disk until something reads it. Pruning can come when a real store needs it.

## The life of a message

`src/inbox.blood` is the whole of it, and it knows nothing of processes.

    Queued → Running → Done | Failed | Cancelled
                  ↘ Waiting ↗      while Requests sent for it are open

- A Request always ends. Its end and its Replies commit together. A Reply's id follows from its Request's: `m12` is answered by `m12.r`.
- A message sent during a turn gets that turn's Request as its parent. A Reply inherits it, so an agent's later turns still know whose work they do.
- A turn that ends while its Request has open children, or background work in the harness, answers nothing. The Request waits, and the final text of a later turn becomes the Reply.
- A Request also waits when its turn ends with no text, or when a pi extension handles its prompt. The final text of a later turn then becomes the Reply, also when the harness started that turn itself. Regent cannot tell whether that text is about the Request. In pi, text from before pi took the prompt never counts.
- A turn that the human typed is never a Reply.
- A batch can hold its Replies until all have ended. The parent then wakes once and not once for each.
- Messages from agents and hooks spend the recipient's wake budget. Replies, command results, and human messages are free, because a loop needs agents that wake each other with new work.

A Thread has an id that never changes and a name that can. Parents, recipients, and history use the id, so you can rename a Thread or reuse an archived name.

`src/inbox_tests.blood` runs random workflows and stops them at random writes. It covers this file, and not processes: `tests/e2e.sh` has those. Run it with more seeds after a change there: `SEEDS=3000 scripts/check.sh`.

## Delivery and crashes

The daemon commits a launch token before it starts a host. The child records its pid under that token and only then becomes the harness with `exec`. After a crash, the daemon knows which process to stop, and it does not start a second harness in a session that the first may still hold. An event with an old token is refused. Each harness's process group also holds a guard. When the host dies, the guard ends its own group, and the daemon starts the harness again only after that. So a command that ignores the signal cannot run on beside its own retry, and nobody signals a group from a stored pid.

After a crash the hard question is whether the harness read the message. The answer decides between losing work and doing it twice. Regent looks for the message in the harness's own session record:

| Evidence | What Regent does |
| --- | --- |
| read | continues the session without the message |
| not read | sends the message again |
| unknown | sends it again and tells the agent that it may be a repeat |

A turn that loses its host three times fails its Request. A command wait never runs twice, because Regent cannot know what the command did.

"Not read" needs a complete record without the message in it. Where the record leaves doubt, the answer is "unknown", because a warning costs less than work that is lost or done twice without one:

- Claude's session file was replaced, and the message's id is not in the new one.
- The last line of the file was cut off, and could have been the message.
- Several identical prompts to pi match the file's rows equally well.
- The harness said that it read the message, but died before it saved it.
- Claude changed the text of a message that a hook delivered. Such a message has no id to look for.

Before it opens a session again, Regent checks whether another program added a prompt to it, because two writers can corrupt a session. If the file changed in the last five minutes, Regent holds the Thread until you send it a message. If the file has been quiet for longer, Regent continues the session and leaves a notice. If the file is gone or is no longer the same session, the Thread gets a new session with a short account of its last turns.

Chat and `history --native` read the harness's own files and databases, a page at a time. Two limits apply to Codex threads that it has not moved to its item database:

- A compressed rollout (`.jsonl.zst`) shows as unavailable.
- If Codex rolls a thread back while you page through it, an older page says that the history changed only if the rollback is within 1 MB after that page. The latest page always leaves out what was rolled back.

## Who is calling

Agents use the same API as the human, through the CLI or eleven tools, so there is one set of rules. Regent identifies the caller by its launch token and checks that the native session matches. A caller that carries an agent's marks but cannot prove them is an "unidentified agent". It does not become the human.

This keeps the record honest when a shell outlives its turn or a harness starts another one. It is not a security boundary. Every process runs as the same user and can read the database.

An agent or a hook can do what the human can. An agent's harness already decides what it may run, and a hook is a program that the user configured, which could drop its credential and call Regent as the human. A second gate in Regent would only stop work that the human allowed. Who should do what in a workflow is for a role's instructions to say.

The few differences each protect something other than authority:

- **Identity.** A launch token that has ended is refused, and each action keeps the name of its caller. An unidentified agent cannot change the installed builds or cancel a Request, as nothing tells it from another one.
- **Ownership.** A Request is cancelled by its sender, a recipient, the creator of its Thread, or the human. Hooks can share a name, so a hook cancels only what the same definition sent. A command from `run` answers to nobody's plan, and anyone can cancel it.
- **Loops.** Agents have limits on children and depth. A hook cannot lift a Wake budget: the depth of a hook chain starts again at each turn, so nothing else ends a hook that wakes its own Thread.
- **Deadlock.** The daemon waits for running hooks before it stops, so a hook that asked it to stop would wait for itself.
- **The person at the screen.** An agent needs `--force` to close a TUI that the human uses, and what an agent sees in the Fleet is not marked as read by the human.
- **The harness's own rules.** A skill picked in Chat starts as if the human typed it. Some skills allow only that, so an agent's Message cannot carry one. It can carry files and directories.

Regent starts a workspace command from the daemon, as it does a command Thread or `run`. None of them is inside the sandbox of the agent that asked. So the choice is whether that sandbox lets the agent reach Regent at all.

## Harnesses

Each driver uses the interface that its harness offers to programs that keep a session open.

| Harness | Driver | How Regent's tools reach the agent |
| --- | --- | --- |
| Claude Code | the Agent SDK, in `adapters/claude.mjs` | MCP |
| pi | `pi --mode rpc` | the extension `adapters/pi.ts` |
| Codex | `codex app-server` on a private socket | MCP |
| OpenCode | `opencode serve` on a local port with a random password | MCP |
| a command | one process for each turn | the CLI |

The harness stays warm between turns, because its start costs more than a short turn. It closes after two idle minutes, so a Thread that waits for days costs no process. Background work in the harness keeps it open for up to four hours.

The harness keeps its own login, settings, and tools. Regent adds instructions, tools, and the settings of the Thread. `src/prompt.blood` holds every word that agents read.

Permission modes have Claude Code's names, and each driver maps them to the nearest thing its harness has. pi has nothing to map to, so the mode is only advice there. A Thread that a hook creates gets no wider mode than the Thread that caused the hook, unless the hook names one.

## Attach

A session must not have two writers. The harnesses solve that differently, so there are two ways to attach.

- **Claude Code and pi keep the session in one process.** The host stops at a tool boundary, and `regent attach` starts the native TUI on the same session. Messages reach the TUI through the plugin's hooks or channel in Claude Code, and through the extension in pi. When the TUI closes, open work goes back to a host.
- **Codex and OpenCode have a server.** The TUI is one more client of the server that the host already runs. The host stays.

Claude Code allows a channel only from a plugin on an approved list, and it asks about any other channel at each start. So Regent uses the channel only where managed settings already allow it. Otherwise a hook wakes the TUI, and the hook is loaded for that session alone.

A layout decides where a TUI opens. It is a program that receives JSON and runs a command in a pane, so Regent needs no knowledge of a terminal. The tab and float layouts for Rex are built in, because they also refocus an open pane and notice when it closes.

## Fleet, Inbox, and Chat

`regent tui` is a client like any other. It asks the daemon for a snapshot and draws it. It holds only what belongs to one person at one screen, such as folds, drafts, and the cursor. Chat reads the harness's session record beside Regent's own history, so it also shows what you typed in the native TUI.

An attention item is a thing that waits for somebody, most often the human: a question, an approval, a failure, or a silence that lasts too long. It resolves by itself when its cause ends. "Seen" stops the item from asking for attention. "Read" belongs to mail. The Fleet sets it only when the human is the one looking.

## Outside Blood

- `adapters/claude.mjs`: the Agent SDK is a JavaScript library. It is the reason that Regent needs Node.
- `adapters/pi.ts`: pi loads extensions into its own process.
- `plugins/regent`: Claude Code's hooks, and the band that shows a Thread's children in its TUI. It does nothing in a session that Regent did not start.

Each is a thin translator. A decision about a message belongs in `src/inbox.blood`.

Anything else can be an agent that you run yourself: `regent new NAME -H none`, then `regent next NAME` and `regent settle NAME`.

## Installed builds

A release is one npm tarball with a program for each platform, so that one address works everywhere and nothing compiles or runs at install. npm links a small shell script, which becomes the program for the machine. One Linux job builds them all: Blood compiles for any target, and Zig links, because it carries the system libraries of each.

A build that `regent upgrade` or `scripts/install.sh` makes from source has its own directory, named by commit, and a link says which is current. A running host keeps the build that it started with, so an upgrade does not change code under a turn. Regent keeps the newest builds and every build that a process still uses. Going back is a change of the link, and needs no network.

The CLI on `PATH`, the daemon and Claude Code's plugin must be one build, and no checkout may be part of it. Claude Code reads the plugin of a marketplace that is a directory in place, so a marketplace at that link follows each upgrade without a Claude command. The copy that Claude Code also records is never refreshed, and doctor looks at the directory instead.

## Tests

- `blood test` covers the decisions, with no processes.
- `tests/e2e.sh` runs the real binary with stand-ins for the harnesses, and kills processes at bad moments.
- `tests/live.py` runs the real harnesses against a local server that returns scripted answers. It checks protocols, sessions, and TUIs. It does not check how a model behaves. `REGENT_TEST_BINARY` runs it on an installed program.
- Nothing here calls an actual model. That costs tokens and needs a sign-in, so it is a separate step for an upgrade or for a change to what agents read. Say which of these three you ran.
