# A delegate's parent and its Reply's recipients are set apart

> **Amended** by [ADR-0023](0023-one-create-command.md) (#830): `regent new` and `regent delegate` are now one command, `regent create` (`regent_create` for agents). The parent and Reply rules below stand for it. This ADR keeps the names of its time. Read them as:
>
> | Here              | Now                              |
> | ----------------- | -------------------------------- |
> | a delegate        | a create, or the Thread it makes |
> | `regent delegate` | `regent create`                  |
> | `regent_delegate` | `regent_create`                  |

> **Amended** by #852: a role may set the default parent, `parent = "creator"` (the default) or `"none"`, as it may set `reply`. It applies only when the create, and the batch's target, name no parent: naming one, even the creator itself, beats it, whatever `overridable` lists. The Daemon reads it from the role where the Thread would be created with no parent: the Project the create names, else the creator's. A Thread it leaves with no parent follows the rules below for `parent: null`. The role's words are a fixed set, never Thread names, so `none` is not the ambiguous keyword rejected below.

Regent does not tell its users how to structure their work: everything is configurable, with defaults that keep the common case short (#771). A delegate used to tie two things together. Its parent was where the child sat in the tree, whose limits it counted against, and also the one party that got its Reply. #761 added `parent: "human"` so an agent could send a child's Reply to the user, at the cost of giving the child no parent and putting a special word where a Thread name goes.

So a delegate sets them separately:

- **Parent**: the creator by default. A delegate may name any other live Thread, in any Project, or none (`parent: null` on `regent_delegate`, `--no-parent` on `regent delegate`). A batch's target may name its own, which beats the batch's (#773). A child with no parent that an agent created belongs to the agent's Project, or the one the delegate names, and counts against the agent's `max_live_children` and depth, under the agent's own Project's limits (#773). The user's own delegates stay uncounted.
- **Reply recipients**: `reply`, a set of any of `parent`, `creator`, and `human`, possibly empty. These are their own words, never Thread names. `parent` and `creator` that are no Thread mean the human. The default is `[parent]`, so the default delegate is unchanged, and a child with no parent replies to the human. A role may set its own `reply`; a delegate's or a target's own `reply` beats it, whatever the role's `overridable` lists, as does a delegate's parent.
- Every recipient gets the Reply: a Thread is woken with it, and the human gets an inbox item. A Thread that is no recipient gets only the started result: the open Request neither holds its turn nor wakes it. With no recipients, the outcome stays on the Request. Of an `all` batch, each recipient is woken once, with the endings it receives.
- The requester stays who the child answers to: its parent, else its creating agent, else the human. Any recipient, the requester, and the responder's creator may cancel the Request. ADR-0020 lets any agent do what the user can; this keeps cancel, which ends another Thread's work, to those the Request is about, as stop is kept to the stopping Thread's reach.

`human` is refused as a Thread name on create and rename, since `regent_send` already reads it as the user. Refusing `parent: "human"` then can never hit a real Thread; the refusal points at `reply: ["human"]`.

ADR-0020 also made identity attribution only. A shell with an agent's variables that cannot show which harness session it is in, such as pi without `PI_SESSION_FILE`, used to be refused outright. It now runs the command as the user's would, and the Daemon records it as `agent:unidentified`, never as `human`: as the actor of what it approves, sets, or archives, as the sender of its Messages, and as the creator of its Threads (#773).

## Considered Options

- **Keep `parent: "human"`** (#761): rejected. The human is no Thread, so it put a special word where a Thread name goes and left no way to send a Reply to both the creator and the parent.
- **A `none` keyword for no parent**: rejected. A Thread named `none` would be ambiguous with it. `null` and `--no-parent` cannot collide with a name.
- **Replies only to the parent, with the creator told by a separate Message**: rejected. It is a second delivery path for the same outcome, and the creator could not choose to be woken.
