# A Thread is live until it is archived

Regent had a settled state beside archive (#511, after t3code's): a live Thread marked done for now, which the default views left out and which did not count toward its parent's `max_live_children`. A delivery, an attach, or a typed prompt brought it back. #891 removes it, with its verbs, its Hook events, and the recipe that settled a worker once it replied.

A Thread is now **live** or **archived**. One that has replied stays in `regent list`, the Fleet, and the Claude band, and counts toward the limit, until someone archives it. An archived Thread refuses Messages until it is unarchived.

- **What is out of sight is put away.** A settled worker looked archived and was not: it held its name, its workspace, and its place in the tree, and any Message woke it. Archive is the one way out of the views, and it says what it stops.
- **A full parent archives.** The refusal at `max_live_children` names its live children, and how to archive the finished ones.
- **Policy stays in Hooks** (ADR-0013). A `post-request-end` Hook can run `regent archive --if-idle` for a role whose Threads are done once they reply.
- **Old databases upgrade.** Migration 55 drops the settled time, so each settled Thread that is not archived becomes an ordinary live one. Its `thread.settled` and `thread.unsettled` events stay as history, which nothing reads any more.
- **Rollback needs a copy.** The settled times and any queued unsettle are gone for good, and an older build refuses an upgraded database, with `--downgrade` too. Going back means restoring a copy of the database made before the upgrade, without what happened since.

"Settled" now says only that a sent delivery's fate is known (ADR-0017).

## Considered Options

- **Keep the state and stop settling by default**: rejected. Every view, limit, and wake path would still have to answer for it.
- **Archive the settled Threads in the migration**: rejected. Archive fails a Thread's Messages and Requests and can remove its workspace, which nobody asked for.
