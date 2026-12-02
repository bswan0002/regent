# Lifecycle Hooks, not built-in policies

regent runs Hooks: commands from Ben's own config that get a JSON account of an event on stdin. Background `post-` Hooks follow a Thread's creation, Attach, Detach, archive, the end of a Request it serves, a new Attention item, and its Parent's Attach and Detach. One blocking Hook, `pre-start`, runs before a Thread's first delivery and so before its birth. Policies such as "a reviewer follows its Parent's Mode" or "archive the advisor when I close it" are recipes built from Hooks and regent's verbs, not regent features. This carries ADR-0013's principle from placing panes to deciding when they open. t3code has no user lifecycle hooks. The pattern follows Worktrunk (blocking `pre-` and background `post-` hooks, and user and project config layers) and Claude Code (JSON on stdin).

Four rules make Hooks safe to compose:

- **A Hook is its own principal.** Its `regent` calls speak as `hook:<name>`. It may Attach, Detach, archive, send, Delegate, and stop, but never answer an Approval or a Question or reset a Wake budget. Its Messages spend Wake budget, and its Attaches are never Ben's.
- **Causation depth.** Each command a Hook dispatches carries the depth of the event that ran the Hook, plus one. Past depth 8, Hooks stop and an Attention item names the chain.
- **At least once, so the verbs are idempotent.** `post-` Hooks run from the outbox after their event commits, so a crash can replay one. `detach` of a Headless Thread does nothing. `attach --no-focus` never takes focus, even when the Thread is already Attached. `archive --if-idle` does nothing when work is outstanding. A Hook's or an agent's `detach` never closes a TUI Ben opened or typed in, unless a Hook passes `--force`.
- **`pre-start` cannot veto.** On failure or timeout the Thread continues normally and an Attention item is raised. An Attach it makes on the unborn Thread births the Thread in its visible TUI. This is the reason it exists: a hidden birth holds the Lease for the whole first turn, and a `post-create` Attach would be refused until the turn ended.

## Amendment: the first turn is Headless, not hidden (ticket #208)

A Thread's first turn now runs Headless (ADR-0007's #208 amendment), not in a hidden TUI. `pre-start` keeps its reason: a `post-create` Attach would cut the Headless first turn off and resume it in the TUI, after the Agent SDK had already made the session's first request. An Attach from `pre-start` births the Thread in its visible TUI, so that TUI makes the first request.

## Considered Options

- **Built-in Following and `on_detach` Role fields** (the first form of spec #156, and an ADR-0014 now deleted): dropped. They covered two policies and only those two. Hooks cover both plus `notify_command`, which becomes `post-attention`, and workflows nobody has named yet. The built-in's advantage, birth in the visible TUI, is kept by `pre-start`.
- **Hooks run as Ben**: rejected. They would refill the Wake budgets they spend, make every Attach they open look like Ben's, and reach Ben-only commands from events agents trigger.
- **An `attach` option on Delegate**: rejected. `pre-start` covers it with one mechanism, and an agent-facing attach option is the MCP attach the spec rules out.
- **Hooks defined by a repository (`.regent.toml`)**: rejected for now, as ADR-0011 rejects repo-defined commands. Agents write to repositories, so a repo Hook would let an agent run code outside its Permission mode. If shared repo Hooks are wanted later, follow Worktrunk: approve each Hook by a hash of its command, ask again when it changes, ask through an Attention item rather than a prompt, and run nothing unapproved.
