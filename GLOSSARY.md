# Regent

Regent orchestrates coding agents across harnesses as durable **Threads** that keep working while the user is away and hand off to the native TUI when they return.

## Threads

**Thread**:
One agent's durable record, owned by the **Daemon** and independent of any running process. It belongs to one **Harness**, one **Harness session**, and at most one **Project**: one created outside every Project's directories belongs to none.
_Avoid_: Agent (for the record), session, conversation

**Thread name**:
The human-facing handle of a **Thread**, unique within its **Project** (or among Threads outside any Project) and renameable. Agents and the user address Threads by name.
_Avoid_: Alias, handle, title

**Role**:
A named preset that a **Thread** starts from: its **Harness** and launch settings, **Permission mode**, **Layout**, default **Workspace** isolation, and standing instructions.
_Avoid_: Profile, agent type, persona

**Harness**:
The agent program a **Thread** runs in, such as Claude Code, pi, or Codex.
_Avoid_: Provider, backend, runtime

**Harness session**:
The harness's own conversation, identified by a Claude session id, a pi session file, or a Codex thread id, that a **Thread** continues across **Modes**.
_Avoid_: Transcript (that is its stored form)

**Lost session**:
A **Harness session** with turns that the **Harness** can no longer resume: its transcript or session file is gone or holds no conversation. The **Thread** gets a new session seeded with its own record (its **Messages** and turn finals) and the user gets an **Attention item**. If the old session might still be live, the Thread is **on hold** instead.

**On hold** (a Thread):
A **Thread** waiting for the user because its session is **lost** but might still be live, so a new session could fork it. Its **Messages** wait in the **Inbox** with outcome held. The user's next Message to it tells Regent to replace the session.

**Daemon**:
The long-running Regent process that owns every **Thread** and drives **Headless** ones.

## Modes

**Mode**:
Whether a **Thread** is currently **Headless** or **Attached**. A Thread is in exactly one Mode at a time.
_Avoid_: State, status

**Headless**:
The **Mode** in which the **Daemon** drives the **Harness** with no TUI.
_Avoid_: Background, detached

**Attached**:
The **Mode** in which the harness's native TUI runs in a Rex tab with an **Adapter** loaded.
_Avoid_: Interactive, foreground

**Attach**:
Moving a **Thread** from **Headless** to **Attached**, at the request of the user, an agent Attaching its own descendant, or a **Hook**. Who asked is recorded: only the user's Attach makes the TUI theirs.
_Avoid_: Open, take over

**Peek**:
A read-only live view of a **Thread**, usually a **Headless** one. It sends no **Messages**, takes no **Lease**, and does not change the **Mode**.
_Avoid_: Watch, preview

**Detach**:
Moving a **Thread** from **Attached** back to **Headless**, triggered by the TUI exiting, whether the user closed it or `regent detach` told it to close.
_Avoid_: Close, release

**Continuation**:
The **Message** the **Daemon** sends a **Thread** whose turn was cut off (by **Attach**, **Detach**, or a crash) so it picks the turn back up, saying where it stopped and which **Request** it was serving. **Detach** also sends one to an idle Thread that still serves a **Request** after the user's own turn, so it finishes the Request.
_Avoid_: Proceed, resume message, nudge

**Automatic Continuation**:
A **Continuation** Regent sends on its own after a crash, a lost **Headless** process, a planned restart, a **Detach** that left a **Request** unfinished, or a **paused account**'s resume. Those after a lost process or such a Detach count against the **crash-loop cap**; those after `regent daemon stop` or `regent daemon restart`, or a paused account's resume, are free. The Detach one never spends the **Wake budget**.

**Context reminder**:
What Regent puts back into a **Thread**'s context after its **Harness** compacts or clears it, or when a lost session is re-seeded: the **Role**'s instructions, the Delegate guidance, the **Request** it serves, and its open outgoing Requests. Each Harness's registry entry says how it gets in.
_Avoid_: Re-injection block, context dump

**Account**:
The credentials a **Harness** bills a **Thread**'s turns to. Regent tells accounts apart by Harness and the Harness's config directory, and for pi also the model provider. Threads of different **Roles** can share one.
_Avoid_: Subscription, provider, profile

**Paused account**:
An **Account** that hit its usage limit, until the limit resets. The **Inboxes** of its Threads wait. When it resumes, Regent sends an **Automatic Continuation** to each **Headless** Thread the limit cut off. The user's own Message still goes through, and a turn that completes on the account resumes it early. A Thread whose turn hits the limit again right after each of 3 known resets in a row, with no completed turn between, stops as the **crash-loop cap** stops one.
_Avoid_: Held account, on hold (a Thread on hold has a lost session), rate-limited

**Crash-loop cap**:
The limit of 3 **automatic Continuations** after lost processes or unfinished-**Request** **Detaches** within 5 minutes per **Thread**. Past it, the Thread stops, its Inbox waits until the user next speaks to it, and an **Attention item** says why. Separate from the **Wake budget**.
_Avoid_: Retry limit

**Transcript tip**:
When a **Harness session**'s transcript last had a prompt. Before every resume, Regent compares it with when it last knew the session; a newer tip means something Regent did not run wrote to the session, and raises an **Attention item**.

**Turn ledger**:
The **Daemon**'s record of which turns each **Thread** has started and finished. A turn still open when the next one starts or the session ends was interrupted. A source of turns, such as a **Driver**'s events or an **Adapter**'s reports, translates what its **Harness** reports into the ledger's small vocabulary, and the ledger decides what follows. What one Harness does differently enters as a named fact about its source.

**Turn origin**:
Who started a turn: the user (typed in an **Attached** TUI), Regent (a delivered **Message**), a **Continuation**, a subagent's hand-back, or the **Harness** by itself (a background task's notice, a scheduled wakeup, a Monitor event). Only the user's turns and Messages from `human` count as the user speaking.

**Born**:
How a **Thread**'s **Harness session** is created. A Thread with no session yet is unborn. Its first **Message** births it **Headless**, unless the Thread is **Attached** first (`regent new --attach`, or a `pre-start` **Hook** that Attaches), which births it in that TUI. A Harness whose TUI cannot make a session is always born Headless: an Attach asked meanwhile waits for that birth.

**Lease**:
The exclusive claim one process holds on a **Harness session**, so that no two processes ever write to it at once.
_Avoid_: Lock

**Adapter**:
The Regent component loaded inside an **Attached** harness that delivers messages and exposes Regent's tools: a channel in Claude Code, an extension in pi, an MCP server in Codex.
_Avoid_: Plugin, bridge, relay

**Driver**:
The per-**Harness** part of Regent that starts a **Headless** process of that harness and talks to it. What Regent knows about a harness without running it, such as how it is launched **Attached**, is on its registry entry, not its Driver.
_Avoid_: Adapter (the Adapter lives inside the harness; the Driver lives in the Daemon), provider

## Orchestration

**Delegate**:
To create a **Child** thread with only its task and send it a **Request** from its **Parent**. The Parent is the delegating Thread unless the Delegate names another, in any **Project**. Then the delegating Thread is only the **Creator** and gets no **Reply**. Also the name of the agent tool that does so.
_Avoid_: Spawn, fork, subagent

**Parent**:
The one **Thread** that supervises another: stopping it stops its Children, and its Children appear under it. A **Delegate**'s Child has its Parent as its requester, so the Parent gets the **Reply**. Parents form a tree, though **Requests** may run between any Threads.
_Avoid_: Owner, supervisor

**Child**:
A **Thread** with a **Parent**. Usually created by its Parent through **Delegate**. A Delegate that names another Thread as the Parent creates the Child in the Parent's **Project**, which may differ from the delegating Thread's.
_Avoid_: Subagent, worker

**Creator**:
Who created a **Thread**: the user, another Thread, or a **Hook** (`hook:<name>`). A Thread caps the new Thread's **Permission mode**, at the narrower of its own and the **Role**'s default when it creates the Thread under another **Parent** or in another **Project**. A Hook passes on the cap of the event that ran it. Otherwise the Creator is only a record.

**Message**:
Anything one **Thread** sends another. A plain Message expects nothing back. Agents send the user Messages at the address `human` (`ben`, the earlier address, still works); agent-facing text calls the user "the human", and stored ids and `--json` output say `human`.

**Request**:
A **Message** that expects a **Reply**. It is open until it ends as replied, failed (by Regent, or by its responder when it can't do the task), or cancelled; it never stays open because its responder died. The responder serves it from the turn that receives it until it ends, however many turns that takes.
_Avoid_: Task, job, ask

**Reply**:
The answer to one **Request**, delivered to the **Thread** that sent it.
_Avoid_: Result, response

**Batch**:
The **Requests** one sender sends in one call, sharing one **Wake policy**. A Batch is fixed when it is sent: no Request joins it later.
_Avoid_: Cohort, group, fan-out

**Wake policy**:
How the endings of a **Batch** **Wake** its sender: on each, or once when all have ended.
_Avoid_: Join, barrier

**Question**:
A **Thread**'s request for information, sent with `regent_ask`: usually a **Child**'s while serving a **Request**. Its **Parent** or the user may answer it, whichever comes first; a Thread with no Parent asks the user. Unlike an **Approval**, an agent can answer it.

**Wake**:
To start a turn in an idle **Thread** because a **Message** arrived.
_Avoid_: Ping, poll, notify

**Wake budget**:
How many times unsolicited **Messages** (anything but **Replies**) may **Wake** a **Thread** before the user next speaks to it or to a Thread above it in its **Parent** chain. Each **Wake** counts once, however many Messages it delivers. Once it is spent, they wait in the **Inbox** and the user gets an **Attention item**.
_Avoid_: Hop limit, rate limit

**Inbox**:
The **Messages** addressed to a **Thread** that it has not yet received.
_Avoid_: Queue, mailbox

**Delivery**:
One attempt to give a **Thread** **Messages** from its **Inbox**, as a prompt or a steer. It is _sent_ from the moment Regent starts writing it to the **Harness**. Past that point Regent treats it as possibly read, and puts its Messages back in the Inbox only with evidence that the Harness never read them. Once the process it was sent to is gone, Regent _settles_ it on the Harness's own record: read, unread, or unknown. An unknown one's Messages go again, marked as a _possible repeat_.
_Avoid_: Hand-off, handing over (an **Attach**'s handoff passes the **Lease**, not a prompt)

**Delivery mode**:
How a **Message** reaches a **Thread** that is mid-turn: queued for its next turn, steered into the running one, or delivered after interrupting it. **Requests** are always queued. A _quiet_ Message, which only Regent composes, never **Wakes** a Thread, even an idle one, and spends no **Wake budget**: it waits in the **Inbox** and goes with the next prompt Regent delivers, or with any turn of a Claude Thread or an Attached pi Thread.

**Message outcome**:
How a **Message** was actually delivered, as recorded on it. A send returns the first outcome: woke, queued, steer-requested, interrupt-requested, held, or delayed. A delayed Message waits in the **Inbox** until its time, then goes as a send then would; a **Thread** may send itself one, to **Wake** later. A steer becomes steered only when the **Harness** reads it into the running turn; one it drops, or that arrives after the turn ends, is queued again. An interrupt-requested Message becomes interrupted once the turn stops for it.

**Permission mode**:
The set of actions a **Thread** may take without asking. A new Thread's is never broader than its **Creator**'s.
_Avoid_: Policy, trust level

**Approval**:
A pending request from a **Headless** **Thread** to act outside its **Permission mode**. The Thread is blocked until the user answers it. Agents never answer Approvals. An Approval that can no longer be answered (its turn ended, its process exited, or the Daemon restarted) expires: the action did not run, and Regent does not continue the Thread on its own until the user next speaks to it. Dialogs a Harness opens for a person (Claude's AskUserQuestion or proposed plan, an MCP elicitation, a pi extension dialog, Codex's `request_user_input`) are not Approvals; Headless, they are answered at once and become **Attention items**, except that a **Child**'s AskUserQuestion or `request_user_input` is answered by pointing it to `regent_ask`, so it asks a **Question** instead.
_Avoid_: Permission prompt, confirmation

**Attention item**:
Something only the user can unblock or should know, surfaced rather than left silent: a pending or expired **Approval**, an unanswered **Question**, a spent **Wake budget**, a long-open **Request**, a Message to the user, a failed delivery, a cancelled dialog, a **lost session**, a Thread **on hold**, a Thread stopped by the **crash-loop cap**, a **paused account**, an **Account** whose credentials or billing failed, a turn the **Harness** refused, a turn the **Harness** has gone quiet in for too long, a Thread outside any Project whose directory is missing, a session whose **transcript tip** shows another writer, or a **Hook** that failed or ran past its depth limit.
_Avoid_: Notification, alert

**Hook**:
A command from the user's own config that Regent runs when something happens to a **Thread**: it is created, Attached, Detached, or archived, a **Request** it serves ends, an **Attention item** is raised, or its **Parent** Attaches or Detaches. A Hook acts as itself, neither the user nor an agent. The Threads it creates are no broader than the Thread whose event ran it, unless the user caused that event. One kind runs before a Thread's first turn, and Regent waits for it.
_Avoid_: Trigger, callback, listener, automation

## Projects and workspaces

**Project**:
A named set of one or more **Repos** that **Threads** work on together, with shared defaults.
_Avoid_: Workspace, repo (when several are meant)

**Repo**:
One git repository in a **Project**.

**Workspace**:
The single directory a **Thread** runs in. For a multi-repo **Project**, it holds a checkout of each **Repo**. A Thread outside any Project runs in the directory it was created in, for life.
_Avoid_: Worktree (one way to make a Workspace), checkout, sandbox

**Isolated workspace** / **Shared workspace**:
A **Child**'s **Workspace** is either a new one from the **Project**'s **Workspace provider** (isolated) or its **Parent**'s own (shared). A Child outside any Project is always shared.

**Workspace provider**:
The configured way a **Project** creates and removes **Workspaces**, such as sharing the **Project**'s directories, plain git worktrees, or a user command like wt.
_Avoid_: Worktree strategy

## Rex

**Layout**:
The command that places a **Thread**'s TUI in Rex when it is **Attached**, told the Thread, its **Origin**, and its **Parent**. Rex does the placing; Regent's only built-in Layout opens a new tab beside the Origin.
_Avoid_: Workspace, arrangement, template, preset

**Origin**:
The Rex block an **Attach** was asked from: where the user ran the command or clicked, the agent's own block, or the block a **Hook** names, such as the **Parent**'s.
_Avoid_: Anchor, caller, source
