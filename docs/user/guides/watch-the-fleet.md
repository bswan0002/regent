# Watch the fleet with `regent tui`

See every Thread at once, with who delegated to whom and what each one is doing, and look inside any of them. `regent tui` only reads: it never changes a Thread.

## 1. Open the tree

Run `regent tui` in a Rex pane. Rex is what lets it open Peek beside itself.

```text
regent fleet · all Projects
  THREAD          ROLE      HARNESS  MODE      STATE                INBOX       !   SERVING
demo (3)
› ▾ lead          general   claude   attached  working              0
      general-1   general   claude   headless  working              0               Add tests for the date parser in src/dates.ts. · 4m from demo/lead
      reviewer-1  reviewer  claude   headless  blocked-on-approval  0           !1  Review the date parser tests · 1m from demo/lead
api (1)
    claude-1      general   claude   headless  idle                 2 (1 held)

Attention: 1 open  ·  ↑↓ move  ←→ collapse  space toggle  p project  a archived  ⏎ peek  q quit
```

Each Project is a tree. A Child sits under its Parent, as [Delegate](../concepts/messages-and-delegation.md#delegate-creates-a-child-thread) made it. The tree updates live.

| Column      | What it shows                                                                                                                                     |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MODE`      | `headless` or `attached`. See [Threads and Modes](../concepts/threads-and-modes.md)                                                               |
| `STATE`     | `working`, `waiting`, `idle`, `cut-off`, or `blocked-on-approval`                                                                                 |
| `INBOX`     | Messages waiting for the Thread, and how many its [Wake budget](../concepts/messages-and-delegation.md#the-wake-budget-stops-runaway-loops) holds |
| `WORKSPACE` | The branch of an isolated Workspace. The column shows only when some Thread has one                                                               |
| `!`         | Open [Attention items](../concepts/attention-and-inbox.md) for the Thread                                                                         |
| `SERVING`   | The Request the Thread works on, how long ago it came, and who sent it                                                                            |

The footer shows how many Attention items are open across the fleet.

## 2. Move around

| Key         | Action                                            |
| ----------- | ------------------------------------------------- |
| ↑ ↓, or k j | Select the previous or next Thread                |
| ←, or h     | Collapse the selected Thread, or go to its Parent |
| →, or l     | Expand the selected Thread                        |
| Space       | Collapse or expand the selected Thread            |
| p           | Show one Project at a time, then all again        |
| a           | Show or hide archived Threads                     |
| Enter       | Open Peek on the selected Thread                  |
| q, or Esc   | Quit                                              |

## 3. Peek at a Thread

Select a Thread and press Enter. Peek opens in a Rex split beside the tree and follows the Thread's turns and tool calls live. Press Ctrl-C in the split to stop it.

Outside Rex, the TUI can't open a split. Run `regent peek <thread>` in another terminal instead.

## 4. List the open Requests

The tree shows the Request each Thread serves. To see every open Request in one list, including Questions, run:

```sh
regent requests
```

```text
ID          FROM            TO               STATE  AGE  TASK
…           demo/lead       demo/general-1   open   4m   Add tests for the date parser in src/dates.ts.
…           demo/lead       demo/reviewer-1  open   62s  Review the date parser tests
question-…  demo/general-1  demo/lead        open   30s  Should the parser accept two-digit years?
```

Add `--all` to include Requests that ended.

## 5. Act on what you see

The TUI only shows the fleet. Act from another pane:

- A `!` or a `blocked-on-approval` state means a Thread needs you. Work through [Triage after being away](./triage.md).
- To take a Thread over, run `regent attach <thread>`.
- To message a Thread, run `regent send <thread> <text>`.
