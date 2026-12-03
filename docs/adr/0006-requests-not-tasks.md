# Requests and Replies, not Tasks, carry delegated work

t3code's unit of delegated work is a Task: one edge created only by `delegate_task`, which says at once that the parent created the child, supervises it, and receives its result. regent splits that edge. A Request is any Message that expects a Reply, and any Thread may send one to any other; Delegate is "create a Child, send it a Request". Supervision is a separate tree of Parents, and the Creator only caps permissions. Ben's workflows need the split: a researcher asking the orchestrator a question and waiting for the answer, one wake when n researchers have all replied, and an implementor in one project starting an implementor that answers to another project's orchestrator. t3code's single edge expresses none of these. Research: `docs/research/t3code-vs-regent.md`.

## Consequences

- t3code's best property, that completion is structural so no agent can forget to reply, is kept for the common case: a Thread's final message is the Reply when one Request started the turn and the Thread has no outgoing Requests still open. Other Replies are explicit, nudged once, then closed as unconfirmed.
- Every Request ends (replied, failed, cancelled), and the Daemon fails those whose responder dies, so batch wakes never hang.
- Build in t3code's shape first: Delegate with one Request per Child before Requests between existing Threads, then cross-project Parents.

## Amendment: a Thread serves a Request until it ends (build step 4)

The implicit-Reply rule is stated in terms of serving, not of which turn started. A Thread serves a Request from the turn that delivers it until the Request ends. A turn's final message is the Reply when the turn completes while the Thread serves exactly one Request and nothing holds the Reply. Its own open Requests (Delegates and Questions) hold it, as do pending background subagents. A turn Ben started never counts as the Reply. Under "started by one Request", a Child that delegated and was then woken by its grandchildren's Replies could never reply. t3code tracks the task across runs in the same way (`delegatedTaskProgress`).

## Amendment: a Delegate names its Child's Parent, in any Project (build step 7)

A Delegate may name the Child's Parent: any live Thread, in any Project. The Child is created in the Parent's Project, from that Project's Roles, default Role, and Workspace provider. Its Request comes from the Parent, so the Parent gets the Reply and is Woken by it, and the Parent's limits apply. The delegating Thread is the Creator, recorded and capping the Permission mode at the narrower of its own and the Role's default; it gets no Reply. `docs/research/t3code-vs-regent.md` had the Child still report to A's implementor; Ben decided A doesn't need the Reply (#225). Which Thread orchestrates a Project is Ben's convention, kept in his Roles and skills, so regent adds no rule on who may Delegate where. t3code's `t3_thread_launch` starts work in another project with nothing coming back and caps modes at the caller's only. The Parent learns of the Child from a quiet notice naming the Child, the Creator, and its task, which never Wakes it and goes with the next prompt regent delivers to it, or with any turn of a Claude Parent or an Attached pi Parent (#227, #231).

## Amendment: a responder can fail its Request (#389)

A responder that can't do its task ends the Request as failed with `regent_fail`, saying why. Before this, only regent failed a Request: when its responder died, was archived, hit the crash-loop cap, or went on hold. A Child that tried and gave up ended its Request as replied, with the failure only in prose, which `post-request-end` Hooks, `regent requests`, and a Parent reading a Batch had to parse. The ending uses the existing failed state; `ended_by` names the responder instead of regent, so no new state or field is needed.

- It ends the Request when it is called, as `regent_answer` ends a Question. The turn's final message is then not sent.
- It is refused while the Thread's own Requests (Delegates and Questions) are open, so no Child goes on working for a Request that has already failed. The agent cancels them or waits for them first.
- A Batch counts it as one ending, like any other. An `all` Batch still waits for every Request; a requester that wants to stop early cancels the rest itself.
- It raises no Attention item of its own. A failed ending of Ben's Request already reaches his Inbox as "could not finish", and so does one a Hook opened for him (ADR-0015).
- The implicit Reply stays the default, and `regent_fail` is the responder's only explicit ending. The nudge and the "unconfirmed" close in the consequences above aren't built yet, and can't arise while a Thread serves at most one Request. When they are built, any ending clears the nudge, and a failed Request is never closed as unconfirmed.

t3code fails a task only when its run fails; it has no failure the child declares. Orchestmux's `done --failed` is the precedent (`docs/research/prior-art-orchestmux.md`, idea 3).

### Considered Options

- **`regent_reply` with `failed: true`**: rejected. regent has no reply tool, so one would be added only to carry a flag.
- **A flag that marks a replied Request unsuccessful**: rejected. Every consumer would have to check a second field beside the state, and "replied" would misstate how the Request ended.
