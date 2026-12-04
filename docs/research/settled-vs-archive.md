# Settled versus archive: how Regent should treat finished Threads

Written 2026-12-04 by a research agent for Ben's review. t3code was read at commit `73c1866`; unprefixed `path:line` citations are relative to the t3code repo root. Worktrunk was read at `00913fa` (`worktrunk:` prefix). `regent:` citations are relative to this repo at `4dab641`. Ben's live Daemon state was read, never written, to explain `skills-fork`.

## Summary

t3code separates "done for now" from "put away". **Settle** is the everyday verb: it moves a thread to a Settled shelf, stops nothing that matters, keeps the worktree, and any new message reverses it. Settling also happens automatically, when a linked PR merges or closes, after 7 days idle, and for every delegated subagent once its work is done. **Archive** is rarer: it removes the thread from the sidebar and search and refuses messages. Worktree removal belongs to neither verb. A separate cleanup pass, off by default, does it, with rules such as "settled for N days" and "PR merged".

Regent has only archive. It does both jobs at once: it hides the Thread, fails its inbox, ends its Requests, frees its name, and removes its workspace. Every finished worker therefore needs a step that can fail, that refuses attached Threads, and that cannot be undone.

**Recommendation:** add a **settled** state beside archive. Settling is reversible and cheap. Anyone may settle a Thread while it is attached. It never touches the workspace. Any waking Message unsettles it. The surfaces (`regent list`, `regent tui`, the Claude band) hide settled Threads by default, the way t3code's sidebar puts them on a shelf. Keep archive as the final step after a merge. Fix its workspace cleanup so that a squash merge or a deleted branch no longer strands it. Automatic settling stays a recipe built from Hooks: a worker Role's `post-request-end` Hook runs `regent settle --if-idle`. Regent adds the verb, the Hook events, and the filters, not a policy (ADR-0013, ADR-0015).

## 1. How t3code settles

### What "settled" is

A thread carries `settledOverride: null | "settled" | "active"`, `settledAt`, and `unsettledAt` (`packages/contracts/src/orchestrationV2.ts:581-588`). `"settled"` means the thread is on the Settled shelf. `"active"` means the user un-settled it by hand. That value pins the thread active and suppresses automatic settling until real activity clears the override (`apps/web/src/hooks/useThreadActions.ts:747-765`; the candidate check skips any thread with a non-null override, `apps/server/src/orchestration-v2/ThreadSettlementService.ts:188`). `null` means automatic rules apply.

Settled is a placement, not an execution state. The same word appears in `isLatestRunSettled` (`apps/web/src/session-logic.ts:202-216`), which means only that the latest run has finished. That function is unrelated to thread settlement. The web app's `settleAndAdvance.ts` is a 19-line registry. The sidebar registers its handler there, so the chat view's settle shortcut can reach it (`apps/web/src/settleAndAdvance.ts:1-19`). Its test only checks that a remounted sidebar keeps the newer handler (`apps/web/src/settleAndAdvance.test.ts:12-23`).

### What can be settled, and what settling does

A manual `thread.settle` is refused when the thread waits on an approval or a non-message question, is running, has a queued user message, or has background work that settling would end (`apps/server/src/orchestration-v2/Orchestrator.ts:4803-4887`). Otherwise it cancels pending user-input requests and queued automatic runs (`Orchestrator.ts:4889-4913`). It sets `settledOverride: "settled"` and `settledAt`, clears pins and snoozes, and stops PR watches (`Orchestrator.ts:5207-5231`). It detaches the thread's provider sessions with the reason "Thread settled." (`Orchestrator.ts:5995-6062`). After commit, the settlement service closes the thread's idle terminals and those marked `stopOnSettle` (`ThreadSettlementService.ts:880-887`; `apps/server/src/terminal/Manager.ts:4260-4275`). If the thread has a worktree, the service then runs the project's `runOnSettle` script there. It runs these scripts one at a time across the server. It skips child threads that share their parent's worktree (`ThreadSettlementService.ts:797-878`). Settling never removes the worktree or the branch.

### What triggers it

- **By hand:** the menu, a keyboard shortcut (`apps/web/src/components/chat/useThreadLifecycle.tsx:713-724`), dragging between sidebar sections (`apps/web/src/components/Sidebar.logic.ts:315-325`), or a multi-select (`apps/web/src/components/Sidebar.tsx:1736-1743`).
- **A linked PR merges or closes:** this rule is on by default (`sidebarAutoSettleOnMerge` defaults to `true`, `packages/contracts/src/settings.ts:1568`). It applies only when the merge or close came after the thread was created or last resumed by a message (`ThreadSettlementService.ts:161-182`). An open linked PR blocks it (`ThreadSettlementService.ts:246-253`).
- **Inactivity:** the default is 7 days (`settings.ts:107`, `1526-1528`). An option keeps threads that have a PR (`sidebarAutoSettleKeepPullRequests`, default `false`, `settings.ts:1565-1567`; applied at `ThreadSettlementService.ts:276`).
- **A delegated subagent's work is done.** This rule ignores the settings. The candidate query returns a subagent once its parent is done, or once its own run ended and the parent holds its result (`ThreadSettlementService.ts:386-408`).

Automatic settling skips a thread that is archived, overridden, pinned, opted out, waiting on a request or a guest, running, holding awaited background work or a PR watch, about to start a queued turn, or snoozed (`ThreadSettlementService.ts:184-201`). The dispatch rechecks live state, so a thread that changed since the sweep stays active (`Orchestrator.ts:16524-16569`). Sweeps run every minute, on PR merge events, on settings changes, and on each thread event that can end work (`ThreadSettlementService.ts:901-986`).

### What the UI shows

The sidebar has Pinned, Active, Working, Snoozed, and Settled sections (`Sidebar.logic.ts:205-217`). Settled threads leave the inbox ordering (`packages/client-runtime/src/state/threadInbox.ts:242-247`). Older settled threads load 25 at a time behind "Show more" (`packages/client-runtime/src/state/olderSettledThreads.ts:25-26`). They stay searchable. The user guide summarizes the three verbs (`docs/user/thread-sidebar.md:42-58`):

| Action  | Effect (quoted from the guide)                                                                                                               |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Settle  | "Moves to Settled; stays searchable; any new message reactivates it. Closes idle terminals."                                                 |
| Snooze  | "Hides until wake time (thread keeps working in the background)."                                                                            |
| Archive | "Leaves sidebar and search; lives in Settings → Archive. Refuses new messages (including from agents and scheduled tasks) until unarchived." |

### Reversibility

Settling is fully reversible:

- **A message:** any message to a settled thread clears the override and emits `thread.unsettled` before the run starts (`Orchestrator.ts:7669-7690`).
- **By hand:** an explicit un-settle sets the `"active"` override (`Orchestrator.ts:5232-5245`).
- **A pin:** pinning promotes a settled thread back to active (`Orchestrator.ts:5274-5290`).
- **Undo:** settling, archiving, and snoozing show a 5-second Undo toast (`docs/user/thread-sidebar.md:29`).

### How the user moves on ("advance")

`attemptSettle` plans the navigation before it settles. The next thread is the first one after the current thread, in sidebar order and wrapping around, that is neither settled, snoozed, nor being settled in the same batch. If none qualifies, the user gets a new thread draft in the same project (`Sidebar.tsx:1669-1690`). The app navigates only if the settle succeeded and the user is still on that thread (`Sidebar.tsx:1693-1733`; `Sidebar.logic.ts:63-77`). When no sidebar is mounted, the shortcut settles the thread in place (`useThreadLifecycle.tsx:720-723`).

### Worktree and branch

Neither settle nor archive removes a worktree. Removal is a separate **storage cleanup** pass, off by default. Every rule is null or `false` until the user enables it (`settings.ts:1395-1410`). It runs on startup, on settings changes, and hourly (`docs/user/project-settings.md:38-46`). Its rules are inactive days, days since settlement, merged PR, unchanged branch, and deleted thread (`apps/server/src/storageCleanup.ts:128-133`, `1486-1529`).

- **What it removes:** a worktree only when its threads are idle. It skips shared worktrees, open terminals, and pending settle scripts (`storageCleanup.ts:1464-1484`). A squash or rebase merge counts as merged when the merged PR names this worktree's exact head commit (`storageCleanup.ts:298-318`).
- **What it keeps:** the branch (`storageCleanup.ts:770`) and the thread's stored branch and path (`storageCleanup.ts:1946`). The next turn recreates the checkout (`apps/server/src/orchestration-v2/ProviderTurnStartService.ts:963`).
- **Deleting a thread:** this can remove its worktree when no other thread uses it, after a confirmation or under `worktreeOnDelete` (`apps/web/src/worktreeCleanup.ts:5-30`; `useThreadActions.ts:538-610`).

### Archive and delete in t3code

- **Archive:** refused while delegated tasks run (`Orchestrator.ts:4711-4722`). On an archived thread, t3code refuses settle, pin, snooze, and PR sync (`Orchestrator.ts:4730-4750`). Archiving detaches sessions, revokes MCP credentials, and cleans up terminals (`Orchestrator.ts:6003-6075`). Side chats follow their parent (`Orchestrator.ts:16636-16666`). Archive is reversible by unarchive (`useThreadActions.ts:418-471`).
- **Delete:** removes the thread and its side chats (`Orchestrator.ts:16571-16635`).
- **The user guide's advice:** settle a thread that a scheduled task targets, rather than archive it (`docs/user/thread-sidebar.md:50`).

## 2. How Regent archives today

- **Command:** `regent archive <thread>` archives the Thread and every live descendant in one transaction, children first (`regent:src/threads/ThreadsModule.ts:1506-1590`). It refuses when any of those Threads is attached: "Close its TUI, then archive it." (`ThreadsModule.ts:1547-1558`).
- **`--if-idle`:** archives only when every Thread in the subtree is idle and unattached, with an empty inbox and no open Requests in either direction. Otherwise it changes nothing and exits 2 (`ThreadsModule.ts:1030-1060`; `regent:src/cli/threads.ts:739-806`). The idle check covers turn state, approvals, the inbox, incoming and outgoing Requests, and attachment.
- **Effects per Thread** (`ThreadsModule.ts:967-1028`): cancel deliveries and fail the inbox; stop the process; end open Requests as failed; resolve the attention items the Thread caused; ask for its workspace's cleanup. The Thread record stays, `regent show <id>` still reads it, and its name is freed (`threads.ts:788`). Regent has no unarchive.
- **Workspace cleanup** (`regent:src/workspaces/workspaces.ts:154-170`; `regent:src/workspaces/WorkspacesModule.ts:198-263`):
  - On archive, the cleanup removes a workspace only when it is clean and its branch is merged or pushed. Otherwise it keeps the workspace and raises a `workspace-kept` attention item whose hint names `regent workspace rm` (`WorkspacesModule.ts:360-370`).
  - "Merged" means the branch tip is an ancestor of a merge target. "Pushed" means a remote-tracking ref contains the tip. A missing local branch counts as both (`regent:src/workspaces/providers.ts:396-476`).
  - The branch is deleted only when merged or forced (`WorkspacesModule.ts:259`).
  - `regent workspace rm` refuses a live Thread (`WorkspacesModule.ts:323`).
- **Where archived Threads go:**
  - `fleetOf`, which `regent list`, `regent_threads`, and the fleet stream all read, leaves archived Threads out. The exception is an archived Thread with an open attention item: "what waits on the user stays in sight" (`ThreadsModule.ts:624-648`).
  - `regent list` prints `archived` in the MODE column (`threads.ts:516`).
  - `regent tui` follows the fleet with `archived` off until the `a` key toggles it (`regent:src/tui/App.ts:189`, `201-209`, `277`). It dims archived rows and shows `archived` as their mode (`App.ts:138`, `399`, `456`).
  - The Claude band runs `regent list --watch --json --descendants-of` without `--archived` (`regent:plugins/regent/hooks/band.tsx:11`, `126`). Its `Listed` type does not read `archivedAt` (`band.tsx:24-32`), so an archived descendant that holds an attention item shows there as if it were live.
- **Other consumers of archive:**
  - The live-children limit tells a delegating agent to "Archive finished children to make room" (`ThreadsModule.ts:1317`).
  - ADR-0015 offers "archive the advisor when I close it" as a Hook recipe. The example `archive-when-closed.sh` runs `regent archive --if-idle` from `post-detach` (`regent:docs/user/examples/hooks/archive-when-closed.sh`).
- **Headless processes:** an idle headless process stops after `headless_idle_timeout_seconds`, 120 by default, anyway (`regent:src/headless/Supervisor.ts:1-4`, `217-222`; `regent:src/config/Config.ts:122`). Archiving is therefore not needed to free a process.

### Why `skills-fork` still showed in `regent tui` as archived

Ben's live Daemon state, read only, shows the following. `regent/skills-fork` was archived at 17:56:43 UTC. Its cleanup ran and failed at the same second:

> Could not remove /Users/benswanson/wt/regent.regent-skills-fork: The wt preset's remove command exited with code 1: ✗ Branch regent/skills-fork exists only on remote (origin/regent/skills-fork)

These steps led to the failure:

1. The local branch `regent/skills-fork` had already been deleted, as `gh pr merge --delete-branch` does.
2. `inspectWorkspace` treats a missing local branch as merged and pushed (`providers.ts:401`, `444`), so the cleanup went ahead.
3. The wt preset removes the workspace by branch name: `wt remove "$REGENT_WORKSPACE_BRANCH"` (`regent:src/workspaces/workspaceConfig.ts:28`). wt could not resolve that name to a local worktree and exited 1.
4. The workspace went to `kept`, and Regent raised a `workspace-kept` attention item.
5. `fleetOf` keeps an archived Thread that has an open attention item, so the TUI drew it as a dimmed `archived` row.

The item is still open now, although the directory has since gone. `regent workspace rm` would probably fail again: the `command` provider runs the remove command even when no checkout is left (`providers.ts:517-541`).

The other common way archive keeps a workspace is a squash merge followed by deleting the remote branch. A squash-merged tip is never an ancestor of `main`, so the cleanup relies on "pushed". Once the remote branch is deleted and `git fetch --prune` drops the tracking ref, the branch is neither merged nor pushed.

## 3. The gaps

### What t3code's model handles better

1. **Done for now is separate from gone.** Regent's one verb has to be safe to run on every finished worker and also final, and it cannot be both. In t3code, settling has no preconditions except "not working". Its only side effects are closing idle terminals and detaching idle sessions.
2. **Reversible by default.** A follow-up message revives a settled thread with its worktree intact. Regent's archive fails the inbox and frees the name, so a CI-fix follow-up after archive needs a new Thread.
3. **Workspace removal is decoupled from hiding.** The thread leaves view at once, and disk is reclaimed later by a pass that can wait for safety. Regent removes the workspace at the moment of archive and turns any failure into an attention item.
4. **Squash merges count as merged.** t3code matches the merged PR's head commit (`storageCleanup.ts:298-318`). Worktrunk simulates the merge with `git merge-tree` to find "integrated" branches (`worktrunk:src/git/mod.rs:179-209`). Regent checks only ancestry.
5. **Settling a delegated child is automatic.** Regent's lead must archive each worker by hand, or a Hook must.
6. **Advance.** Settling the thread you are looking at moves you to the next one that needs you.

### What Regent needs that t3code does not have

1. **Attached TUIs and Rex tabs.** A settled Thread may still be open in a tab. Settling must not require closing it (Ben's third complaint), and only Ben's own action should close a tab he typed in (ADR-0015).
2. **A Thread tree with Requests.** t3code hides subagents from its sidebar. Regent's tree is the only overview (`regent:src/tui/fleetModel.ts:1-9`). A settled child under a live parent needs a place in that tree. "Done" also has a structural signal in Regent: the Request a child served has ended.
3. **Agents address Threads by name.** A settled Thread must keep its name, so that a parent's follow-up reaches it. Only archive frees names.
4. **Headless Threads** have no terminals to close. Their process already stops on an idle timer, 120 seconds by default, so settling needs no process work.
5. **The Claude band** shows work in flight inside Claude Code. Settled descendants do not belong there, and neither do archived ones, which can leak in today.
6. **Several harnesses.** Settle must not depend on harness behaviour. Regent's own records decide it: turn state, inbox, Requests, approvals.
7. **Primitives, not workflows.** t3code builds its policies into the server: PR watching, inactivity timers, and the subagent rule. Regent keeps policy in Roles, Hooks, and skills (ADR-0013, ADR-0015). Regent does not know about PRs at all.

## 4. Recommended UX for Regent

### States

| State        | Meaning                                  | Name  | Messages                      | Workspace                  | Shown by default       |
| ------------ | ---------------------------------------- | ----- | ----------------------------- | -------------------------- | ---------------------- |
| **live**     | In play (today's non-archived Thread)    | held  | delivered                     | kept                       | yes                    |
| **settled**  | Done for now; nothing outstanding        | held  | a waking Message unsettles it | kept                       | no: shelf or count     |
| **archived** | Put away for good (unchanged in meaning) | freed | refused; inbox failed         | removed if safe, else kept | no: `a` / `--archived` |

`settled` is a flag on a live Thread (`settled_at`), not a third mode. A settled Thread can be headless or attached.

### `regent settle` and `regent unsettle`

- **`regent settle <thread> [--if-idle]`:**
  - Refuses (or, with `--if-idle`, changes nothing and exits 2) when the Thread is mid-turn, waits on an approval, has undelivered non-quiet Messages, or has open incoming or outgoing Requests. These are `busyWork`'s checks without "attached".
  - It does not cascade. Settling a parent leaves its children as they are, but a parent still waiting on a child fails the outgoing-Request check.
  - It stops nothing, fails nothing, frees nothing, and does not touch the workspace or the tab.
  - It emits `thread.settled` and runs `post-settle` Hooks.
  - Agents may settle their descendants, and Hooks may settle as their own principal, the same reach archive has today.
- **`regent unsettle <thread>`** clears the flag. Three other things clear it too:
  - Any delivery that **wakes** the Thread: a Message, Reply, or continuation, from anyone. This follows t3code's `dispatchMessage` (`Orchestrator.ts:7669-7690`). A quiet Message wakes nothing, so it unsettles nothing.
  - Ben's own **attach**. An agent's or Hook's attach does not, since only Ben's attach makes the TUI his.
  - Ben speaking in the attached TUI.

  Unsettling emits `thread.unsettled` and runs `post-unsettle` Hooks.

- **No tri-state override.** t3code needs `"active"` because a background sweep would re-settle what the user just un-settled. Regent has no sweep. Its automatic settle runs once, from an event (see Triggers), so a plain flag suffices.

### Triggers

| Trigger                                  | Becomes             | How                                                                                                                                                                                                                                           |
| ---------------------------------------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ben, by hand                             | settled             | `regent settle`, or `s` in `regent tui` (settle and advance).                                                                                                                                                                                 |
| A child's served Request ends            | settled             | **Recipe:** a `post-request-end` Hook in the worker Role runs `regent settle --if-idle "$id"`. Ship it as `docs/user/examples/hooks/settle-when-replied.sh` beside `archive-when-closed.sh`. The lead's follow-up Message revives the worker. |
| PR merged                                | archived            | **Recipe:** the lead's merge skill runs `gh pr merge` and then `regent archive <worker>`. That is today's flow, but with the cleanup fixes below it no longer strands. Regent stays unaware of PRs.                                           |
| Ben closes the tab of a finished advisor | settled or archived | **Recipe:** `post-detach` runs `regent settle --if-idle`. Use archive only where the Thread is disposable, as the existing example does.                                                                                                      |
| Inactivity                               | —                   | Not in the first version. See question 1 in Open questions.                                                                                                                                                                                   |

### What each surface shows

- **`regent list`** leaves settled Threads out by default and ends with one line: `3 settled Threads hidden; --settled lists them.` `--settled` includes them, with `settled` in the MODE column, as `archived` is shown today (`threads.ts:516`). `--archived` keeps its meaning.
- **`regent_threads`**, the agent tool, **includes** settled Threads and marks them settled. Agents need to message their settled children for follow-ups.
- **`regent tui`:**
  - A settled Thread under a live parent stays under that parent, folded into one dim line per parent, `▸ 4 settled`. Expanding the line lists the settled children.
  - A settled root goes to a `settled (N)` group at the bottom of its project, collapsed by default. This is t3code's Settled shelf (`olderSettledThreads.ts:25-26`), adapted to the tree.
  - A live child of a settled parent keeps the parent's row visible, dimmed, so the tree holds.
  - `s` settles the selected Thread and moves the selection to the next unsettled row in tree order, wrapping around. This follows `planForwardNavigation` (`Sidebar.tsx:1669-1690`). `u` unsettles. `a` still shows archived Threads.
  - An archived Thread that holds an attention item shows in the attention panel, with a row labelled `archived · workspace kept`, not a bare `archived`.
- **The Claude band** shows live descendants only and drops settled and archived ones, as Claude Code's own subagent list drops finished agents. `Listed` gains `archivedAt` and `settledAt`, or the band passes a filter flag, so the archived leak closes too.
- **Rex tabs:** settling never opens, closes, or focuses a tab. An attached settled Thread keeps its tab until Ben closes it. Closing the tab detaches the Thread as usual, and it stays settled.

### Worktree and branch

- **Settling** never touches the workspace. A settled worker may get a CI-fix follow-up, so it needs its checkout.
- **Archiving** removes the workspace as it does today, with these fixes:
  1. **Detect squash merges.** Count a branch as merged when merging it would not change the target's tree. This is Worktrunk's `git merge-tree` check (`worktrunk:src/git/mod.rs:204-209`), and it needs no PR API. The cleanup could also let `wt remove` decide, since wt already runs this check.
  2. **Remove by path once the branch is gone.** When the local branch no longer exists, remove the recorded checkout with `git worktree remove <path>` instead of running the preset's branch-named command. This is the `skills-fork` failure.
  3. **Skip the remove command when no checkout is left on disk.** Mark the workspace `removed` and resolve the item (`providers.ts:517-541`).
- **Branch deletion** stays as it is: delete only a merged branch, or any branch with `--force`. t3code never deletes branches on cleanup (`storageCleanup.ts:770`).
- **`post-settle` Hook:** it covers t3code's `runOnSettle` use, such as `cargo clean` to reclaim disk, as a Hook rather than a project setting.

### Reversibility

| From → to               | How                                                       | Loses                                                 |
| ----------------------- | --------------------------------------------------------- | ----------------------------------------------------- |
| live → settled          | `regent settle`, `s`, or a Hook                           | nothing                                               |
| settled → live          | a waking Message, Ben's attach, `regent unsettle`, or `u` | nothing                                               |
| live/settled → archived | `regent archive`                                          | inbox, open Requests, name, and the workspace if safe |
| archived → live         | not supported (unchanged)                                 | —                                                     |

### How it composes with Roles and Hooks

What Regent adds:

- The verbs `settle` and `unsettle`, with `--if-idle`.
- The Hook events `post-settle` and `post-unsettle`.
- The `--settled` filters and the `settledAt` field in `--json`.
- The TUI keys `s` and `u`.

Everything automatic stays a recipe in Ben's Roles and skills:

- Settle a worker when it replies.
- Archive it after a merge.
- Settle an advisor when its tab closes.

ADR-0015's rules carry over unchanged: Hook verbs are idempotent, and a Hook's own principal cannot close Ben's TUI.

### Decisions for Ben

1. **The name.** Recommendation: **settled**, to match t3code. GLOSSARY and ADR-0017 already say a delivery _settles_ (`regent:GLOSSARY.md:161`). Reword that entry so that Regent _resolves_ a sent delivery's outcome, and leave ADR-0017's title as history. Alternatives: `done` or `shelved`.
2. **Alongside archive, or instead of it?** Recommendation: **alongside**. Archive stays the final step, which frees the name and reclaims the workspace.
3. **Automatic settle on a Request's end: built in, or a recipe?** Recommendation: **a recipe** (`post-request-end` → `regent settle --if-idle`), in line with ADR-0015's `archive-when-closed`. The alternative is t3code's built-in rule, which settles every delegated child once its work is done (`ThreadSettlementService.ts:386-408`).
4. **Should anyone but Ben be able to archive an attached Thread?** Settle removes most of the need, but the merge skill still archives workers whose tabs are open. Recommendation: Ben's `regent archive` detaches an attached Thread (closing its tab, as `regent detach` does) and then archives it. An agent's or a Hook's archive still refuses unless it passes `--force`, which matches ADR-0015's detach rule.
5. **Do settled children count toward `max_live_children`?** Recommendation: **no**. Change the limit's message to "Settle or archive finished children" (`ThreadsModule.ts:1317`).
6. **Does Ben's attach unsettle?** Recommendation: **yes**. Peek does not.
7. **Where do settled Threads go in the TUI?** Recommendation: a folded `N settled` line under each live parent, and a `settled (N)` group per project for roots.
8. **Should an archived Thread with a kept workspace stay in the tree?** Recommendation: keep it visible until the attention item resolves, labelled `archived · workspace kept`. It should never appear in the band.

## 5. Open questions

1. **Inactivity settle.** t3code settles after 7 idle days. Regent has no timers outside the outbox, and a Hook cannot fire on "nothing happened". Is a Daemon setting such as `settle_after_idle_days` acceptable, or should it stay a manual `regent settle --idle-for 7d` that Ben runs when he wants?
2. **Settling from inside an attached TUI.** Should the adapter offer a `/regent:settle` that settles the Thread, closes its own tab, and focuses the next unsettled Thread? That would be the Rex counterpart of "advance". It needs Rex to say which tab to focus next.
3. **The `skills-fork` item today.** It will likely not clear through its hint. Once fix 3 lands, `regent workspace rm` should resolve it. Until then, Ben may need to resolve it by hand.
4. **A failed Request.** Should a worker whose Request failed settle like one that replied? The recipe can choose from the Hook's JSON. The default example should probably settle only on `replied`, so Ben sees failures in the tree.
5. **Unarchive.** t3code has it. Regent never has. With settle covering the reversible case, does Regent ever need it?
6. **Is the PR watcher a non-goal?** t3code's strongest automatic trigger is PR merge, and it needs a host poller. Regent's position, that the merge skill archives, holds only while every merge goes through an agent. Merges made in the GitHub UI leave workers live or settled until Ben archives them.
