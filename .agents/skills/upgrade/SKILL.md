---
name: upgrade
description: "Move the owner's running Regent to the latest main and verify it there. For the lead alone, when a merged batch changes what the installed Regent does and no worker Requests are open, or when the owner asks."
---

A merge changes nothing that runs. The CLI on the owner's PATH, the daemon and Claude Code's plugin all come from the managed install, which only `regent upgrade` moves. Upgrade once for a batch, not for each pull request. Any other agent puts what should change in its Reply and leaves the install to the lead.

1. **Decide.** Go on when the owner asked, or when both hold:
   - `regent requests` shows no open Request of yours to a worker. While one is open, end your turn: its Reply wakes you.
   - The batch on `main` changes **runtime behavior**: the program, an adapter, the plugin, or what agents read. Judge by effect, from the merged diff. For docs, tests, CI and development tools you are done here.

2. **Upgrade.** Run `regent upgrade`, with a timeout of 10 minutes. Running turns survive the restart. If it exits nonzero, the new build may be current or the one before: send the owner its output with what `regent --version`, `regent daemon status` and `regent doctor` say, and stop.

3. **Check one build.** `regent --version` and `regent daemon status` name the same new commit, and `regent doctor` says `ok` for `install` and `claude-plugin`. For a stale plugin, run the command that doctor prints. It is the one change to the owner's Claude settings that this skill allows, because an old plugin cannot talk to the new daemon. Record it as below.

4. **Verify the installed program**, from a checkout of the same commit:

   ```sh
   REGENT_TEST_BINARY=$(readlink -f "$(command -v regent)") python3 tests/live.py claude pi codex opencode --tools --attach
   ```

   This runs the real harnesses in scratch homes with a scripted **loopback model**. It costs nothing, and it says nothing about how a model behaves.

   Then have an **actual model** take one turn on the live install, through each harness whose driver or agent-facing text the batch changed, or Claude Code if none did. `new` refuses a name that is taken, and then nothing else runs:

   ```sh
   check=upgrade-check-$(git rev-parse --short HEAD)
   regent new "$check" -H claude -m haiku && {
     regent send "$check" "Use your Regent tools to list the Threads, then reply with your own Thread's name." --wait
     regent archive "$check" --if-idle
   }
   ```

   Run a failure again on a quiet machine before you call it real. A real one becomes a ticket for a worker: fix forward.

5. **Report** the build and, separately, what ran on the loopback model and what ran on an actual model. Name what you skipped.

A routine upgrade needs no log entry and no rollback plan: `regent upgrade COMMIT` returns to an installed build. Record only an exceptional change to the owner's settings, such as Claude Code's marketplace or managed settings, with the old value, in the open review log (`gh issue list --search "Review log in:title"`).
