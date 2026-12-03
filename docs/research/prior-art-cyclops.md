# Prior art: Cyclops, compared with regent

Written 2026-12-03 by a research agent. Cyclops was read at commit `a84d44b`. `cyclops:` citations are relative to the Cyclops repo root; `regent:` citations are relative to this repo at `029b179`. Nothing from the clone was built or run. Companion notes: [OpenRig](prior-art-openrig.md), [Orchestmux](prior-art-orchestmux.md), [Overstory](prior-art-overstory.md).

## Summary

Cyclops is mainly worth reading for one thing: how it handles delivery when it can't tell whether a message arrived. That maps directly onto #379 and #375.

**Which repo.** "Cyclops" matches dozens of unrelated repos. The right one is `cyclops-team/cyclops`: its README matches the description, and it is the only hit for `gh search code "cyclops mailbox"`. It is MIT-licensed Rust, about 266k lines, with 14 stars. It went from first commit to v1.1.0 between Aug 1 and Sep 6, 2026, and has been quiet since.

**How it works.** A daemon watches agent CLIs that are already running in tmux panes; it never starts or owns them. A sent message is saved to disk before the sender gets an answer. The recipient's pane then gets one typed line, a "doorbell", carrying a token, and the agent runs a command to pull the message body. The "workspace" is a saved tmux layout, not git worktrees. Cyclops has nothing comparable to Headless driving, Attach/Detach, Leases, Requests/Replies or Delegate, and explicitly declines to say whether a message's task finished.

## 1. Identity

- **Repo:** https://github.com/cyclops-team/cyclops ("The terminal workspace for working with coding agents"). Site: usecyclops.dev.
- **Commit:** `a84d44b8f5476c10ecf849d46370d2cb0238dab9` (2026-09-06).
- **License and language:** MIT. Rust, about 266k lines in 11 crates, including `cyclopsd` (the daemon), `cyclops` (the CLI), proto, ledger, tmux, manifest, ui and workspace.
- **Activity:** created 2026-08-01, last push 2026-09-08, about 952 commits, 14 stars, 1 fork, v1.1.0.

**What it is.** A Rust daemon that coordinates agent CLIs already running in tmux panes.

- It watches panes over tmux control mode, and builds a state for each pane (idle, working, blocked, quota) from screen captures, titles and vendor hook reports.
- `msg.send` appends the message and fsyncs it before answering.
- It then types one doorbell line into the recipient's pane: `[cyclops from A to B] <summary> | cyclops inbox claim m-att_<token>`. The agent runs that claim command to pull the body.
- Each wake has a recorded receipt state machine.
- Vendor behaviour is TOML in 52 "manifests", of which only 5 have been measured against a live CLI.
- Its "workspace" is a tmux session layout that can be saved and restored, plus a Ratatui UI.

## 2. Similarities to regent

- **A durable accept first, the outcome later.**
  - Cyclops: "the response proves durable acceptance and nothing else" (`cyclops:docs/development/DELIVERY.md:38-44`, `cyclops-ledger/src/lib.rs:7-8`).
  - regent: `MessageQueued` commits, and the send returns the initial outcome (`regent:src/headless/inbox.ts:513-556`).
- **The message is separate from the wake.**
  - Cyclops keeps the mailbox entry (`pending→claimed`) apart from the notification attempt (`queued→gating→writing→submitted→notified`) (`cyclops:src/cyclops-proto/src/notification.rs:127-213`).
  - regent keeps the Message (status and outcome) apart from the delivery (`scheduled→sent→done/cancelled/failed`) (`regent:src/headless/inbox.ts:215-224`, `regent:src/headless/HeadlessModule.ts:1611`).
- **Ordering:**
  - Cyclops keeps one FIFO per recipient (`DELIVERY.md:45-49`).
  - regent keeps order per sender, across delivery modes (`inbox.ts:344-349`).
- **Idempotent sends:**
  - In Cyclops, replaying a `client_key` returns `inserted:false` (`cyclops:src/cyclopsd/src/mailbox/store.rs:193-209`).
  - regent has a client request id on `regent_send` (`regent:src/adapters/AgentLink.ts:12-14`).
- **Turn boundaries from hook events.**
  - Cyclops deduplicates on (session, turn, event) plus a sequence counter, because Codex fires each event twice (`cyclops:src/cyclopsd/src/ack.rs:1-10`). It matches turns by structural key, never by timestamp (`turnkey.rs:1-8`).
  - regent: ADR-0007, and the Codex `clientUserMessageId` echo (#338).
- **No limbo.**
  - Cyclops: "Every delivery ends in a named state. Limbo is a bug" (`cyclops:docs/development/INVARIANTS.md:177-215`).
  - regent: "every Request ends" (ADR-0006), and Message outcomes.
- **Things that need a human:**
  - Cyclops's "eye" counts blocked panes plus `attention_required` attempts (`ARCHITECTURE.md:162-205`).
  - regent has Attention items.
- **The sender's identity never comes from the request body.**
  - Cyclops takes it from the socket peer (`DELIVERY.md:257-266`).
  - regent takes it from a token plus the Harness session (`regent:src/adapters/agentIdentity.ts:1-17`).
- **No polling.**
  - Cyclops uses kqueue or pidfd exit watchers (`cyclops:src/cyclopsd/src/headless.rs:17-18,321`).
  - regent uses the outbox and drain.
- **Restart recovery.** Both have one: `store.rs:1113-1168` and `regent:src/headless/HeadlessModule.ts:1429-1535`. Their policies are opposite; see section 3.

## 3. Differences

1. **Typing into panes, versus Adapters.** Cyclops uses tmux paste-buffer and send-keys, with per-vendor screen regexes to protect a human's draft (`INVARIANTS.md:100-176`).
   - The protection is "strong, not absolute".
   - For unverified vendors, a doorbell is "effectively a raw write with a receipt".
   - ADR-0002 rejected this approach.
2. **Pull versus push.** The message body never reaches the pane; the agent must run `inbox claim` (`PROTOCOL.md:600-635`).
   - Claims are idempotent (`PROTOCOL.md:625-627`).
   - A doorbell for an entry that is already claimed is never written (`cyclops:src/cyclopsd/src/notification_adapter.rs:43-51`).
   - So a duplicate or lost wake is cheap. In regent, a duplicate delivery is a duplicate turn (#379).
3. **What happens to uncertain deliveries.** Cyclops: "Uncertainty is recorded, never retried automatically" (`DELIVERY.md:15-16`).
   - A failure before writing goes back through the gate, up to `delivery_retry_max`.
   - Anything after the paste command becomes `attention_required`, and only a person's `cyclops requeue` sends it again (`DELIVERY.md:76-92,228-231`).
   - regent deliberately resends deliveries a crash cut short, under the crash-loop cap. This is a stated deviation from t3code (`regent:src/headless/continuations.ts:132-143`).
4. **No process supervision.** No Lease, Attach/Detach, Continuation, transcript-tip check or Wake budget.
5. **Replies are threads, not Requests.**
   - `msg.reply` works out the recipient, the `thread_root` and a `Re:` subject (`PROTOCOL.md:715-720`).
   - "A claim proves retrieval, not task completion" (`PROTOCOL.md:633`), and `cyclops wait` refuses to wait for a message to be completed (`docs/guides/wait.md`).
6. **Storage.** Cyclops uses append-only NDJSON with hand-written projections; regent uses events in SQLite.
7. **A closed product versus primitives.**
   - Cyclops ships 52 manifests, a UI, themes, and an installer that edits vendor hook configs.
   - regent is primitives that Roles, Hooks and Layouts compose (ADR-0013, ADR-0015).

## 4. Best ideas, ranked

### 1. Record the hand-off before it happens; settle anything past it on evidence (M)

**What Cyclops does.**

- **The write boundary.** `writing` is recorded durably inside the `on_write` closure, just before the command that can put bytes in the pane, and `write_boundary_crossed` is set (`cyclops:src/cyclopsd/src/delivery/gate.rs:620-655`). "From here the attempt is post-write whatever tmux answers" (`gate.rs:621-624`, `DELIVERY.md:58-62`).
- **One table of allowed transitions** (`notification.rs:175-213`) enforces the rest:
  - Only `queued`, `gating` and `blocked_pre_write` can be withdrawn (`can_withdraw_before_write`, `notification.rs:217-219`).
  - Replacing a message is refused once writing has started (`cyclops:src/cyclopsd/src/mailbox/projection.rs:212-218`).
  - The only way back from `writing` is proof that the tmux pipe accepted zero bytes (`PROTOCOL.md:516-523`).
  - Each cause of attention is valid only after specific states (`notification.rs:500-540`).
- **On restart** (`store.rs:1113-1168`):
  - Attempts before the boundary are simply rescheduled.
  - Attempts past the boundary go to `attention_required`, unless a claim made after Enter proves receipt; those become `notified`.

**Why it matters for regent.** A delivery stays `scheduled` until `DELIVERY_CONFIRM` commits, which happens _after_ `supervisor.deliver` has handed over the prompt (`regent:src/headless/HeadlessModule.ts:1033-1047,1152-1172`). While a delivery is `scheduled`, a prompt the process may already hold looks exactly like one that was never sent. That causes three problems:

- **#379:** an Attach cancels and requeues such a delivery, so its Message can run twice.
- **#375:** an exit that comes before the confirm leaves the delivery `scheduled`, so it isn't treated as lost.
- **Recovery and retries:** recovery resends every unfinished delivery (`HeadlessModule.ts:1518-1534`), which is wrong if the Harness had already written the prompt to its session. Driver failures are retried up to `MAX_EFFECT_ATTEMPTS` (`HeadlessModule.ts:1061-1069`) without knowing whether the failed call had already written anything.

**How regent could adopt it.**

- **(a) A "handing over" delivery status,** recorded by a small command _before_ `supervisor.deliver` or `adapters.push`.
- **(b) One table of allowed delivery transitions.** `inbox.requeue` (`regent:src/headless/inbox.ts:646-674`) and Attach's cancel then refuse any delivery past the hand-off, unless a Driver reported `input-dropped`. This makes #379's proposed "confirm rather than requeue" fix a rule.
- **(c) Check the evidence in `headless.recover` before resending,** using `HarnessDefinition.transcript` (`regent:src/harness/HarnessDefinition.ts:138-173`):
  - The prompt is in the transcript: send a Continuation.
  - It provably isn't: resend.
  - Can't tell: choose between resending and an Attention item.
- **(d) Classify Driver errors** as before or after the hand-off, and retry only the "before" ones.

**Fit.** Internal machinery, so it fits both ADR-0006 and primitives-not-workflows. **Tracked?** #379 and #375 are the symptoms; neither proposes the hand-off state or the transition table.

### 2. Match receipts by an exact id, not by re-rendered text (S)

**What Cyclops does.**

- The doorbell carries the full 128-bit attempt id (`notification.rs:985-1001`).
- A hook ACK counts only if the hook's prompt _equals_ the bytes that attempt wrote (`cyclops:src/cyclopsd/src/delivery/terminal.rs:42-44`, `delivery/mod.rs:647-654`, `ack.rs:653-665`). The code comment: "Not any prompt that mentions its id".
- A stale locator never falls back to a literal claim (`PROTOCOL.md:619-623`).

**Why it matters for regent.** Codex (`clientUserMessageId`) and pi (echo) already match exactly; Claude does not. `deliveryForPrompt` re-renders `promptFor` from the _current_ tables and checks `prompt.includes` (`regent:src/claude/turns.ts:117-130`), and `promptFor` reads sender names, Request rows and Batch sizes at hook time (`inbox.ts:821-871`).

So renaming the sender mid-delivery would plausibly break the match. This hasn't been reproduced. If it happens, the turn reads as Harness-originated and the delivery stays unread, which leads down the same duplicate path as idea 1.

**How regent could adopt it.**

- Store the exact handed-over text, or its hash, on the delivery row, and compare against that.
- Or carry the delivery id out of band. The SDK user message `uuid` or the channel metadata might do; unverified.
- Never put a token in Ben's own text: `envelope.ts:13-14` deliberately leaves it bare.

A first step is a test that renames the sender during a delivery. **Tracked?** No.

### 3. Pause deliveries before a planned restart (S–M)

**What Cyclops does.** `daemon.quiesce` (`cyclops:src/cyclopsd/src/delivery/mod.rs:880-960`, `DELIVERY.md:212-216`):

1. Stops new attempts, and re-checks the pause at the gate.
2. Waits, with a limit (5 s by default, at most 30 s), for attempts already past the paste to settle.
3. If they don't settle, answers "not quiet" and lists them.

The hold releases itself if the caller dies.

**Why it matters for regent.** Ben restarts the Daemon after every pull. `HEADLESS_STOPPING` only records `ResumePlanned` and cuts the turn (`regent:src/headless/HeadlessModule.ts:1417-1428`), so in-flight deliveries land in idea 1's ambiguous window.

**How regent could adopt it.**

1. Stop starting new deliver or steer effects.
2. Wait, within `STOP_GRACE`, for `sent` or handing-over deliveries to be read or dropped.
3. Interrupt as today.
4. Report Threads that weren't quiet in `daemon stop`'s output.

**Tracked?** No; #13 and #87 are closed.

### 4. A `regent wait` command that checks its target hasn't changed (S–M)

**What Cyclops does.**

- `cyclops wait <agent> --until idle|turn-ended|blocked` waits inside the daemon without polling. It exits 0 when the state is reached, 2 on timeout, and 3 if the pane's occupant changed.
- It records the pane and its process when the wait starts, and refuses to answer if either changes (`cyclops:src/cyclopsd/src/delivery/mod.rs:1250-1302`, `docs/guides/wait.md`, `PROTOCOL.md:806-830`).
- `--require-wake` on send blocks until the wake is proven. Its docs warn that a failed exit "must not trigger an unkeyed resend" (`PROTOCOL.md:489-499`).

**Why it matters for regent.** Hooks, Layout scripts and `regent-<name>` commands can't block on anything today. regent has the structural Request end that Cyclops lacks, so `regent wait <request|batch-id>` could exit with the Reply, a failure or a cancellation.

**How regent could adopt it.**

- A CLI verb over the existing event stream, plus `regent wait <thread> --until idle|turn-ended`.
- Its own exit code for an archived Thread, or a changed Harness session or Lease generation.
- Optionally, `regent send --wait-outcome`.

**Fit.** Fits ADR-0013, as a CLI verb only, never an agent tool that replaces Replies. **Tracked?** No.

### Minor ideas (S, low priority)

- A sender can replace its own unclaimed message: `supersedes` (`cyclops:src/cyclopsd/src/mailbox/service.rs:189-240`).
- An operator can withdraw or requeue one exact attempt (`DELIVERY.md:218-231`).

## 5. Ideas regent should not copy

- **Doorbells typed into panes, and screen-regex draft guards.** Cyclops concedes the guard fails for unverified vendors, and in the gap between capturing the screen and writing to it.
- **Pulling the body with a command.** It costs a tool call per message and relies on the model obeying. Idea 1 gets the same safety while regent keeps pushing.
- **A blanket "never retry once delivery has started" rule.** The harm Cyclops guards against is text typed into a human's composer. regent resends to a process it owns, and the transcript can often prove whether the prompt was read. An Attention item on every restart would be noise.
- **Identifying the sender by walking up the process tree** (`DELIVERY.md:257-266`).
- **52 manifests (47 unverified), and an installer that rewrites vendor hook configs.**
- **Keeping retired states forever** so the log can be replayed (`notification.rs:145-170`).

## 6. Confidence and gaps

- **High confidence:** the delivery state machine, the restart rule, the claim semantics and quiesce. Code and docs were both read, and they agree.
- **Not run:** nothing was built or run. The benchmarks and the "measured" manifest status come from the docs.
- **The Claude rename hypothesis (idea 2)** comes from reading the code; it hasn't been reproduced. Whether an SDK `uuid` or channel metadata can carry a delivery id is unverified.
- **Not read:** most of `fusion.rs` (10k lines), the workspace UI, `identity.rs`, and the `cyclops-arch` ADR repo, which the docs cite but which isn't public.
- **Dormant since 2026-09-08.** Useful as a design reference, not as a dependency.
