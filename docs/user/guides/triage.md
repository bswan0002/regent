# Triage after being away

Clear everything that waits on you, most urgent first. [Attention, approvals, and the inbox](../concepts/attention-and-inbox.md) explains each kind of item.

## 1. List what needs you

```sh
regent inbox
```

```text
For you (3)
2026-12-01 09:12:44  approval-pending  demo:general-2
  demo:general-2 waits for your approval 3f9c2a1b to run Bash: pnpm add zod.
  To resolve: Run `regent approve 3f9c2a1b` (add --session to allow it for the rest of the session) or `regent deny 3f9c2a1b [reason]`.
2026-12-01 09:40:02  question-unanswered  demo:general-3
  demo:general-3 asked you a question (question-…) that is still unanswered, because it was asked of you: Should the export include archived rows?
  To resolve: Read it with `regent requests`, and answer it with `regent answer question-… "..."`.
2026-12-01 10:05:19  from demo:general-1
  Reply to Request request-… ("Add tests for the date parser"): Added 12 cases; all pass.

Problems (1)
2026-12-01 10:20:31  workspace-kept  demo:general-4
  Kept /Users/you/wt/demo.general-4 because it has uncommitted or untracked files.
  To resolve: Merge or push its branch general-4 and run `regent workspace rm 8d1e…`, or discard it with `regent workspace rm 8d1e… --force`.
```

[Approvals](../reference/glossary.md#approval), [questions](../reference/glossary.md#question), and the Messages sent you come first, then problems. Each other item names its Thread and the command that resolves it. Listing your Messages marks them read, which clears their [attention items](../reference/glossary.md#attention-item). If it says `Your inbox is empty.`, you're done.

## 2. Answer approvals

An approval blocks its Thread until you answer, and it can expire. Answer these first:

```sh
regent approve 3f9c2a1b
regent deny 3f9c2a1b "Use the validator we already have in src/validate.ts"
```

Add `--session` to `approve` to allow the same call for the rest of the Thread's session.

## 3. Answer questions

A Thread that asked a question waits for the answer:

```sh
regent answer question-… "No. Only rows that are live today."
```

The answer wakes the Thread. In [chat](../reference/glossary.md#chat), type the answer and press Enter. If the Thread's [parent](../reference/glossary.md#parent) answered first, Regent refuses yours.

## 4. Resolve what's left

Run the command in each item's **To resolve** line. The common cases:

| Item                | What to do                                                                                                                                                                              |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wake-budget-spent` | Read the held Messages with `regent show <thread>`, then release them with `regent budget <thread> --reset`                                                                             |
| `request-stalled`   | See where the Thread stopped with `regent show <thread>`, then send it a Message with `regent send <thread> <text>`                                                                     |
| `turn-silent`       | See what the Thread last did with `regent peek <thread>`. If it's stuck, stop it with `regent stop <thread>`                                                                            |
| `approval-expired`  | Tell the Thread what to do next with `regent send <thread> <text>`                                                                                                                      |
| `workspace-kept`    | Merge or push the branch, then run `regent workspace rm <thread>`                                                                                                                       |
| `attach-failed`     | Fix the Thread's [layout](../reference/glossary.md#layout), or for the default layout run `regent doctor`, then run `regent attach <thread>` again, or `regent attach <thread> --here`  |
| `usage-limit`       | Nothing. The account's Threads wait until its limit resets, then carry on, and the item clears                                                                                          |
| `account-blocked`   | Fix the account's login, or its credits or spend limit. The item clears when a turn on the account next completes                                                                       |
| `turn-failed`       | Fix the Thread's model or [role](../reference/glossary.md#role), or [attach](../reference/glossary.md#attach) and `/compact` its session. The item clears when it next completes a turn |
| `usage-limit-loop`  | Check the account's usage, then send the Thread a Message with `regent send <thread> <text>`                                                                                            |

## 5. Talk to a Thread

Run `regent tui` and press Enter on a Thread to [chat in place](./watch-the-fleet.md#chat). Esc returns to the tree.

For the harness's own TUI, press `o` or run this command.

```sh
regent attach general-3
```

Close the TUI when you're done, and the Thread goes back to [headless](../reference/glossary.md#headless).

## 6. Check again

Run `regent inbox` once more. An empty list means nothing waits on you.
