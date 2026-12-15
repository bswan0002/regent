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

## Siblings have an order

Siblings were shown in the order they were created. The user may want another, and every client must show the same one, so the Daemon keeps it: `regent set --before` and `--after` place a Thread beside a sibling. The migration numbers every Thread in creation order, and a new or moved Thread goes last. An order changes nothing else, so no parent gets a notice and the TUI asks nothing first.

In the TUI, a drag or the keys place a Thread. A change of parent changes whose stop and archive reach the Thread, so the TUI asks first and lists them. An old parent that is still above the new one still reaches it. The client sends the parent it showed, and the Daemon refuses when that has changed, or when the sibling has left.

A row is one cell high, so it has no top and bottom edge to drop on. A drag therefore has two modes, not two parts of a row (#938). It starts as a reorder among the Thread's siblings, and the whole row means the same place: going up, before the sibling the row is in or below; going down, after it. Every row above the first sibling means first, and every row below the last one's subtree means last, so both ends are wide targets. Tab switches to reparent: the whole row means inside it, last, and a project's heading or the space under the tree means its root. Tab switches back without moving the pointer, and each drag starts as a reorder. OpenCode reorders session tabs by drag, and t3code its projects, but neither drags in a tree.

## Considered Options

- **Fractional positions, or an order list on the parent**: rejected. Siblings trade the positions they have, so nothing needs renumbering, and the project root needs no row of its own.
- **The upper or lower neighbour by the pointer's side of the row**: rejected. A terminal reports the pointer by cell.
- **The name means inside, the rest of the row beside** (#920, #925): replaced. A drop on a name nested the Thread when the user meant to reorder, and the targets beside a short name were narrow.
- **Order kept in each client**: rejected. `regent list`, agents, and a second TUI would disagree.

- **A `regent move` command**: rejected. The parent is one more field of the Thread, with the same flags as `regent create`.
- **Move open Requests to the new parent**: rejected. The old parent may be mid-task on the answer, and the new one would be woken by a Reply to a Request it never saw.
- **Unarchive with no parent by itself when the parent is archived**: rejected. It would silently change the tree; the refusal names the flag instead.
