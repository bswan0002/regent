# Triage after being away

Clear everything that waits on you, most urgent first. [Attention, Approvals, and the Inbox](../concepts/attention-and-inbox.md) explains each kind of item.

## 1. List what needs you

```sh
regent attention
```

```text
2026-12-01T09:12:44.000Z  approval-pending  demo/general-2
  demo/general-2 waits for your Approval 3f9c2a1b to run Bash: pnpm add zod.
  To resolve: Run `regent approve 3f9c2a1b` (add --session to allow it for the rest of the session) or `regent deny 3f9c2a1b [reason]`.
2026-12-01T09:40:02.000Z  question-unanswered  demo/general-3
  demo/general-3 asked you a Question (question-…) that is still unanswered, because it was asked of you: Should the export include archived rows?
  To resolve: Read it with `regent requests`, and answer it with `regent answer question-… "..."`.
2026-12-01T10:05:19.000Z  message-to-human  demo/general-1
  demo/general-1 replied to your Request request-…: Reply to Request request-… ("Add tests for the date parser…
  To resolve: Read it with `regent inbox`, or answer with `regent send demo/general-1 "..."`.
```

Each item names its Thread and the command that resolves it. If the list says `Nothing needs your attention.`, you're done.

## 2. Answer Approvals

An Approval blocks its Thread until you answer, and it can expire. Answer these first:

```sh
regent approve 3f9c2a1b
regent deny 3f9c2a1b "Use the validator we already have in src/validate.ts"
```

Add `--session` to `approve` to allow the same call for the rest of the Thread's session.

## 3. Answer Questions

A Thread that asked a Question waits for the answer:

```sh
regent answer question-… "No. Only rows that are live today."
```

The answer Wakes the Thread. If the Thread's Parent answered first, Regent refuses yours.

## 4. Read your Inbox

```sh
regent inbox
```

Reading your Messages and Replies clears their Attention items.

## 5. Resolve what's left

Run the command in each item's **To resolve** line. The common cases:

| Item                | What to do                                                                                                          |
| ------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `wake-budget-spent` | Read the held Messages with `regent show <thread>`, then release them with `regent budget <thread> --reset`         |
| `request-stalled`   | See where the Thread stopped with `regent show <thread>`, then send it a Message with `regent send <thread> <text>` |
| `turn-silent`       | See what the Thread last did with `regent peek <thread>`. If it's stuck, stop it with `regent stop <thread>`        |
| `approval-expired`  | Tell the Thread what to do next with `regent send <thread> <text>`                                                  |
| `workspace-kept`    | Merge or push the branch, then run `regent workspace rm <thread>`                                                   |
| `attach-failed`     | Fix the Thread's Layout, then run `regent attach <thread>` again, or `regent attach <thread> --here`                |
| `usage-limit`       | Nothing. The Account's Threads wait until its limit resets, then carry on, and the item clears                      |
| `account-blocked`   | Fix the Account's login, or its credits or spend limit. The item clears when a turn on the Account next completes   |
| `turn-failed`       | Fix the Thread's model or Role, or Attach and `/compact` its session. The item clears when it next completes a turn |
| `usage-limit-loop`  | Check the Account's usage, then send the Thread a Message with `regent send <thread> <text>`                        |

## 6. Attach where you need a conversation

When a Thread needs more than a one-line answer, open it in its TUI:

```sh
regent attach general-3
```

Close the TUI when you're done, and the Thread goes back to Headless.

## 7. Check again

Run `regent attention` once more. An empty list means nothing waits on you.
