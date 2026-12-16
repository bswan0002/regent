# Watch the fleet with `regent tui`

See a [project](../reference/glossary.md#project)'s [Threads](../reference/glossary.md#thread) at once, who [created](../reference/glossary.md#create) whom and what each one is doing. Open [chat](../reference/glossary.md#chat) without leaving the tree. The Inbox tab holds everything that needs you, including your [inbox](../reference/glossary.md#inbox).

## 1. Open the tree

Run `regent tui` in a Rex pane inside a project's directory. It shows that project's Threads. `--project <name>` shows another project, and `--all`, or running it outside any project, shows every project.

```text
 regent · demo   Fleet  Inbox 1 · 1 new               ● 2 working  ■ 1 approval
────────────────────────────────────────────────────────────────────────────────
  ● lead ◆
▌ ├ ● general-1  Add tests for the date parser in src/dates.ts.              4m
  └ ■ reviewer-1 !1•  Review the date parser tests                           1m
────────────────────────────────────────────────────────────────────────────────
 general-1  ● working  general · claude
 lead · 4m  Add tests for the date parser in src/dates.ts.
────────────────────────────────────────────────────────────────────────────────
 ⏎ chat  i inbox 1  o attach  n next !  p scope  q quit         ctrl+p commands
```

The header names the projects shown and counts their Threads by state, such as `● 2 working  ■ 1 approval`. Idle Threads aren't counted. When the pane is too narrow, the counts shorten to `●2 ■1`, and then go. The Inbox tab counts the open [attention items](../reference/glossary.md#attention-item), then the ones that are new to you: `Inbox 4 · 1 new` is four open items, one of which you have yet to see. See [Read your inbox](#_7-read-your-inbox).

Each project is a tree. A [child](../reference/glossary.md#child) sits under its [parent](../concepts/creating-threads.md#a-create-sets-a-parent). The tree updates live. When the TUI shows every project, each one gets a heading, such as `▾ demo  3  ●2 !1`: its Threads, how many are working, and its open attention items.

Each row leads with what you need most, so it reads at any width:

| Part          | What it shows                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mark          | `●` working, `◐` waiting on a Reply or a wait, `○` idle, `◌` cut off, or `■` blocked on an [approval](../reference/glossary.md#approval). Each state has its own shape, so you can tell them apart without colour                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Name          | The Thread's name, in bold when it needs you                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Pull requests | On a Thread with its own [workspace](../reference/glossary.md#workspace), its branch's pull request on GitHub or a GitHub Enterprise host: a glyph for its state (open, draft, merged, or closed), then `#12`. Cmd-click `#12` to open it in your browser. Its shared children don't repeat it. A Thread [linked](compose-workflows.md#show-the-pull-request-it-reviews) to a pull request with `regent pr link` shows that one instead, wherever it works, and updates it when that Thread ends a turn. A branch's updates when a Thread in the workspace ends a turn, often while the pull request is open and active, less often once it is quiet or closed, never once it is merged, and at once on `R`, or on Refresh pull requests in its menu. With `--ascii`, the state is a letter instead: `O`, `D`, `M`, or `C`, for a terminal without a Nerd Font |
| Badges        | `+3` children folded away, `◆` attached, `◇` attaching or detaching, `!2` open attention items (red when one is an approval), `!2•` when one of them is new to you, and `⏸1` [Messages](../reference/glossary.md#message) held by its [Wake budget](../concepts/messages-and-requests.md#the-wake-budget-stops-runaway-loops)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Request       | What the Request the Thread works on asks: its [summary](./compose-workflows.md#_8-summarize-each-task), or its first line when it has none, cut with `…` when it doesn't fit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Role, harness | At the right edge, in a wide pane                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Age           | How long ago the Request came                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

As the pane narrows, the role goes first, then the harness, the Request, and the age. Pull requests go next, last one first, before the name is cut too short to read. The mark, name, and the other badges always show. In a pane narrower than 72 columns, such as a side pane beside your orchestrator, the Request is left out.

Every Thread stays in the tree until you archive it, even after it replies. A collapsed Thread counts the attention items of every Thread inside it in its `!` badge, so a fold never hides something that needs you.

The selected row explains itself. In a wide pane, a column on the right shows the selected Thread's state, role, harness, and model, and whether it's attached and its branch. Below those, it shows only what is present: each pull request, with its repo, state, and whole URL; the Request it serves, who sent it (`you` for you), and when; each attention item, with how to resolve it; and each pending wait, with what it runs, how long it has run, and its timeout (`Waits`). In a narrower pane, a strip under the tree shows the state, role, harness, and branch, then the first item that needs you, or else the Request, if it has one. In a pane too short or too narrow for both, the tree keeps the room and the detail goes. Moving the selection leaves Messages unread. Chat marks the Messages you see read. Press `a` to see them again. A reply with `r` or `x` also marks the selected Message read. `regent inbox` reads the Messages it lists. Opening a Thread's native TUI reads every Message it sent you.

The footer shows the keys for the selected row, `R`, which refreshes the pull requests of every workspace in view, and `i inbox 1` while attention items are open in the projects shown. While a Thread needs you, it offers `n`, which selects that Thread, unfolding what hides it. In a narrower pane it shortens labels, then drops the hints you need least, `R` first. `ctrl+p commands` stays at the bottom right, unless you [turn hints off](#change-a-setting), and [finds a Thread or runs a command](#_3-find-a-thread-or-run-a-command). While any items are open, the TUI tells Rex it needs you, so its tab, Rex's Activity sidebar, and Rex's notifications show it while the tree is out of sight.

Until the tree arrives, the TUI says `◌ Connecting to the Daemon…`. A project with no Threads yet says how to start one with `regent create`.

If the [daemon](../reference/glossary.md#daemon) goes away, such as while it restarts, the last tree stays dimmed under a line such as `✗ Lost the Daemon: socket closed  · retrying in 4s`, and the footer offers only `r`, to retry at once, and `q`. The TUI retries, waiting longer each time, until the daemon is back. It reconnects but never starts the daemon, so after `regent daemon stop`, run `regent daemon status` to start it.

## 2. Move around

| Key         | Action                                                                                   |
| ----------- | ---------------------------------------------------------------------------------------- |
| ↑ ↓, or k j | Select the previous or next row                                                          |
| ←, or h     | Collapse the selected row, or go to its [parent](../reference/glossary.md#parent)        |
| →, or l     | Expand the selected row                                                                  |
| Space       | Collapse or expand the selected row                                                      |
| n, or N     | Select the next or previous Thread that needs you, opening the folds it's behind         |
| i, or Tab   | Switch to the Inbox tab. On a Thread that needs you, select its oldest item              |
| g, or G     | Select the first or last row                                                             |
| PgUp, PgDn  | Scroll the tree a page, without moving the selection                                     |
| Home, End   | Scroll to the top or bottom, without moving the selection                                |
| c           | Cancel the selected Thread's oldest wait, as `regent cancel <wait-id>` does              |
| R           | Refresh the pull requests of every workspace in view: this project's, or every project's |
| m           | Open the selected Thread's menu. See [Act from the menu](#act-from-the-menu)             |
| M           | Move the selected Thread. See [Move a Thread](#move-a-thread)                            |
| X           | Archive the selected Thread, once you answer `y`                                         |
| p           | Switch between this project and every project                                            |
| a           | Show or hide the archived Threads that need nothing from you                             |
| Enter       | Open the selected Thread                                                                 |
| C           | Chat here                                                                                |
| o           | [Attach](../reference/glossary.md#attach) or focus its native TUI                        |
| ?           | Show every key and what each mark means. Press ? or Esc to close it                      |
| Ctrl+P      | Find a Thread or run a command, from any screen                                          |
| q, or Esc   | Quit. Esc closes help first. Use q to quit right after returning from chat               |

When the tree is longer than the pane, a `┃` at its right edge shows how far down you are. The wheel or a trackpad scrolls it a few rows at a time. You can scroll the selected row out of sight: ↑ ↓ still move from it and bring it back. Enter, or any other key that acts on the selected row, only brings it back the first time, so you never act on a row you can't see.

Click a Thread to open it, a project to fold it, or `Fleet` or `Inbox` to switch views. Drag a Thread to [move it](#move-a-thread). Right-click a Thread or press `m`. Choose Chat, Attach or Focus, Refresh pull requests, Move Thread or Archive. Use ↑ ↓ to move, Enter or a click to choose, and Esc or a click outside to close. On Open in ▸, press → to attach through a [named layout](../reference/config.md#named-layouts) just this time.

## 3. Find a Thread or run a command

Press Ctrl+P in the tree, the Inbox tab or chat, or click `ctrl+p commands` at the bottom right.

```text
╭─ demo ───────────────────────────────────────────────────────╮
│ ›  Find a Thread or command                                  │
│                                                              │
│ Waiting for you                                              │
│ ■ reviewer-1  needs approval                                 │
│                                                              │
│ Recent                                                       │
│ ● general-1                                                  │
│                                                              │
│ Commands                                                     │
│ Open Inbox                                                 i │
│ Open Chat  lead                                            C │
│ Archive…  lead                                             X │
│                                                              │
│ ⏎ open  tab all projects  > commands  esc close              │
╰──────────────────────────────────────────────────────────────╯
```

With nothing typed, it lists the Threads waiting for you, approvals first, then the ones you visited, then the commands that apply now with their keys. Type to search, folded children included. It starts in this project each time. Press Tab to search every project, and again to come back. Start with `>` to search commands only.

Enter or a click opens the Thread as [Enter does in the tree](../reference/config.md#tui), or runs the command. Going to another Thread keeps the draft you were writing. Esc, Ctrl+P or a click outside closes the list.

If another Thread starts waiting for you while the list is open, nothing moves. Choose `↓ Show 1 new result` to add it.

### Change a setting

Press Ctrl+P and choose Settings, or search for a setting by its name.

| Setting        | What it does                                                        |
| -------------- | ------------------------------------------------------------------- |
| Enter opens    | Chat, or Attach for the native TUI                                  |
| Click          | Follow Enter, Chat, Attach, or Select to move the selection only    |
| Shortcut hints | Whether screens remind you of keys. Approvals and dialogs always do |

Enter or → takes the next value, and ← the one before. Each change applies at once and is saved in [`config.toml`](../reference/config.md#tui). If it can't be saved, Settings says why and keeps the saved value. Esc or Ctrl+P goes back to your search.

### Edit a config file

Press Ctrl+P and search for `config` or `edit`. The list names what each command acts on and leaves out those with nothing to open.

| Command                     | What it opens                                                                                    |
| --------------------------- | ------------------------------------------------------------------------------------------------ |
| Edit global config          | [`config.toml`](../reference/config.md#config-toml)                                              |
| Edit project config         | The file of the selected Thread's project, or of this project when no Thread is selected         |
| Edit role definition        | The selected Thread's role: the project file if it sets the role, otherwise the global role file |
| Edit global role definition | The global role file, when the project file overrides some of it                                 |
| Edit workspace .regent.toml | [`.regent.toml`](../reference/config.md#regent-toml) in the selected Thread's workspace          |
| Open config directory       | Regent's whole config directory                                                                  |

Regent starts [your editor](../reference/config.md#tui-editor). An editor that runs in the terminal takes over this pane, and the TUI comes back as you left it, drafts included, when you quit the editor. A GUI editor such as VS Code opens beside the TUI. A file that doesn't exist yet is created only if you save it. If a mistake in `config.toml` or the project file stops Regent from using it, the TUI names the mistake when you finish.

## 4. Open a Thread

### Chat

Click a Thread or press Enter. You can do the same on an Inbox item that names a Thread. Chat fills this pane. Esc returns to your place. If the key list is open, Esc closes it first. If the item has gone, the selection moves to a nearby one. [Set Enter and clicks](#change-a-setting) separately, or press `C` for chat regardless of your settings.

You'll see recent [Messages](../reference/glossary.md#message) and replies, plus what the current harness session has saved. Reading leaves the Thread in its current mode. A running agent can stream text and tool updates. With a separate native TUI, new text may appear only after the harness saves it. Chat flags missing or shortened history. Older sessions show Regent history only.

What agents write is formatted, whether it's a live reply, saved history or a report from another Thread. Your own prompts, code and command output stay as written. A `┃` bar marks what was sent to the Thread, labelled with who sent it. The Thread's own replies have no bar, and its tools are indented. In a very narrow pane, the labels stand alone.

While the Thread works, a spinner and `Working` appear right above the composer, even while you read earlier turns. In a very short pane, only the title shows it. `◐ Waiting` at the bottom left means the Thread waits for something to come back. It says what for when that's your answer or a single command. In a narrow pane, errors and keys take its place.

Chat uses the pane's full width. Zoom the pane to give tables, code and command output more room. Paragraphs stop at a readable length. Tables wrap inside their columns, and in a narrow pane each row becomes a list of labelled values. Resizing keeps your place.

| Key                 | In chat                                                                 |
| ------------------- | ----------------------------------------------------------------------- |
| PgUp, PgDn or wheel | Read earlier turns or scroll down. Going up loads more.                 |
| Ctrl+L or Ctrl+End  | Jump to the latest line and follow it. Or click ↓ Jump to latest.       |
| Enter               | Send, or answer the question                                            |
| Shift+Enter, Ctrl+J | Add a line. You can also paste several lines.                           |
| Tab                 | Go to the next question, approval or Message. Indent if none is waiting |
| @                   | Find a skill, file or directory to mention                              |
| /                   | Run a Regent command, at the start of a Message                         |
| Ctrl+Z, Ctrl+Y      | Undo or redo an edit                                                    |
| Ctrl+G              | Copy a drag selection if your terminal accepts OSC 52                   |
| Ctrl+T              | Toggle mouse handling to use your terminal's own selection              |
| Ctrl+R              | Retry every failed Message, or a lost connection                        |
| Ctrl+P              | Find a Thread or run a command                                          |

To see every key, press Ctrl+P and choose Keyboard shortcuts. In chat, typing `?` adds it to your draft.

Type `@` in a Message to find files and directories in that Thread's workspace, new files included, and the skills its harness has there. Use ↑ ↓ to choose, Enter or a click to insert, and Esc to close the list. Tab opens a directory to search inside it. Git-ignored files stay out unless you type the path of the directory that holds them, such as `@node_modules/`.

The agent gets a path, not the contents. A skill you select is started the harness's own way where that fits your Message. Otherwise the agent is asked to load it. Either way, `Use @diagnosing-bugs to investigate, then @tdd to fix it` works as it reads. In Claude Code, a skill that only you can start works only as the first thing in a Message, with no other skill, while the Thread is [headless](../reference/glossary.md#headless) and between turns. Skills come first and match on their names. They can take a few seconds to appear, and files keep working if the harness can't list them.

What you select is colored. Change its text and it's plain text again, as is any `@` you type or paste yourself.

Type `/` at the start of a Message for Regent's own commands:

- `/attach` opens this Thread's native TUI.
- `/settings` opens [Settings](#change-a-setting).
- `/keys` lists every key.

Tab completes the highlighted name without running it. Enter runs a full name, or a row you moved to with ↑ ↓, and so does a click. Esc closes the list and keeps your text. Anything else, such as `/compact` or a half-typed name, goes to the agent as you wrote it, and what that does depends on the harness. An answer to a question is always sent as text. These commands take no arguments. To send one of these names to the agent, put a space before it.

Some terminals can't tell Shift+Enter from Enter. The key list shows Shift+Enter only where it works. Ctrl+J and Alt+Enter always add a line.

An open question appears under the conversation, and what you type answers it. To write a separate Message instead, press Tab until the line above the draft starts with Message. Tab also moves between several questions and approvals. Chat stays on Messages until the Thread asks something new. A question that arrives while you're writing a Message leaves your draft alone and waits until you send it. If you opened chat from a Message in the Inbox tab, you reply to that Message.

An approval appears under the conversation as a card with the command or file and its working directory. While the card is short, typing still writes your Message or answer. Press Tab until it shows the whole request with its choices. Chat opens there if you have no question or draft waiting. Use PgUp to review a long one. Choose `y` for once, `Y` for the session or `d` to deny, then press Enter to confirm. A denial can include a reason. Esc takes the choice back.

If someone else answers first, or the question or call is withdrawn, Enter sends nothing. Your text stays, and Tab moves on.

A Message you send appears in the conversation at once. It can wake the Thread or wait in its inbox. If it fails, the reason appears under it and your text stays there. Press Ctrl+R to retry every failed Message in order, or ↑ in an empty composer to edit the last one. If delivery is unknown, a retry never sends it twice. Esc keeps your recent drafts and failed Messages until you quit.

### Attach

Press `o` for the harness's native TUI. Its [layout](../reference/config.md#layouts) usually opens a new Rex tab after the tree's tab. If the TUI is already open, it gets focus. The status line shows progress or explains a failure. Closing the native TUI returns the Thread to headless.

### Act from the menu

Right-click a Thread, or select it and press `m`, for a menu of what you can do to it: Chat, Attach or Focus, Open in ▸, Refresh pull requests on a Thread with its own workspace, Move Thread, and Archive. Move with ↑ ↓, open Open in ▸ with →, run an item with Enter or a click, and close the menu with Esc or a click outside it. Open in ▸ lists your [named layouts](../reference/config.md#named-layouts), such as `float`, and opens the Thread through the one you pick, this time only.

Archive, from the menu or `X`, asks on the status line first, since archiving stops the Thread and its children, and fails the Messages and Requests waiting on them. Press `y` to archive, or `n` to keep it.

### Move a Thread

Drag a Thread's row to change its order among its siblings. The Threads below it go along. Let go anywhere on another row, its name included: going up, it goes above the sibling that row is in, and going down, below it. Above the first sibling it goes first, and below the last one, last. A line across the list shows the place, on the rule above the list when it's the top.

Press Tab while you drag to change its [parent](../reference/glossary.md#parent) instead. Let go anywhere on a Thread's row to put it inside that Thread, last, or on its project's heading or under the tree to give it no parent. Tab again goes back to reordering, without moving the pointer.

The status line says which you're doing, what letting go would do, and that Esc cancels. `≡` marks the Thread you hold and `▸` the parent it would have. `✗` marks a row that can't take it: one in another project, or, when you change the parent, one below it or archived. Rest on a folded Thread to unfold it, and hold past the top or bottom of the list to scroll. Until the pointer reaches another row, a press is still a click. Each drag starts as a reorder.

With the keys, press `M`, or choose Move Thread in the menu or Ctrl+P. Use ↑ ↓ to go through the places, ← and → to go a level out or in, and Enter to move it there.

A new order under the same parent applies at once. A new parent asks first, and says whose stop or archive will reach the Thread after. Cancel is chosen: press → then Enter to move it. Esc at any point puts the tree back.

Regent keeps the order for every client. A new Thread goes last.

## 5. Archive what's done

A Thread that has replied stays in the tree, idle, and a Message wakes it again. When you're done with it, select it, press `X`, then `y`. It leaves the tree with its children. Press `a` to show archived Threads.

## 6. List the open Requests

In a wide enough pane, the tree shows the Request each Thread serves. To see every open Request in one list, including [questions](../reference/glossary.md#question), run:

```sh
regent requests
```

```text
ID          FROM            TO               STATE  AGE  TASK
request-…   demo:lead       demo:general-1   open   4m   Add tests for the date parser in src/dates.ts.
request-…   demo:lead       demo:reviewer-1  open   62s  Review the date parser tests
question-…  demo:general-1  demo:lead        open   30s  Should the parser accept two-digit years?
```

Add `--all` to include Requests that ended. For an ended Request, AGE says how long it ran, such as `ran 39s`.

## 7. Read your inbox

Press `i` or Tab. The Inbox tab lists every open attention item in the projects shown, in two groups. **For you** holds what only you can answer: [approvals](../reference/glossary.md#approval) (`■`), then [questions](../reference/glossary.md#question) (`?`), then Messages Threads sent you (`»`). **Problems** holds the rest, such as a spent Wake budget (`⏸`) or a failed delivery (`✗`). Older items come first in each group.

```text
 regent · all projects   Fleet  Inbox 4     1 Message · 2 to answer · 1 problem
────────────────────────────────────────────────────────────────────────────────
 For you · 3 · 1 new
  ■  reviewer-1  Bash: vp test run test/dates.test.ts                        1m
  ?  general-1   Should the parser accept two-digit years?                  30s
▌ »• lead        The date parser tests pass. Ready for you to merge.         2m
 Problems · 1
  ✗  band-dots   A delivery failed after every retry: claude exited 1       20m
────────────────────────────────────────────────────────────────────────────────
 » lead  Message · 2m ago
 The date parser tests pass. Ready for you to merge.
────────────────────────────────────────────────────────────────────────────────
 r reply  x read  ⏎ chat  o open  i fleet  a read  q quit       ctrl+p commands
```

Select an item to see its details beside the list or underneath it. Check the command and its working directory before you allow a call. If the details are cut off, press `C` to review the call in chat. The Inbox enables `y` and `Y` once the pending call loads and there's room to show its details.

| Key       | Action                                                                                                      |
| --------- | ----------------------------------------------------------------------------------------------------------- |
| y         | Allow the approval's call                                                                                   |
| Y         | Allow it, and the same call for the rest of the [harness session](../reference/glossary.md#harness-session) |
| d         | Deny it. Type a reason for the agent, or press Enter for none                                               |
| r         | Answer the question, reply to the Message, or else message the Thread the item is about                     |
| x         | Mark the selected Message read                                                                              |
| b         | Reset a spent Wake budget, which releases the Messages it held                                              |
| Enter     | Open the item's Thread, by default in chat                                                                  |
| C         | Chat here                                                                                                   |
| o         | Attach or focus its native TUI                                                                              |
| a         | Show or hide the Messages you've read                                                                       |
| i, or Tab | Go back to the tree                                                                                         |

Deny is `d`, never `n`, so reaching for "next" can't deny a call. The footer shows only the keys for the selected item.

`r` and `d` open a line above the footer to type in:

```text
 reply to lead › Merged. Retry band-dots now, and archive the reviewer when it's
                 done.
────────────────────────────────────────────────────────────────────────────────
 ⏎ send  Esc cancel                                             ctrl+p commands
```

Enter sends it, and Esc closes it without sending anything. While it's open, every other key, `q` included, is text, and pasted text never acts as a key. The status line says how it went, such as `✓ Sent your reply to lead, which wakes for it.`

A `•` marks an item that is new to you. A question, an approval or a problem stops being new once you choose it here and its details stay in view for a moment, or once you see a question or approval in chat. It stays in the list and in the counts until it's resolved, and looking never answers or allows anything. What you've seen is kept for every TUI and your next visit.

A Message stays new until it's read. Moving the selection never reads one. It is read, and leaves the Inbox tab until you press `a`, when you reply to it with `r`, press `x`, run `regent inbox`, or see it in chat. Attaching reads every Message that Thread sent you, once its TUI opens.

## 8. Act on what you see

The TUI stops a Thread only when you confirm Archive. For a `!` badge or a `■` mark, press `i` to see what needs you. To work through everything, see [Triage after being away](./triage.md).
