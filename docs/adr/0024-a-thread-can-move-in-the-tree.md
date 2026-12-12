# A Thread can move in the tree

A Thread's parent was fixed when it was created. So replacing a lead meant keeping the old one until every child was done, because archiving or stopping a Thread does the same to every Thread below it, and a child archived with its lead could come back only with it (#850).

`regent set --parent <thread>` and `--no-parent` move a live Thread. `regent unarchive` takes the same flags, so a child can come back while its old parent stays archived. t3code has no counterpart: it fixes a thread's parent when it is created.

- **The subtree moves.** The Threads below the Thread stay below it. Nothing is stopped, closed, or re-sent.
- **No cycles.** A Thread cannot move under itself or a Thread below it. A parent must be live, so no live Thread ever sits below an archived one.
- **One project.** The new parent must be in the Thread's own project. A child belongs to its parent's project, and a move to another would have to change the Thread's name, roles, and workspace provider too.
- **Open Requests keep their recipients.** The set was fixed when the Request was sent (ADR-0021), and that Thread still waits for it. A question `regent_ask` sends after the move goes to the new parent. A headless process already running keeps the routing of its harness's own question tool until it restarts.
- **Limits are a create's.** An agent's or a hook's move must fit the new parent's `max_child_depth`, measured at the deepest Thread that moves, and its `max_live_children`. The user's move is not limited, nor is one from an agent's shell that cannot show its Thread, which runs as the user's would (ADR-0021). Moving to no parent is never refused.
- **Both parents hear of it**, whoever made the move, in a quiet notice with their next turn. The parent that made the move gets none. The moved Thread gets none: Regent routes its questions.
- **The workspace stays.** A shared child keeps working in its old parent's isolated workspace. Regent does not remove that workspace while a live Thread works in it: archiving the old parent keeps it, and `regent workspace rm` refuses, even with `--force`. A child whose shared workspace is already gone needs its owner back first, which makes it again; the owner can then be archived once more.

## Considered Options

- **A `regent move` command**: rejected. The parent is one more field of the Thread, with the same flags as `regent create`.
- **Move open Requests to the new parent**: rejected. The old parent may be mid-task on the answer, and the new one would be woken by a Reply to a Request it never saw.
- **Unarchive with no parent by itself when the parent is archived**: rejected. It would silently change the tree; the refusal names the flag instead.
