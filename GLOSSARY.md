# Regent

Regent orchestrates coding agents across harnesses as durable **Threads** that keep working while the user is away and hand off to the native TUI when they return.

## Threads

**Thread**:
One agent's durable record, owned by the **daemon** and independent of any running process. It runs in one **harness** at a time, which a **harness swap** changes, continues one **harness session**, and belongs to at most one **project**: one created outside every project's directories belongs to none.
_Avoid_: Agent (for the record), session, conversation

**Thread name**:
The human-facing handle of a **Thread**, unique among the **live** Threads of its **project** (or of those outside any project) and renameable. It follows git's branch-name rules, so it may hold `/` but never `:`, and it is the branch of the Thread's **isolated workspace** unless `--branch` named another (ADR-0019): a taken branch suffixes both, and a rename renames a branch Regent made that tracks no upstream. Agents and the user address Threads by name. A Thread's _qualified name_ is `project:name`, or `:name` for one outside any project.
_Avoid_: Alias, handle, title

**role**:
A named preset that a **Thread** starts from: its **harness** and launch settings, **permission mode**, **layout**, default **workspace** isolation, whether it is created **attached** (`attach`), who gets its **Reply** (`reply`), whether its **creator** is its **parent** by default (`parent`), and standing instructions.
_Avoid_: Profile, agent type, persona

**harness**:
The agent program a **Thread** runs in, such as Claude Code, pi, Codex, or OpenCode.
_Avoid_: Provider, backend, runtime

**effort**:
How hard a **Thread**'s model reasons, in its **harness**'s own words (Claude's effort level, Codex's reasoning effort, pi's thinking level). A Thread with none runs at whatever its harness would choose.
_Avoid_: Reasoning level, thinking budget

**harness session**:
The harness's own conversation, identified by a Claude session id, a pi session file, a Codex thread id, or an OpenCode session id, that a **Thread** continues across **modes**.
_Avoid_: Transcript (that is its stored form)

**harness swap**:
Changing the **harness** of an idle, **headless** **Thread** in place, with `regent set --harness` (ADR-0025). The Thread keeps its identity, **children**, **Requests**, **inbox**, and **workspace**, and starts a new **harness session** without the earlier conversation. Until the new harness completes a turn, the Thread goes back to the old harness and session if the new one cannot start.
_Avoid_: handoff (that is an **attach** passing the **lease**), provider switch

**brief**:
What the outgoing agent of a **harness swap** writes for the incoming one, in a turn of its own, when asked with `--brief`. It opens the incoming agent's first turn.

**lost session**:
A **harness session** with turns that the **harness** can no longer resume: its transcript or session file is gone or holds no conversation. The **Thread** gets a new session seeded with its own record (its **Messages** and turn finals) and the user gets an **attention item**. If the old session might still be running, the Thread is **on hold** instead.

**on hold** (a Thread):
A **Thread** waiting for the user because its session is **lost** but might still be running, so a new session could fork it. Its **Messages** wait in the **inbox** with outcome held. The user's next Message to it tells Regent to replace the session.

**live** (a Thread):
A **Thread** that is not **archived**. It holds its **Thread name**, can be sent **Messages**, and can be attached. A live Thread is either **in play** or **settled**.
_Avoid_: Active, open, running; "live" for a session (say a session might still be running)

**in play** (a Thread):
A **live** **Thread** that is not **settled**: the default views show it.
_Avoid_: Active, unsettled (unsettle is the act that puts a Thread back in play)

**archived** (a Thread):
A **Thread** that has been put away: its process is stopped, the Messages waiting in its **inbox** fail, the **Requests** it was to answer fail, the questions it asked and its **waits** are cancelled, and its **Thread name** is free for another Thread. Its record stays readable by id, and unarchive makes it **live** again.
_Avoid_: Deleted, closed, settled

**settled** (a Thread):
A live **Thread** that is done for now: the default views leave it out, but it keeps its name, **inbox**, **Requests**, **workspace**, and any open TUI. A delivery that wakes it, the user's own **attach**, unarchive, or a prompt the user types in its TUI (in an attached Claude TUI, once its turn ends and the transcript shows it was typed, not a scheduled wakeup) puts it back in play.
_Avoid_: Done, closed, idle, archived

**fleet**:
Every **live** **Thread**, every **archived** one that still holds an open **attention item**, and every open attention item: what `regent list`, `regent tui`, `regent_threads` and the Claude band read. A client shows a _scope_ of it: every project, one project, or one Thread's descendants.
_Avoid_: Roster, swarm

**daemon**:
The long-running Regent process that owns every **Thread** and drives **headless** ones.

## Modes

**mode**:
Whether a **Thread** is currently **headless** or **attached**. A Thread is in exactly one mode at a time.
_Avoid_: State, status

**headless**:
The **mode** in which the **daemon** drives the **harness** with no TUI.
_Avoid_: Background, detached

**attached**:
The **mode** in which the harness's native TUI runs in a Rex tab with an **adapter** loaded.
_Avoid_: Interactive, foreground

**attach**:
Moving a **Thread** from **headless** to **attached**, at the request of the user, any agent, or a **hook**. Who asked is recorded: only the user's attach makes the TUI theirs.
_Avoid_: Open, take over

**Chat**:
The conversation with one **Thread** inside the Fleet TUI. Reading it can mark visible **Messages** read. It takes no **lease** and leaves the **mode** alone. A send, answer or approval uses the same command as the CLI.

**peek**:
A read-only live view of a **Thread**, usually a **headless** one. It sends no **Messages**, takes no **lease**, and does not change the **mode**.
_Avoid_: Watch, preview

**detach**:
Moving a **Thread** from **attached** back to **headless**, triggered by the TUI exiting, whether the user closed it or `regent detach` told it to close.
_Avoid_: Close, release

**phase** (of an attach):
Where an **attach** stands between being asked for and its TUI's exit: _handoff_ until it takes the **lease** from the **headless** process, waiting first, if it must, for its headless start's session or its **workspace**; _opening_ once it holds the lease and its TUI has not started; _running_ once the TUI has started; and _closing_ once the TUI has been asked to close, from any of the others. A TUI that shares the headless process (Codex, OpenCode) takes no lease, so its attach is _opening_ until the TUI starts. What an attach permits, such as taking a **delivery** or being claimed, follows from its phase and the facts beside it.
_Avoid_: Status, state, stage

**continuation**:
The **Message** the **daemon** sends a **Thread** whose turn was cut off (by **attach**, **detach**, or a crash) so it picks the turn back up, saying where it stopped and which **Request** it was serving. **Detach** also sends one to an idle Thread that still serves a **Request** after the user's own turn, so it finishes the Request.
_Avoid_: Proceed, resume message, nudge

**automatic continuation**:
A **continuation** Regent sends on its own after a crash, a lost **headless** process, a planned restart, a **detach** that left a **Request** unfinished, or a **paused account**'s resume. Those after a lost process or such a detach count against the **crash-loop cap**; those after `regent daemon stop` or `regent daemon restart`, or a paused account's resume, are free. The detach one never spends the **Wake budget**.

**context reminder**:
What Regent puts back into a **Thread**'s context after its **harness** compacts or clears it, when a lost session is re-seeded, or after a **harness swap**: the **role**'s instructions, the create guidance, the **Request** it serves, and its open outgoing Requests. Each harness's registry entry says how it gets in.
_Avoid_: Re-injection block, context dump

**account**:
The credentials a **harness** bills a **Thread**'s turns to. Regent tells accounts apart by harness and the harness's config directory, and for pi also the model provider. Threads of different **roles** can share one.
_Avoid_: Subscription, provider, profile

**paused account**:
An **account** that hit its usage limit, until the limit resets. The **inboxes** of its Threads wait. When it resumes, Regent sends an **automatic continuation** to each **headless** Thread the limit cut off. The user's own Message still goes through, and a turn that completes on the account resumes it early. A Thread whose turn hits the limit again right after each of 3 known resets in a row, with no completed turn between, stops as the **crash-loop cap** stops one.
_Avoid_: Held account, on hold (a Thread on hold has a lost session), rate-limited

**crash-loop cap**:
The limit of 3 **automatic continuations** after lost processes or unfinished-**Request** **detaches** within 5 minutes per **Thread**. Past it, the Thread stops, its inbox waits until the user next speaks to it, and an **attention item** says why. Separate from the **Wake budget**.
_Avoid_: Retry limit

**transcript tip**:
When a **harness session**'s transcript last had a prompt. Before every resume, Regent compares it with when it last knew the session; a newer tip means something Regent did not run wrote to the session, and raises an **attention item**.

**turn ledger**:
The **daemon**'s record of which turns each **Thread** has started and finished. A turn still open when the next one starts or the session ends was interrupted. A source of turns, such as a **driver**'s events or an **adapter**'s reports, translates what its **harness** reports into the ledger's small vocabulary, and the ledger decides what follows. What one harness does differently enters as a named fact about its source.

**turn origin**:
Who started a turn: the user (typed in an **attached** TUI), Regent (a delivered **Message**), a **continuation**, a subagent's hand-back, or the **harness** by itself (a background task's notice, a scheduled wakeup, a Monitor event). Only the user's turns and Messages from `human` count as the user speaking.

**born**:
How a **Thread**'s **harness session** is created. A Thread with no session yet is unborn. Its first **Message** or **Request** births it **headless**, unless the Thread is **attached** first (`regent create --attach`, a role with `attach = true`, or a `pre-start` **hook** that attaches), which births it in that TUI. A harness whose TUI cannot make a session is always born headless: an attach asked meanwhile waits for that birth, and a create refuses to attach one.

**lease**:
The exclusive claim one process holds on a **harness session**, so that no two processes ever write to it at once.
_Avoid_: Lock

**adapter**:
The Regent component loaded inside an **attached** harness that delivers messages and exposes Regent's tools: a channel in Claude Code, an extension in pi, an MCP server in Codex and OpenCode.
_Avoid_: Plugin, bridge, relay

**driver**:
The per-**harness** part of Regent that starts a **headless** process of that harness and talks to it. What Regent knows about a harness without running it, such as how it is launched **attached**, is on its registry entry, not its driver.
_Avoid_: Adapter (the adapter lives inside the harness; the driver lives in the daemon), provider

## Orchestration

**create**:
To make a **Thread** from a **role**, with `regent create` or the agent tool `regent_create` (ADR-0023). The one who creates it is its **creator**. Its **parent** is the creator unless the create names another Thread, in any **project**, or none, or the create names no parent and the role sets `parent = "none"`. With a task, the new Thread runs its first turn on it as a **Request**; without one, it is idle. Who gets the **Reply** is set apart from the parent (ADR-0021). The role's `attach` says whether it is born **attached**; the call may change that.
_Avoid_: Delegate (the retired name of an agent's create), spawn, fork, subagent, new

**parent**:
The one **Thread** that supervises another: stopping it stops its children, and its children appear under it. A **child** created with a task has its parent as its **Request**'s requester, and by default the parent gets the **Reply**. A child's depth and its parent's live children count against the parent's limits. Parents form a tree, though **Requests** may run between any Threads. A Thread's parent can change after its create, or go (**move**).
_Avoid_: Owner, supervisor

**move**:
To give a **Thread** another **parent** in its **project**, or none, with `regent set`, or with `regent unarchive` as it comes back. The Threads below it go along. Its **harness session**, **workspace**, **inbox**, and open **Requests** stay as they are, each Request with the recipients it had (ADR-0024).
_Avoid_: Reparent, transfer, adopt

**child**:
A **Thread** with a **parent**. Usually created by its parent through **create**, which parents the new Thread on its creator by default, also from an agent's shell, unless the role says none. A create that names another Thread as the parent creates the child in the parent's **project**, which may differ from the creating Thread's.
_Avoid_: Subagent, worker

**creator**:
Who created a **Thread**: the user, another Thread, a **hook** (`hook:<name>`), or an agent whose shell cannot show its Thread (`agent:unidentified`). A hook passes on the cap of the event that ran it to the new Thread's **permission mode**; a Thread caps nothing (ADR-0020). A **create**'s creator is the new Thread's default **parent** (unless its role's `parent` is none), may receive its **Reply**, and may cancel its **Request**. A Thread an agent creates with no parent is no **child**, and counts against the agent's limits (`max_child_depth`, `max_live_children`) as one.

**Message**:
Anything one **Thread** sends another. A plain Message expects nothing back. Agents send the user Messages at the address `human` (`ben`, the earlier address, still works); agent-facing text calls the user "the human", and stored ids and `--json` output say `human`.

**Request**:
A **Message** that expects a **Reply**. A create's task is always one. It is open until it ends as replied, failed (by Regent, or by its responder when it can't do the task), or cancelled; it never stays open because its responder died. The responder serves it from the turn that receives it until it ends, however many turns that takes.
_Avoid_: Task, job, ask

**summary**:
What a **Request** asks, in one line, shown in the Fleet's row in place of the first line of its task. Its **creator** may give one, and the user, an agent, or a **hook** may set one that is missing. It is written once, and says what was asked, not how the work is going, and its responder never reads it. Regent writes none itself.
_Avoid_: Title, description, status

**Reply**:
The answer to one **Request**: its responder's final message. For a create's task, it goes to each of the Request's recipients, any of the new Thread's **parent**, its **creator**, and the human, or to nobody, when it stays on the Request (ADR-0021). The create's `reply` picks them, else its role's, else the parent, or the human's **inbox** when the Thread has no parent, attached or not. A Request with no recipients does not tell its responder about a Reply. Each recipient is woken by it; any other Thread is neither woken nor held.
_Avoid_: Result, response

**batch**:
The **Requests** one sender sends in one call, sharing one **wake policy**. A batch is fixed when it is sent: no Request joins it later.
_Avoid_: Cohort, group, fan-out

**wake policy**:
How the endings of a **batch** **wake** its sender: on each, or once when all have ended.
_Avoid_: Join, barrier

**question**:
A **Thread**'s request for information, sent with `regent_ask`: usually a **child**'s while serving a **Request**. Its **parent** or the user may answer it, whichever comes first; a Thread with no parent asks the user. Unlike an **approval**, an agent can answer it.

**wake**:
To start a turn in an idle **Thread** because a **Message** arrived.
_Avoid_: Ping, poll, notify

**wait**:
A command Regent runs for a **Thread** until it exits, or until Regent kills it at its timeout or on a cancel: the Thread's own `regent_cancel`, the user's `regent cancel`, or a stop or archive of the Thread. While it runs it holds the **Reply** of any **Request** the Thread serves, and its end **wakes** the Thread with how it ended. It belongs to the Thread, not to a Request.
_Avoid_: Watch, errand, background job, task

**Wake budget**:
How many times unsolicited **Messages** (anything but **Replies** and the ends of **waits**) may **wake** a **Thread** before the user next speaks to it or to a Thread above it in its **parent** chain, or someone resets it with `regent budget --reset`. Each **wake** counts once, however many Messages it delivers. Once it is spent, they wait in the **inbox** and the user gets an **attention item**.
_Avoid_: Hop limit, rate limit

**inbox**:
The **Messages** addressed to a **Thread** that it has not yet received. Beside the **user's inbox**, as in the TUI, they are the Thread's _undelivered_ Messages.
_Avoid_: Queue, mailbox

**user's inbox**:
Everything that needs the user: the open **attention items**, among them each unread **Message** a **Thread** sent them. `regent inbox` and the TUI's Inbox list it, approvals, questions, and Messages first.
_Avoid_: Human inbox, Ben's inbox

**delivery**:
One attempt to give a **Thread** **Messages** from its **inbox**, as a prompt or a steer. It is _sent_ from the moment Regent starts writing it to the **harness**. Past that point Regent treats it as possibly read, and puts its Messages back in the inbox only with evidence that the harness never read them. Once the process it was sent to is gone, Regent _resolves_ it on the harness's own record: read, unread, or unknown. An unknown one's Messages go again, marked as a _possible repeat_, as do those of a settle a new **attach** cancels.
_Avoid_: Hand-off, handing over (an **attach**'s handoff passes the **lease**, not a prompt)

**delivery mode**:
How a **Message** reaches a **Thread** that is mid-turn: queued for its next turn, steered into the running one, or delivered after interrupting it. **Requests** are always queued. A _quiet_ Message, which only Regent composes, never **wakes** a Thread, even an idle one, and spends no **Wake budget**: it waits in the **inbox** and goes with the next prompt Regent delivers, or with any turn of a Claude Thread or an attached pi Thread.

**Message outcome**:
How a **Message** was actually delivered, as recorded on it. A send returns the first outcome: woke, queued, steer-requested, interrupt-requested, held, or delayed. A delayed Message waits in the **inbox** until its time, then goes as a send then would; a **Thread** may send itself one, to **wake** later. A steer becomes steered only when the **harness** reads it into the running turn; one it drops, or that arrives after the turn ends, is queued again. An interrupt-requested Message becomes interrupted once the turn stops for it.

**permission mode**:
The set of actions a **Thread** may take without asking. A new Thread's is never broader than its **hook** **creator**'s cap.
_Avoid_: Policy, trust level

**approval**:
A pending request from a **headless** **Thread** to act outside its **permission mode**. The Thread is blocked until the user, or any agent, answers it; a **hook** never does. An approval that can no longer be answered (its turn ended, its process exited, or the daemon restarted) expires: the action did not run, and Regent does not continue the Thread on its own until the user next speaks to it. Dialogs a harness opens for a person (Claude's AskUserQuestion or proposed plan, an MCP elicitation, a pi extension dialog, Codex's `request_user_input`) are not approvals; headless, they are answered at once and become **attention items**, except that a **child**'s AskUserQuestion or `request_user_input` is answered by pointing it to `regent_ask`, so it asks a **question** instead.
_Avoid_: Permission prompt, confirmation

**agent variables**:
`REGENT_THREAD` and `REGENT_TOKEN`, which Regent sets in an agent's shell. They name the **Thread** a `regent` command there speaks as, for attribution only: an agent runs every command the user can, on any Thread, and its **harness**'s **permission mode** is the only gate (ADR-0020).
_Avoid_: Agent scope, agent permissions

**attention item**:
Something only the user can unblock or should know, surfaced rather than left silent: a pending or expired **approval**, an unanswered **question**, a spent **Wake budget**, a long-open **Request**, a Message to the user, a failed delivery, a cancelled dialog, a **lost session**, a Thread **on hold**, a Thread stopped by the **crash-loop cap**, a **paused account**, an **account** whose credentials or billing failed, a turn the **harness** refused, a turn the **harness** has gone quiet in for too long, a Thread outside any project whose directory is missing, a session whose **transcript tip** shows another writer, or a **hook** that failed or ran past its depth limit. An item is _new_ until the user sees it in the TUI. A _seen_ one stays open until its cause clears. A Message's is new until read, which resolves it.
_Avoid_: Notification, alert

**hook**:
A command from the user's own config that Regent runs when something happens to a **Thread**: it is created, attached, detached, settled, unsettled, or archived, a **Request** is sent to it or ends, the pull request on its branch is found or changes state, an **attention item** is raised, or its **parent** attaches or detaches. A hook acts as itself, neither the user nor an agent. The Threads it creates are no broader than the Thread whose event ran it, unless the user caused that event. One kind runs before a Thread's first turn, and Regent waits for it.
_Avoid_: Trigger, callback, listener, automation

## Projects and workspaces

**project**:
A named set of one or more **repos** that **Threads** work on together, with shared defaults.
_Avoid_: Workspace, repo (when several are meant)

**repo**:
One git repository in a **project**.

**workspace**:
The single directory a **Thread** runs in. For a multi-repo **project**, it holds a checkout of each **repo**. A Thread outside any project runs in the directory it was created in, for life.
_Avoid_: Worktree (one way to make a workspace), checkout, sandbox

**isolated workspace** / **shared workspace**:
A **Thread**'s **workspace** is either a new one from the **project**'s **workspace provider** (isolated) or one it shares: its **parent**'s, or the project's directory for a Thread created with no parent. A **move** leaves it where it works, and an isolated workspace is not removed while another live Thread works in it. The Thread's **role** picks, unless it is started with an override. A Thread outside any project is always shared. An isolated workspace's branch is the Thread's name, or a branch named with `--branch`; removing the workspace deletes the branch only where it is merged, and never with `--force`.

**workspace provider**:
The configured way a **project** creates and removes **workspaces**, such as sharing the **project**'s directories, plain git worktrees, or a user command like wt.
_Avoid_: Worktree strategy

## Rex

**layout**:
The command that places a **Thread**'s TUI in Rex when it is **attached**, told the Thread, its **origin**, and its **parent**. Rex does the placing. A layout can be named: `config.toml`'s `[layouts]` names commands, and Regent has two built in, `tab`, a new tab beside the origin and the default, and `float`, a floating layer over the origin's window. `regent attach --layout <name>` or a role's `layout` picks one by name.
_Avoid_: Workspace, arrangement, template, preset

**origin**:
The Rex block an **attach** was asked from: where the user ran the command or clicked, the agent's own block, or the block a **hook** names, such as the **parent**'s.
_Avoid_: Anchor, caller, source
