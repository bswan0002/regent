# Design

What the code cannot say by itself: why it is shaped like this. Nothing here is binding. Change a decision and its paragraph together.

## No daemon

Regent has to do three things while nobody is typing: start an agent when a message comes, notice when its process dies, and keep state consistent between processes. The kernel does all three.

- Whoever sends a message starts a detached **runner** for the recipient (`_run`). It takes `agents/NAME.lock`, runs turns until the inbox is empty, and exits. A second runner finds the lock taken and exits.
- The kernel drops the lock however the runner dies. A free lock on an agent that has a turn recorded means a crash, and the next runner cleans it up.
- The harness can outlive its runner, and must not meet a second one in the same session. So the process that will become the harness first records itself (`_begin`), then turns into it with `exec`. Cleaning up stops that process before anything else, and gives up if it cannot. A pid is trusted only if its process was there when it was recorded.
- Each run has an id, `REGENT_RUN`. A hook, an adapter or a harness of an earlier run is refused.
- `lock` is held for each change to the store. Files are replaced whole.

- When the sender is itself an agent, it leaves the name in its own record, and its runner starts the recipient. A process started from a harness's shell tool would live in that harness's sandbox and environment.

So there is no protocol, no version skew between client and server, no idle memory, and nothing to restart. The costs are that nothing notices a crash until the next command does, and that a reboot needs `regent up`.

## The life of a message

`src/inbox.blood` is the whole of it, and it knows nothing of processes.

    Queued → Running → Done | Failed | Cancelled
                  ↘ Waiting ↗      while requests sent for it are open

- A request always ends, and its end writes exactly one reply. The reply's id follows from the request's (`m12` → `m12.r`), and **the reply's existence is what ends the request**: after a crash, `open_messages` completes the rest.
- `settle` answers the request before it ends the replies that were read. A crash in between repeats a turn. The other order would leave a request with nothing to wake it.
- When the last answer that a request waits for can never be read, the request fails with it.
- A message gets the request of the turn whose process sent it as its `parent`, from `REGENT_MESSAGE`, even when that turn is over. A reply inherits it, so an agent's later turns still know whose work they are doing.

`src/inbox_tests.blood` runs random workflows and stops them at random writes. It covers this file, and not processes: `tests/e2e.sh` has those. Run it with more seeds after a change there: `SEEDS=3000 scripts/check.sh`.

## Harnesses

`src/harness.blood` is all that Regent knows about each: how to start a turn, how to open the TUI, and how to read its JSON lines. A turn is one process that takes the prompt on stdin and resumes the session by id. That is each harness's most stable interface, and the reason that there is no SDK and no JavaScript here.

The cost is the harness's own start on every turn, about 1.3 seconds for Claude Code, and that a running turn cannot be steered: `--now` stops it and starts again with the new message first.

## Outside Blood

One file, `PI_ADAPTER` in `src/attach.blood`: 60 lines of JavaScript, because pi loads extensions into its own process. It only calls `regent _deliver` and `regent _hook`. Claude Code's adapter is Blood: its hooks run `regent _hook`, and its channel is `regent _channel`, a small MCP server. The tests' stand-ins for harnesses are shell and Node.

Anything else can be an agent that you run yourself: `regent new NAME -H none`, then `regent next NAME` and `regent settle NAME`.

## Left out on purpose

Compared with the Node Regent. Each could be added, and none has shown that it must be.

| Left out | Instead |
| --- | --- |
| Fleet TUI and chat | `regent ls` in a loop, and the harness's own TUI |
| Layouts | `rex split -- regent attach NAME` |
| Hooks on events | `tail -f events.jsonl` |
| Approvals | the harness's own permission settings |
| Projects and worktree management | a role's `workspace` command |
| Usage-limit pauses, wake budgets, pull request badges, summaries | nothing |
