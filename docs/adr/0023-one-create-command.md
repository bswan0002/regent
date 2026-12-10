# One create command, with every knob a role default

Amends ADR-0021. Regent had two ways to make a Thread (#830). `regent new` made a Thread for the user, idle or with a first Message, with no parent, and could attach it. `regent delegate` and `regent_delegate` made a child under its creator and sent it a Request, and could not attach it. A role that wanted an attached child of an agent, such as a griller or an advisor, needed both, or a script that called one and then the other.

So they are one engine command, `thread.create`; one CLI command, `regent create`; and one agent tool, `regent_create`. The old names are removed, with no alias. Every knob has a role default and a per-call override:

- **Parent**: the creator by default, also from an agent's shell. `--parent` or `parent` names another Thread; `--no-parent` or `parent: null` names none. ADR-0021's rules for the parent stand.
- **Reply**: the role's `reply`, else `[parent]`. A Thread with no parent replies to the human's inbox, attached or not. ADR-0021's rules for the recipients stand.
- **Attach**: the role's new `attach` field, false by default. The call may set or clear it, and a role may list it in `overridable`. `--here`, `--layout`, and `--rex-block` keep their meaning and limits. `--here` and `--layout` follow the attach, the call's or the role's: without `--attach` they need a role that attaches, and `--no-attach` refuses them (#833).
- **First input**: optional. A task is always a Request, so the requester, the Reply, the `post-request-end` hooks, and cancel work the same however the Thread was made. With no task, the Thread is created idle and runs a turn on the first Message anyone sends it. A Request with no recipients does not tell the child about a Reply.
- **Batch** and **wake**: as before. Each target of a batch needs a task.
- **Role**: the call's, else the project's `default_role`, else `general`. The user's bare create now uses `default_role` too.

A Thread created to be attached is born in its TUI. Its Request is held, not sent, until the attach is recorded, and the attach releases it. When the Thread's isolated workspace is still being made, the workspace's readiness sends nothing while an attach waits for it; the attach, once it resumes, releases the Request. Each release is the Request's one send effect, so a second release does nothing.

## Edge cases

- If the attach that follows the create never comes, the Request stays held until `regent attach` runs on the Thread.
- A harness whose TUI takes over a session but cannot start one (handoff style with no `newSessionRef`) refuses `attach` at create, before anything is made. No built-in harness is one: claude and pi start their sessions in the TUI, and codex and opencode share theirs.
- If the workspace becomes ready in the moment between the create and the recorded attach, it sends nothing: the Request records that its create attaches next (#833), so only the attach sends it.

## Considered Options

- **Keep t3code's split.** t3code has `delegate_task`, which starts a child with only a task, and `create_threads`, which creates top-level threads that are "not delegation" (`apps/server/src/mcp/toolkits/orchestrator/tools.ts`, handled in `OrchestratorMcpService.ts`). Rejected: regent deviates on purpose. The split hard-wires two shapes, where each knob is independent. Regent is composable primitives, configured by roles; one command whose knobs a role sets lets a user build the griller or the advisor in config, not in a second command.
- **Keep `regent new` and add `--attach` to `regent delegate`.** Rejected: two commands that differ only in defaults leave the user to learn which defaults each has, and agents to pick between tools.
- **A first Message, not a Request, for a task.** Rejected: a Message carries no Reply, so the creator could not be woken by the outcome, and an attached Thread's first turn would end with nothing to answer.
- **Name it `spawn` or `start`.** Rejected: `create` is the engine command's name already, and `start` reads as starting a Thread that exists.
