# Parity audit

An independent check of `docs/parity.md` at `eaf2e7f8` against `main` at `83eeed60`. It covers main's user docs, command flags, examples, source and test titles. `docs/parity.md` stays the ledger; this file only says where its evidence falls short.

How each finding was checked:

- **Run**: seen with a built `regent`, a scratch `HOME`, `REGENT_HOME` and `REGENT_CONFIG_DIR`, and no real harness.
- **Read**: found in the code of both versions, not exercised.

Not run here: `scripts/check.sh`, `blood test`, `tests/e2e.sh`, `tests/live.py`, any real harness, and Rex. Every e2e test the ledger names exists, and the 24 `blood test -k` filters it gives each match a test. That shows the tests exist, not that they pass.

## Ticked rows with a gap

| # | Row | Checked | Gap | Main | Where in Blood |
| --- | --- | --- | --- | --- | --- |
| 1 | P1, P2, M8, M13, H8 | Run | Editing `max_live_children`, `wake_budget` or the idle timeout does not reach an existing Thread. After setting 1, 3 and 7 s, Threads kept 8, 20 and 120 s. | Reads them live | Copied at create, `src/create.blood:254`; read in `src/tree.blood:36`, `src/inbox.blood:739` |
| 2 | M13, P2 | Run | `--no-parent` escapes the child limit. With a limit of 1, one agent made three parentless Threads and a child. | Counts them against the creator (#771) | `validate_parent` returns early in `src/tree.blood` |
| 3 | P8 | Run | A project's `layout = "layouts/mine.sh"` resolves in the config directory. | Resolves at the project root; only `[layouts]` uses the config directory | `resolve_layout` in `src/layout.blood` |
| 4 | P2, H10 | Run | A create that overrides the role's harness drops the role's `[launch] env`. | Keeps env; drops only args after a harness change | `refresh_role` in `src/role.blood` |
| 5 | P2, H10 | Run | Editing a role's launch args and then using `set` changes the args of an existing Thread. | Keeps the args from create; env and instructions follow the role | Same function |
| 6 | P13, M5, M14 | Run | Every error exits 2, such as an unknown Thread. A hook that tolerates 2 (`\|\| [ $? -eq 2 ]`), as main's examples do, now hides real failures. | 2 only for busy, a kept TUI or a wait timeout; 1 for errors | Command error path |
| 7 | P1, P5, P11, D6 | Run | An agent is refused `project add`, `project rename`, `workspace rm`, `doctor`, `daemon restart` and `seen`. Read only: `init`, `history --native` and `create --workspace`. | Agents may do what the human can (ADR-0020). Some of these are refused to hooks only | `src/projects.blood:165`, `src/workspaces.blood:482`, `src/doctor.blood:39`, `src/control.blood:77`, `src/commands.blood:257`, `src/create.blood:273` |
| 8 | P1 | Run | A Thread made in a git worktree of a declared repository, where Regent did not make the worktree, gets no project. | Finds the project, and refuses a shared Thread there (#756) | `scope_at` in `src/projects.blood` |
| 9 | P1, P5 | Run | `project rm` succeeds while a kept, dirty workspace needs the project. `workspace rm --force` then fails with "no project", so the checkout and its Inbox item are stuck. | Refuses until the workspace is gone | `project rm` checks only live Threads |
| 10 | P1, M1 | Run | A Thread name with `/`, such as `feat/x`, is refused. | Allowed (#750) | Name check |
| 11 | P2 | Run | A role with both `effort` and pi `--thinking` in its args is accepted. | Refused at create | Role validation |
| 12 | P2 | Run | `regent roles` text shows where each field came from but not its value. The write-a-role guide relies on the value. | Shows both | Roles text output |
| 13 | M10, M11 | Read | There is no `approval-expired` item. When a harness dies with a call waiting, the turn is queued again. | Raises the item and waits to be spoken to | `src/attention.blood`, `src/inbox.blood` |
| 14 | T4 | Read | `y` and `Y` in the Inbox allow a call whose details may be clipped to two lines, or not drawn below 8 rows. | Offers them only when the whole call is loaded and fits; otherwise points to Chat | `row_key` in `src/fleet_menu.blood:132`, `details` in `src/fleet_draw.blood` |
| 15 | T4 | Read | An item is marked seen as soon as a frame shows it selected, so moving past it marks it. | Waits until the selection rests | `presented` in `src/fleet.blood:133` |
| 16 | T1 | Read | No Rex Program Status. Nothing in the tree writes OSC 7501. | Reports open attention to Rex's tab, sidebar and notifications (`src/tui/programStatus.ts`) | Absent |
| 17 | T1 | Read | Missing from the Fleet: the side pane at 120 columns or more, branch and whole PR URL in details, a wait's age and timeout, the approval tally, attention from children under a folded Thread, the attaching and cut-off marks, and hover. | Has them | `src/fleet_draw.blood`, `src/fleet_rows.blood` |
| 18 | P7 | Read | Hooks are refused `rename` and `unarchive`, and allowed `cancel` on a wait. | The reverse of each | `guard_hook` in `src/hooks.blood:130` |
| 19 | P8, P11 | Read | Only `doctor` checks the Rex version. | Also refuses an attach when Rex is too old (#755) | `src/doctor.blood:298` |

Gaps 3 and 19 are fixed on this branch, with tests in `tests/layouts.py` and `src/rex.blood`. The table describes `eaf2e7f8`.

Gaps 1, 2, 9, 13 and 14 matter most: they change what is allowed to run, or leave the user with no way forward.

## Open rows

| Row | Checked | Missing |
| --- | --- | --- |
| H1, M11 | Read | Claude's `AskUserQuestion` and `ExitPlanMode` have no handling. `canUseTool` in `adapters/claude.mjs:59` raises each as an approval, and allowing a question returns the input with no answer. Main denies both: a child is told to use `regent_ask`; otherwise a `dialog-cancelled` item carries the question or plan. An MCP elicitation is cancelled silently (`adapters/claude.mjs:192`). |
| H2, M11 | Read | An extension dialog is cancelled with only an activity line (`src/pi.blood:140`), and no Inbox item. |
| H3, M11 | Read | `requestUserInput` gets empty answers and an activity line (`src/codex.blood:274`). Main tells a child to use `regent_ask`, or raises the item. An MCP dialog has the same gap. |
| H10 | Run | Gaps 4 and 5 above. |
| V1 | Run | Gap 12 blocks a step of write-a-role. An empty `inbox` prints nothing, and `requests` text has no age. |
| V2 | Read | There is no `examples/` directory. Main ships roles, hooks, layouts, scripts and skills there. Its scripts need three changes: `list --json` is an array, `create --json` returns `.id` and `.batch`, and errors exit 2 (gap 6). |
| H4, H7, H9, H11, H12, T10, V3, V4 | | Not examined beyond titles and code lookups. This audit has no finding for or against them. |

## Not in any row

- **User docs.** Main has `docs/user`: guides, a CLI reference, a config reference and a glossary. No row says whether Blood ships them or drops them.
- **Release.** Main has a tag release workflow and an installable package. Blood has only `ci.yml`. P12 covers managed install and upgrade, not where a user first gets a build.
- **Examples** as shipped files. V2 asks only that they can be composed.

Each needs a row, or a line that says it was dropped on purpose.

## Main suites the ledger never names

This is a list to check, not a list of losses: many of these behaviours have e2e tests under other names.

- Attach: attachDryRun, attachFailsLoudly, attachPhase, attachReadsInbox, attachRunTui, attachWrapper, createAttach, waitingPane, interrupter, rexInstall, rexLayout, rexOffPath.live, layoutCommands
- Delivery: deliveryAccept, deliveryIdentity, deliveryMoves, deliverySend, deliveryTransitions, envelope, messageMentions, turnFailure, accountPause, blockWatch
- Drivers: driverContract, claudeDriver, claudeHeadless, claudeTurnOrigin, codexDriver, codexThreads, openCodeDriver, openCodeThreads, piFailure, piSessionFile, harnessModel, harnessSkills, modeLabel, pathSearch, loginShellPath
- CLI, hooks and workspaces: cliBin, cliFailures, cliThreads, verbs, hookHistory, hookScript, preStart, pullRequests, workflowGuide, workflowGuide.live
- TUI: chatReceipts, tuiChatActivity, tuiChatEditor, tuiChatSlash, tuiChatTimeline, tuiConfigFiles, tuiDetailWork, tuiEditor, tuiFooter, tuiHeader, tuiHover, tuiPalette, tuiStates, tuiTheme

## What matches

All 31 of main's commands are in Blood's usage. Apart from the gaps above, the flags match, and the hook payload has every field main's examples read. Main's suite and command totals in the ledger were not recounted.
