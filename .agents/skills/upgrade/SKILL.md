---
name: upgrade
description: "Upgrade Ben's packaged regent to the latest main, restart the Daemon onto it, and run the live suite. Use when no worker Requests are open and either the merged batch changes packaged runtime behavior or Ben explicitly asks."
---

Workers land their own PRs, and a merge never touches Ben's running regent: his CLI, Daemon, and plugins run from a packaged install that changes only when you upgrade it (#555). You upgrade per batch, not per PR, and the live suite then checks the batch against the version that actually runs. An upgrade changes Ben's live install, so it is yours only under the live-install grant AGENTS.md names, and you log it as that grant asks.

`upgrade.sh` beside this file runs `regent upgrade` as Ben, clearing every `REGENT_*` variable except `REGENT_DAEMON_IDLE_SECONDS`. It installs the latest main and restarts the Daemon onto it without waiting for Threads to go idle. A turn the restart cuts off, yours included, resumes through continuation. The script then waits for the Daemon to report the build of the CLI on PATH.

## Steps

1. Check `regent_request` lists no open Requests of yours to workers. While one is open, end your turn: its Reply wakes you, and you come back here.

   Then decide whether the batch earns an upgrade. It does when it changes **packaged runtime behavior** (what Ben's installed CLI, Daemon, or plugins do) or when Ben explicitly asked for one: go on to step 2. Otherwise, as for a batch of only docs, research, agent guidance, tests, CI, or development tooling, you are done here, with no install, restart, or live suite. Judge by effect, not by path; when the effect is unclear, read the merged diff.

2. Note the build running now, from `regent daemon status`, for the review log.

3. Run `upgrade.sh` from this skill's directory in the foreground, with a Bash timeout of 600000. If the restart cut your turn off before the script printed its result, run `upgrade.sh --check` instead: it confirms the Daemon runs the CLI's build without upgrading again.

4. On exit 1 (`regent upgrade` failed) or 2 (the Daemon doesn't report the new build), send Ben the script's output and what `regent doctor` reports once, with `regent_send` to "human", and stop here.

5. On exit 0, confirm `regent doctor` reports the live install at the new commit and nothing loading from elsewhere. Then add the upgrade to the open review log (`gh issue list --search "Review log in:title"`): the old and new builds, and that `regent upgrade <old commit>` undoes it.

6. In `~/Dev/regent`, check out `main`, run `git pull --ff-only` and `vp i`, then run `vp run test:live` with `run_in_background`, so Ben can reach you while it runs. Rerun each failure on a quiet machine before calling it real. A real failure becomes a ticket for a worker: fix forward.
