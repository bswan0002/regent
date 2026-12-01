# t3code versus regent's proposed orchestration design

Written 2026-11-30 as an independent review. t3code was read at commit 73c1866; every `path:line` below is relative to the t3code repo root. regent's side is the GLOSSARY, ADRs 0001–0005, `tmp-context.md`, and the proposal in the evaluation brief.

How the citations were checked: the delegation, completion, send, wait, and cancel sections cite lines I read directly. The provider-session and event-core sections come from two survey passes; I re-read about a third of those lines and found no errors, but the rest are second-hand.

## Verdict

Build regent. Do not fork or wrap t3code. The thing Ben wants most (the native TUIs, in Rex) is the thing t3code structurally cannot give, and the thing t3code spends most of its code on (a chat UI's projections, twelve providers, remote machines) is what Ben has ruled out.

Keep Request/Reply, Join, and the Parent/requester split, with four changes:

1. **Adopt t3code's quiescence rule for implicit Replies.** A turn's last message is the Reply only when the thread ends that turn with no open Requests of its own. Without this, "I started three researchers and am waiting" gets delivered as the answer.
2. **Every Request must end.** Give Requests a closed set of final states (replied, failed, cancelled) and have the daemon close them when a thread dies. Joins fire when every Request in the set is final, not when every one is answered.
3. **Declare the Join when the Requests are sent**, as a wake policy on a batch (`each`, `any`, `all`), in place of a separate wait call made afterwards.
4. **Build it in t3code's shape first.** A delegated Child born with exactly one Request is t3code's Task. Ship that subset, stored as Requests, before peer Requests and cross-project Parents.

The riskiest assumptions are in the last section. The top two are not about orchestration at all: handoff fidelity, and whether an attached Claude Code session lets regent see turn ends.

## 1. How t3code works

### Threads

A thread is a projection built from events, with a lineage of `parentThreadId`, `relationshipToParent` (`fork` or `subagent`), and `rootThreadId` (`packages/contracts/src/orchestrationV2.ts:233-240`). A thread has at most one parent, so threads form a tree. Subagent threads are hidden from thread lists and shown inside their parent (`orchestrationV2.ts:247-250`).

Threads are addressed by id. There are no project-unique names.

### Delegation and Tasks

`delegate_task` starts "one child agent with only `task`. No parent history" (`apps/server/src/mcp/toolkits/orchestrator/tools.ts:92-104`). Its input is in `packages/contracts/src/orchestratorMcp.ts:172-203`:

- `target`: provider instance, model, and options, chosen freely by the calling agent.
- `isolation`: `shared` (the parent's checkout, the default) or `worktree`.
- `mode`: `async` (default) or `wait`, where a wait lasts at most 45 seconds.
- `runtimeMode`: may narrow the parent's permission mode; "Above yours is rejected."
- `role`: one of six fixed words (`orchestratorMcp.ts:141-148`).

The role is only a prompt prefix: `Act as the ${input.role} sub-agent for this task.` (`apps/server/src/mcp/delegatedTaskModes.ts:152-156`). It carries no harness, model, layout, or permission defaults.

Two restrictions matter for the comparison:

- **Delegation needs a live turn.** The caller must have an active run, or the call fails with `parent_not_active` (`apps/server/src/mcp/OrchestratorMcpService.ts:2999-3011`).
- **Delegation stays in the caller's project.** A different `target.projectId` is rejected: "A local task runs in this thread's project" (`OrchestratorMcpService.ts:2989-2998`).

A Task is a record on the parent thread (`OrchestrationV2Subagent`, `orchestrationV2.ts:1094-1120`). It holds the prompt, the child thread id, a status, the result, a `completionWake` policy, and a `completionDelivery` state. The Task is the single edge between two threads, and it means three things at once: the child was created by the parent, the child is stopped with the parent, and the child's result goes to the parent.

### What "done" means

The child never declares it. The result is the final text of the child's run, derived by the server (`OrchestratorMcpService.ts:2036-2041`). No agent has to remember to call anything.

A finished turn is not always a finished Task. The status tool says so: "`workState`: working, waiting_for_children, result_available. A finished turn with live child work is not done" (`tools.ts:106-108`). A child that has delegated work of its own stays unfinished until that work settles.

### Completion wakes

For an `async` Task the wake policy is `always`; for a `wait` Task it is `settled_only`, upgraded to `always` if the wait times out (`OrchestratorMcpService.ts:3112-3115`, `2172-2210`).

When a child reaches a final state, the server writes a user message into the parent thread and starts a turn. The message inlines each result up to a 16,000-byte total and otherwise points at `task_status` (`apps/server/src/orchestration-v2/Orchestrator.ts:995-1019`).

Sibling results are batched only by coincidence. If a wake message is still queued when another sibling finishes, the sibling is added to it and the text is rewritten (`Orchestrator.ts:15618-15656`). If the parent is idle, the first result wakes it straight away. **t3code has no "wake me when all n are done".** A parent with five researchers is woken up to five times and has to decide each time to keep waiting.

Delivery has its own state machine (`pending`, `claimed`, `acknowledged`, `delivered`, `disposed`; `orchestrationV2.ts:787-793`) so that a result reaches the parent exactly once across restarts, stops, and reads. Reading a result with `task_status` marks it delivered. The test file for this one behaviour, `DelegatedCompletionDelivery.test.ts`, is over 6,000 lines. That is a fair measure of how many edge cases "tell the parent when the child is done" has.

Every result for a still-running Task carries the line "Completion wakes this thread. Do not wait on it or poll it. Continue other work, and end your turn when none is left." (`orchestratorMcp.ts:207-208`). Agents need to be told.

### Questions from children

A child that asks a question wakes its parent with a server message, and the parent may answer it with `t3_pending_request` (`apps/server/src/orchestration-v2/DelegatedTaskQuestionReactor.ts:34-62`). That tool "cannot approve a permission request" (`apps/server/src/mcp/toolkits/thread/tools.ts:130-133`). So t3code splits the two: agents answer questions, only the user answers approvals.

### Peer messaging

`t3_thread_send` sends a message to any thread (`tools.ts:287-298`). Modes are `auto`, `queue`, `steer`, `restart` (`apps/server/src/orchestration-v2/ThreadManagementService.ts:922-953`). The target may not run with broader modes than the sender (`apps/server/src/mcp/threadAccess.ts:179-193`).

A message expects nothing back. There is no reply tracking between peers. The nearest thing is `outputSchema`: the sender attaches a JSON Schema, the target answers with `t3_submit_output`, and the sender reads it with `t3_thread_wait` and `untilOutput` (`orchestratorMcp.ts:554-572`, `586-603`; `thread/tools.ts:246-249`). The sender has to poll for it in 45-second slices.

One special case: a message from the parent to a finished child thread becomes a new follow-up Task with a new task id (`tools.ts:289`; `Orchestrator.ts:10536-10548`). A message from any other thread does not.

### Waiting

All waits are blocking tool calls capped at 45 seconds, "before common MCP client timeouts expire" (`OrchestratorMcpService.ts:149-151`). `t3_thread_wait` waits for one thread's run, optionally `untilDelegatedWorkSettled` (`orchestratorMcp.ts:586-603`). There is no wait over a set of threads.

### Cancellation

`task_cancel` stops the child and every Task beneath it, after checking that the caller is allowed to stop each one (`OrchestratorMcpService.ts:3165-3260`). Stopping a thread walks its Task tree the same way (`ThreadManagementService.ts:1815-1900`). A finished Task keeps its result. `t3_thread_interrupt` is for top-level threads only.

I found no loop guard, depth limit, or wake budget in the orchestrator tools, the MCP service, or thread management.

### Top-level threads

`create_threads` makes up to 20 top-level threads in the caller's own project, with no parent link and no wake (`tools.ts:227-239`; `OrchestratorMcpService.ts:3474-3481`). `t3_thread_launch` can target another project, with modes capped at the caller's, and tells the caller to follow up by reading or waiting (`apps/server/src/mcp/toolkits/project/tools.ts:136-138`). So t3code can start work in another project, but nothing comes back unless the caller polls.

### Provider sessions

Every provider implements one interface, `ProviderAdapterV2`, whose session runtime has `ensureThread`, `resumeThread`, `startTurn`, `steerTurn`, `interruptTurn`, `respondToRuntimeRequest`, and an event stream (`packages/provider-core/src/server/ProviderAdapter.ts:770-918`).

- **Claude** runs through the Agent SDK's `query()` with a streaming input queue. A new thread passes `sessionId`, a resumed one passes `resume` (`apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts:2649-2651`). Steering offers a message with `priority: "next"`, because "now" cancels tool calls in flight (`ClaudeAdapterV2.ts:15379-15380`).
- **pi** runs as `pi --mode rpc --session <file> --extension <path>` (`packages/provider-pi/src/server/mcpInjection.ts:274-294`). Steering is a `prompt` command with `streamingBehavior: "steer"` (`packages/provider-pi/src/server/adapter.ts:3736-3739`).
- **Tools** reach both through t3code's HTTP `/mcp` endpoint with a bearer token minted per thread. Claude gets it as an HTTP MCP server; pi gets a generated extension that is an MCP client (`packages/provider-pi/src/server/mcpExtensionSource.ts:16`).
- **Idle sessions are torn down** after two minutes when the provider can resume natively, and reopened on the next message (`apps/server/src/orchestration-v2/ProviderSessionManager.ts:93-95`). What survives is the native session id or session file.
- **Approvals** arrive at the SDK's `canUseTool` and become runtime requests for the user. Permission modes are `approval-required`, `auto-accept-edits`, `auto`, `full-access`, defaulting to `full-access` (`packages/contracts/src/providerPolicy.ts:25-32`).

t3code has no feature for opening a thread in the provider's own TUI. It does defend against a user doing it by hand: the Claude adapter checks whether "a terminal `claude --resume` appended" messages its live process missed (`ClaudeAdapterV2.ts:1533-1540`). That is the same transcript-fork hazard regent's Lease exists to prevent, handled after the fact.

Size, for scale: `ClaudeAdapterV2.ts` is 16,357 lines, the pi provider about 8,000 without tests, `ProviderSessionManager.ts` 3,930.

### The engine

A command is dispatched under a per-thread lock, decided, and committed. One SQLite transaction reserves the command receipt, appends events, applies projections, and enqueues outbox effects (`apps/server/src/orchestration-v2/EventSink.ts:347-348`, `788-876`). Publishing happens after commit. Commands are idempotent by command id, and MCP callers derive stable ids from a `clientRequestId`.

The effect worker claims outbox rows one at a time per thread in order, retries with backoff up to five attempts, and reports results by dispatching new commands (`EffectOutbox.ts:595-616`; `EffectWorker.ts`).

`tmp-context.md` describes "commands decided without I/O". That is not what the code does. The decide step reads the projection store and the clock (`Orchestrator.ts:16478-16550`). It is free of _side effects_, not of I/O.

`Orchestrator.ts` is 18,231 lines and `ProjectionStore.ts` 10,260. The `orchestration-v2` directory is about 98,700 lines without tests.

### Workflows

t3code added a workflow layer after the Task model: durable TypeScript scripts with `step`, `agent`, and `ask`, in Labs and off by default (`docs/user/workflows.md:3-13`; `apps/server/src/workflows/`, about 15,000 lines). It is a separate engine, not built on Tasks.

## 2. Goal by goal

| Ben's goal                                                                                      | t3code                                                                                                         | regent's proposal                                                                        | Better for Ben                                                                             |
| ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| t3code's orchestration without its UI; Rex plus native TUIs                                     | Headless only. The web and desktop apps are the front end. No native-TUI attach.                               | Headless with handoff, Lease, in-harness Adapters.                                       | **regent**, by necessity. This is also regent's largest unproven piece.                    |
| Configurable Rex layouts; open in a tab or a floating pane                                      | Nothing comparable. Subagents open in a side panel of its own app.                                             | Layout per Role, or a Rex script.                                                        | **regent**. t3code has nothing to borrow here.                                             |
| One-click implementor: Claude left, regent TUI right                                            | A role is a prompt prefix.                                                                                     | A Role carries harness, launch settings, Permission mode, Layout, isolation, start mode. | **regent**.                                                                                |
| Worktrees optional and pluggable; multi-repo projects                                           | Own `git worktree` code, plus `worktreeLayout.create` and `remove` scripts in `t3.json`; multi-repo supported. | Workspace provider: shared, git worktrees, or a user command.                            | **Even.** Borrow t3code's script contract (below).                                         |
| Agents form a DAG                                                                               | A strict tree. Peers can message but nothing tracks the exchange.                                              | A supervision tree plus a graph of Requests.                                             | **regent**, with a caveat on what "DAG" means (below).                                     |
| "Spin up n researchers", role defaults with overrides, one consolidated message when all finish | The agent picks any model per call. The parent is woken per result. No all-of wait.                            | Role defaults, an override whitelist, Join.                                              | **regent**. This is the clearest gap in t3code.                                            |
| Implementor in A starts an implementor in B that answers to B's orchestrator                    | `delegate_task` refuses other projects. `t3_thread_launch` works but nothing comes back.                       | Cross-project Child whose Parent is B's orchestrator.                                    | **regent**. t3code's single edge cannot express it.                                        |
| Arbitrary workflows, no declarative layer yet                                                   | Added a scripted workflow engine later, separate from Tasks.                                                   | Primitives only.                                                                         | **regent's restraint is right.** t3code's history suggests the layer does come eventually. |
| Claude in Claude Code; Codex in pi                                                              | Claude through the Agent SDK; pi through RPC. Both within the terms.                                           | The same, plus the TUIs.                                                                 | **Even** on terms.                                                                         |

Notes on the rows that need them.

**The DAG.** regent's supervision relation is a tree, exactly as t3code's is. What makes regent's picture a graph is the Request edges. That is the right split: cancellation and TUI placement need a tree, and "who is waiting on whom" does not. Say "tree of Parents, graph of Requests" in the docs so nobody expects a thread with two Parents.

**The n-researchers workflow.** t3code's behaviour here is worse than it looks on paper. Each wake is a full turn of the parent, with its whole context, to conclude "two of five are back, keep waiting". Join removes that. Two cautions. First, a Join over five researchers should fire once with all five Replies, but the bundle needs a size cap and a pointer to the rest, as t3code does with its 16,000-byte inline limit. Second, "one consolidated message" in Ben's words could mean five raw Replies in one envelope or one synthesised summary. The proposal leaves synthesis to agents, which is correct: the bundle is the daemon's job and the synthesis is the waiting agent's.

**Role overrides.** t3code lets any agent choose any model for a child and only caps permissions. regent's whitelist of overridable fields is better for a subscription user: "use Opus researchers" is a cost decision, and Ben should be able to say which Roles permit it.

**Cross-project.** This is the case that justifies splitting the Parent from the requester. In t3code the creator, the supervisor, and the result recipient are one thread, so "answers to B's orchestrator but reports to A's implementor" has no representation.

**Workspaces.** t3code's `worktreeLayout` contract is worth copying nearly verbatim (`docs/user/multi-repo-projects.md:40-63`): `create` receives the project root, an empty target directory, a branch name, a base, and the selected repos as environment variables; it must be safe to run twice; `remove` is optional. That is the "user command such as wt" provider, already specified and battle-tested.

**Approvals.** Both designs keep permission approvals with the human. t3code additionally lets a parent agent answer a child's _question_. regent's glossary has only Approval. Add the distinction, or a headless researcher that asks "which of these two repos?" blocks its whole subtree until Ben returns.

## 3. Request/Reply, Join, and the supervision tree versus the Task

### What the Task gets right

The Task is one edge with one meaning, and completion is structural: the server knows a run ended, so no agent can forget to reply. The cost of forgetting is zero because forgetting is impossible. Almost everything fragile in the regent proposal comes from giving that up.

### What regent gains

- **Requests between any two threads.** An implementor can ask the orchestrator a question and have the answer tracked. t3code can only do this with polling.
- **Done belongs to the Request, not the thread.** A long-lived orchestrator or implementor can serve many Requests. t3code needs "follow-up tasks" with fresh ids to fake this, and only for the parent.
- **The Reply goes to whoever asked**, which makes cross-project delegation and peer review expressible.
- **Join over any set.** One wake, all results.
- **One vocabulary.** Delegate is "create a thread, send it a Request". t3code has two parallel tool families, `delegate_task` plus `task_*` and `create_threads` plus `t3_thread_*`, that differ in whether anything comes back.

### What it costs

**Three relations per thread where t3code has one.** Parent (supervision), creator (permission ceiling), requester (where the Reply goes). Each is defensible. Together they multiply the questions: who may cancel, who is told about a failure, what a TUI row shows. Section 5 proposes cutting the creator down to an audit field.

**"Answered" is ambiguous.** The proposed rule is: if a turn handled exactly one open Request, its final message is the Reply. Four ways it misfires:

1. _The turn ends because the thread is waiting._ The thread receives a Request, starts researchers, registers a Join, and ends its turn with "waiting on three researchers". By the rule, that sentence is the Reply. t3code hit this and added `waiting_for_children`. Fix: the final message is the Reply only if the thread has no open outgoing Requests when the turn ends.
2. _Steering._ A second Request steered into a running turn makes the count two, so nothing is implicit and both need explicit replies. The agent was not told this when the turn began.
3. _The agent asks a clarifying question._ "Which branch did you mean?" as a final message is not an answer. It gets delivered as one.
4. _Attached mode._ A Claude Code channel is an MCP server and does not see the transcript or turn boundaries. The implicit rule and the turn-end nudge both need a Stop hook in the Adapter. This is unverified; see section 6.

**Orphaned Requests.** Cases the design must decide:

- The responder is cancelled, crashes, or exhausts retries. The Request must close as failed, by the daemon, or any Join containing it hangs forever.
- The responder's harness session is cleared. The proposal says a Thread follows its session across `/clear`. The open Requests do not survive in the agent's context. Either re-deliver them into the new session or fail them.
- The requester is cancelled. The Reply has no reader. For a cross-project Child this is the normal case, since the Child outlives the requester under another Parent. Route the Reply to the Parent.
- The responder is blocked on an Approval with Ben away. Not orphaned, but indistinguishable from it to the requester. t3code ends a wait when the child has a pending approval or question (`orchestratorMcp.ts:186-190`) so the parent learns why.
- The responder's Wake budget is spent. The Request sits in its Inbox unseen. The proposal says messages "wait in the Inbox"; from the requester's side this is a silent stall.

**Deadlock.** A true deadlock needs blocking waits. regent's Join is a registered continuation, not a blocked call: a thread waiting on a Join is idle and can be woken by a new Request. So A-waits-on-B while B-waits-on-A usually resolves, because B's Request wakes A. What remains:

- _Semantic deadlock._ A cannot answer B without B's answer. No protocol fixes this, but the daemon can see it. The wait-for graph is tiny; on delivering a Request whose sender the recipient is itself waiting on, say so in the envelope: "you have an open Request to this thread".
- _Livelock._ A and B keep asking each other. The Wake budget bounds it, and then it becomes the silent stall above.

So the real failure is not deadlock but **stall without notice**, from an unanswered Request, a spent budget, or a pending Approval. All three need the same remedy: an attention item for Ben and a visible state on the Request.

**Agents must cooperate.** The explicit `reply` tool depends on the model calling it. The relay spike already saw agents end turns early by backgrounding a sleep. t3code repeats "do not wait or poll, end your turn" in every tool result for a reason.

**Complexity.** The proposal needs Request states, Reply routing, Join sets, nudges, and budget accounting before the first researcher returns. t3code's equivalent is one row and a delivery state, and that alone needed 6,000 lines of tests. Expect Request delivery to be regent's largest source of bugs after the handoff.

### Net

The gains are real and each maps to something Ben asked for. The costs are mostly avoidable by keeping the Task's best property, structural completion, for the common case. A Child created by Delegate has exactly one Request for its whole first life. For that case, use t3code's rule unchanged: when the Child goes quiet with nothing outstanding, its last message is the Reply. Reserve explicit `reply` for Requests sent to threads that already exist.

## 4. Alternatives

### Mailbox or actor model

Threads with Inboxes that wake on delivery are already actors. Request/Reply is the actor "ask" pattern and Join is an aggregator. So this is less an alternative than the name of what regent is building.

The pure version, messages only with no tracked Requests, is what the relay spike is. It serves "my Claudes can message my pis" and nothing else: no Done, no Join, no cancel cascade. **Reject as the end state. Adopt as phase one**, since it is the layer everything else sits on, and it is useful to Ben on its own the day it works.

### Blackboard or shared task board

Agents post work to a shared table and others claim it. Good for a pool of interchangeable workers and for visibility. Poor for Ben's case: he delegates to a specific Role with specific settings in a specific Workspace, and a board replaces a wake with polling.

**Reject as the core.** But note the Request table _is_ a board for reading: "open Requests in this project, who owes whom" is the natural main view of the regent TUI, and costs nothing extra.

### Explicit workflow graphs

t3code ended up with one, as durable scripts. Claude Code has its own Workflow tool. Ben has said no until usage shows the patterns, and that is the right call: the patterns are not known, and t3code's engine is 15,000 lines.

**Defer.** Two things keep the door open cheaply: batch delegation with a wake policy is the fan-out/fan-in primitive a workflow would compile to, and stable command ids make a scripted driver idempotent later.

### Reuse t3code's server with a Rex front end

This is more feasible than it sounds. The server already has a scripting CLI (`t3 thread start|send|show|list`, `docs/user/cli.md:31`), an MCP endpoint for outside agents (`docs/user/outside-agents.md`), an existing pi provider that keeps "Pi's models, auth, extensions, skills, and native session history" (`docs/user/providers-pi.md:3`), and multi-repo worktrees. A regent TUI over that would give Ben delegation, wakes, and cancel in a week.

It fails on the central requirement. t3code owns each provider process and has no concept of handing the session to a native TUI and taking it back. Its projections are built from events its own process emits, so turns taken in a native TUI are invisible to it; the transcript check cited above detects the divergence and does not reconcile it. There is no Lease. Adding handoff means changing `ProviderSessionManager` and both adapters, at which point it is a fork.

**Reject as the product. Consider as a two-week experiment.** Ben has no data yet on which orchestration patterns he actually uses, and t3code can generate that data today with his real Claude and pi setups, before regent's orchestration phase is designed in detail. The cost is tolerating its UI for the experiment.

### Fork t3code

MIT licensed; the trademark policy requires renaming (`LICENSE`, `TRADEMARK.md`). Technically allowed.

**Reject.** The orchestration directory is about 98,700 lines of Effect-heavy TypeScript, of which one file is 18,231. Most of it serves things Ben excluded: the web client's snapshots and streams, checkpoints, pull-request watching, guest sharing, linked machines, twelve providers. The upstream moves fast. And the fork would still lack the handoff. Port the patterns, which are small, and not the code.

### Lean on each harness's own subagents

Claude Code and pi both have native subagents, and Claude has its Workflow tool. For same-harness fan-out, "spin up five researchers" already works with no regent at all. It does not cross harnesses, cannot use Ben's Codex subscription from a Claude parent, has no durable threads, and cannot be attached to.

**Not a replacement, but a boundary to draw.** regent should not compete with native subagents for short same-harness work. The standing instructions for Roles should say when to use Delegate (another harness, a Workspace, work Ben may want to attach to, work that outlives the turn) and when the harness's own subagents are enough.

## 5. Recommendation

Build regent, with the following shape.

**Keep**

- ADRs 0001–0005 as they stand.
- Request/Reply as the single completion mechanism, with Done on the Request.
- The Parent tree for cancel, budget, and placement, separate from the Request graph.
- Roles with an override whitelist. Agents never approve.
- The transaction pattern: command, then events plus read models plus outbox in one SQLite transaction, then effects after commit, results returning as commands, stable command ids. Correct the briefing: the decide step reads state. It must not _write_ or call out.

**Change**

1. **Implicit Reply follows quiescence.** A turn's final message is the Reply when the turn was started by one Request and the thread ends it with no open outgoing Requests. Otherwise the thread stays "working" on that Request, as t3code's `waiting_for_children` does.
2. **Closed Request lifecycle.** Open, then replied, failed, or cancelled. The daemon fails a Request when its responder is stopped, crashes for good, or clears its session without re-delivery. A Join fires when all its Requests are final and reports each one's state, so a failed researcher yields "four Replies and one failure", not silence.
3. **Join as a wake policy on a batch.** `delegate` and `request` accept several targets and `wake: each | any | all`. This removes the window between sending and registering the wait, makes the intent visible in one tool call, and is what a workflow layer would later target. A standalone Join over existing Requests can come later if needed.
4. **Unanswered Requests end loudly.** At turn end with an explicit Reply still owed, nudge once. If the next turn also ends without one, close the Request as replied with the last message, flagged `unconfirmed`, and tell the requester so.
5. **Stalls go to Ben.** A spent Wake budget with Requests waiting, a Request open beyond a threshold with its responder idle, and a pending Approval are all attention items in the regent TUI. None may be silent.
6. **Replies do not spend the Wake budget.** Count only unsolicited deliveries (Requests and plain Messages). A Reply to a Request the thread itself sent is bounded by its own sends. Otherwise `wake: each` over 25 researchers exhausts the default budget of 20 on legitimate work. A two-thread loop is still bounded, by the budget of the side receiving the Requests.
7. **Demote the creator to a recorded field.** Permission ceiling for a cross-project Child: the narrower of the creator's mode and the target Role's default in project B. Then drop the creator from every other rule. Only the Parent chain and Ben may stop a thread. A requester may cancel its own Request, which closes it and tells the responder, and stops the responder only when the requester is also its Parent.
8. **Tell B's orchestrator.** When A's implementor creates a Child under B's orchestrator, deliver a plain Message to that orchestrator naming the Child, its creator, and its task. Supervising a thread you were never told about is not supervision. Decide what happens when B has no orchestrator thread: refuse, or make the Child parentless under the project.
9. **Questions are not Approvals.** Let a Parent answer its Child's question. Keep Approvals for Ben.
10. **Store ids, show names.** Thread names are renameable; Requests, Joins, and Parents reference ids.
11. **Peek is a tail, not a chat.** A read-only rendering of the thread's event stream, steered by sending a Message. Keep it plain so it does not grow into the chat UI ADR 0001 rejects.

**Order of work**

1. Handoff spike, both harnesses, both directions. Already planned; nothing below matters until it passes.
2. Attached-mode turn-boundary spike (new; see the first assumption below after handoff).
3. Daemon core, headless Drivers, Lease, Messages with wake. The actor layer.
4. Delegate with one Request per Child, implicit Reply by quiescence, cancel cascade, Roles. This is t3code's Task, stored as a Request.
5. Batch wake policies. The n-researchers workflow works here.
6. Requests to existing threads with the explicit `reply` tool.
7. Cross-project Parents.

Each step is usable without the next, and nothing built at step 4 is thrown away at step 6.

## 6. Riskiest assumptions

Ordered by how much of the design falls if the assumption is wrong.

1. **Sessions survive the handoff in both directions.** Already flagged in ADR 0003. One supporting data point: t3code resumes Claude sessions through the SDK by id and anticipates terminal `claude --resume` on the same session, so the on-disk format is shared. That shows the two can read each other's sessions. It does not show a clean round trip.
2. **regent can see turn ends in an attached Claude Code session.** Implicit Replies, nudges, the Wake budget, "was mid-turn" on Detach, and Request state all need it. A channel cannot observe it; a Stop hook shipped in the Adapter plugin probably can. Unverified, and attached Claude can only receive queued messages, never steer. If this fails, attached threads need explicit `reply` for everything, or Requests are simply held until Detach.
3. **Agents call `reply` and end their turns when told to wait.** The spike showed agents ending turns early without being asked. The design should assume a forgotten Reply is routine and make its handling cheap (change 4), and should prefer the structural rule wherever it applies.
4. **Ben-away throughput.** Headless by default, agents never approve, Ben absent: one Approval blocks a subtree and every Join above it. In practice this pushes every unattended Role toward a permissive Permission mode, which is where t3code landed (its default is full access). Decide that deliberately per Role.
5. **The scope stays small.** "Ported pattern for pattern" (ADR 0005) understates the source. t3code's patterns are small; its edge cases are 98,700 lines, and the ones around completion delivery (restart mid-delivery, stop racing a result, a result arriving for a cancelled parent) apply to regent's Requests unchanged. Budget for them or decide which to leave broken.
6. **The Wake budget is the right guard.** A count reset by Ben speaking is simple, but its failure is a quiet stop. It is only safe with change 5.
7. **Open Requests survive a cleared session.** "A Thread follows its Harness session across `/clear`" keeps the record and loses the agent's knowledge of what it owes.
8. **Headless Claude loads the same environment as the TUI.** In t3code, `settingSources` appears only in two settings-resolution calls (`ClaudeAdapterV2.ts:4101`, `6356`); the survey did not find it in the `query()` options, though I did not confirm that myself. regent must set it, per the briefing, and a headless thread that lacks a skill or hook the TUI has will behave differently after Detach.
9. **The Agent SDK on a subscription stays permitted.** Outside regent's control. t3code depends on the same reading of the terms, so regent is not alone, but the whole headless half rests on it.
