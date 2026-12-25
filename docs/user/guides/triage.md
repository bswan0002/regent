# Triage after being away

Clear everything that waits on you, most urgent first. [Attention, approvals, and the inbox](../concepts/attention-and-inbox.md) explains each kind of item.

## 1. List what needs you

```sh
regent inbox
```

```text
approval-14 from general-2 (approval)  2026-12-01 09:12:44
Bash: {"command":"pnpm add zod"}
  approve approval-14 or deny approval-14 [reason]
=== m15 from general-3 (question)  2026-12-01 09:40:02
Should the export include archived rows?
  answer m15 TEXT
=== m1.r from general-1 (message)  2026-12-01 10:05:19
Reply to m1 from general-1 ("Add tests for the date parser"):
Added 12 cases; all pass.
=== attention-21 from general-4 (workspace)  2026-12-01 10:20:31
uncommitted files in /Users/you/code/demo.general-4
  inspect /Users/you/code/demo.general-4, then workspace rm thread-4 or unarchive thread-4
```

[Approvals](../reference/glossary.md#approval), [questions](../reference/glossary.md#question), and the Messages sent you come first, then problems. Each item names its Thread, and each but a Message ends with the `regent` command that resolves it. Listing your Messages marks them read, which clears their [attention items](../reference/glossary.md#attention-item). If it says `Your inbox is empty.`, you're done.

## 2. Answer approvals

An approval blocks its Thread until you answer, and it can expire. Answer these first:

```sh
regent approve approval-14
regent deny approval-14 "Use the validator we already have in src/validate.ts"
```

Add `--session` to `approve` to also allow calls like it for the rest of the Thread's session. The harness decides which those are. Claude Code can allow every call of that tool.

## 3. Answer questions

A Thread that asked a question waits for the answer:

```sh
regent answer m15 "No. Only rows that are live today."
```

The answer wakes the Thread. In [chat](../reference/glossary.md#chat), type the answer and press Enter. If the Thread's [parent](../reference/glossary.md#parent) answered first, Regent refuses yours.

## 4. Resolve what's left

Run the command under each item. The word in parentheses is its kind. The common cases:

| Item                | What to do                                                                                                                                                                              |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `budget`            | Read the held Messages with `regent show <thread>`, then release them with `regent budget <thread> --reset`                                                                             |
| `request-stalled`   | See where the Thread stopped with `regent show <thread>`, then send it a Message with `regent send <thread> <text>`                                                                     |
| `turn-silent`       | See what the Thread last did with `regent peek <thread>`. If it's stuck, stop it with `regent stop <thread>`                                                                            |
| `approval-expired`  | Tell the Thread what to do next with `regent send <thread> <text>`                                                                                                                      |
| `workspace`         | Merge or push the branch, then run `regent workspace rm <id>`, or add `--force` to discard its files                                                                                                                       |
| `attach`            | Fix the Thread's [layout](../reference/glossary.md#layout), or for the default layout run `regent doctor`, then run `regent attach <thread>` again, or `regent attach <thread> --here`  |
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
