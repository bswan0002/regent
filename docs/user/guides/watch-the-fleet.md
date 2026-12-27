# Watch the fleet with `regent tui`

See a [project](../reference/glossary.md#project)'s [Threads](../reference/glossary.md#thread) at once, who [created](../reference/glossary.md#create) whom and what each one is doing. Open [chat](../reference/glossary.md#chat) without leaving the tree. The Inbox tab holds everything that needs you, including your [inbox](../reference/glossary.md#inbox).

## 1. Open the tree

Run `regent tui` in a Rex pane inside a project's directory. It shows that project's Threads. `--project <name>` shows another project, and `--all`, or running it outside any project, shows every project.

```text
 Regent · demo   Fleet  Inbox 1 · 1 new                      ● 1 working  ◐ 1 waiting  ■ 1 approval
────────────────────────────────────────────────────────────────────────────────────────────────────
 ▾ demo  3  ●1 !1•
▌ ◐ lead  Ship the date parser.                                                      claude    3s
  ├ ● general-1  Add tests for the date parser in src/dates.ts.                      claude    3s
  └ ■ reviewer-1 !1•  Review the date parser tests                                   claude    3s
…
────────────────────────────────────────────────────────────────────────────────────────────────────
 lead  ◐ waiting  headless  general · claude · sonnet · auto
 from you · 4s · m5  Ship the date parser.
 20 wakes left · created 4s ago
 /Users/you/code/demo
────────────────────────────────────────────────────────────────────────────────────────────────────
 Enter chat  o attach  m menu  i inbox 1  n next !  p scope  ? help  q quit         ctrl+p commands
```

The header names the project shown and counts its Threads by state, such as `● 2 working  ■ 1 approval`. Idle Threads aren't counted. When the pane is too narrow, the counts shorten to `●2 ■1`, and then go. The Inbox tab counts the open [attention items](../reference/glossary.md#attention-item), then the ones that are new to you: `Inbox 4 · 1 new` is four open items, one of which you have yet to see. See [Read your inbox](#_7-read-your-inbox).

Each project is a tree under a heading, such as `▾ demo  3  ●1 !1`: its Threads, how many of them are working, and its open attention items. A [child](../reference/glossary.md#child) sits under its [parent](../concepts/creating-threads.md#a-create-sets-a-parent). The tree updates live.

Each row leads with what you need most, so it reads at any width:

| Part          | What it shows                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mark | `●` working, `◐` waiting on a Reply or a wait, `○` idle, `◔` queued, `‖` paused, `⊘` blocked, `◌` stopped or cut off, `■` waiting for an [approval](../reference/glossary.md#approval), or `□` archived. Each state has its own shape, so you can tell them apart without colour |
| Name | The Thread's name, in bold when it needs you or is selected |
| Pull requests | On a Thread with its own [workspace](../reference/glossary.md#workspace), its branch's pull request on GitHub or a GitHub Enterprise host: a glyph for its state (open, draft, merged, or closed), then `#12`. Cmd-click `#12` to open it in your browser. Its shared children don't repeat it. A Thread [linked](compose-workflows.md#show-the-pull-request-it-reviews) to a pull request with `regent pr link` shows that one instead, wherever it works, and updates it when that Thread ends a turn. A branch's updates when a Thread in the workspace ends a turn, often while the pull request is open and active, less often once it is quiet or closed, never once it is merged, and at once on `R`, or on Refresh pull requests in its menu. With `--ascii`, the state is a letter instead: `O`, `D`, `M`, or `C`, for a terminal without a Nerd Font |
| Badges | `+3` three children folded away, `◆` attached, `◇` attaching or detaching, `!2` open attention items (red when one is an approval), `!2•` when one of them is new to you, and `⏸2` two Messages that a spent Wake budget holds |
| Request | The tool the Thread runs now and what it works on, such as `Bash: Run the parser tests`. Between tools, what its Request asks: its [summary](./compose-workflows.md#_8-summarize-each-task), or its first line when it has none |
| Role, harness, age | Its role and harness where the list is wide enough, then how long ago its Request started, or its last turn |

In a narrow pane, the role goes first, then the harness, the Request, and the pull requests. A long name is cut before a badge goes.

Every Thread stays in the tree until you archive it, even after it replies. A collapsed Thread counts the attention items of every Thread inside it in its `!` badge, so a fold never hides something that needs you.

The selected row explains itself. In a pane at least 120 columns wide and 11 rows tall, a column on the right shows the Thread's state, mode, role, harness, model, and permission mode. Below those, it shows only what is present: each attention item, with how to resolve it; each pending wait, with what it runs, how long it has run, and its timeout; the Request it serves, with who sent it; its branch; and each pull request, with its repo, state, and whole URL. Last come what is left of its Wake budget, the [Messages](../reference/glossary.md#message) the budget holds, and the directory it works in. In a narrower pane, a strip under the tree shows as much of this as fits, what needs you first. In a pane shorter than eight rows, the tree keeps the room and the detail goes. Moving the selection leaves Messages unread. Chat marks the Messages you see read. Press `a` in the Inbox tab to see them again. A reply with `r` or `x` also marks the selected Message read. `regent inbox` reads the Messages it lists. Opening a Thread's native TUI reads every Message it sent you.

The footer shows the keys that act on the selected row, as many as fit, and `ctrl+p commands` at its right [finds a Thread or runs a command](#_3-find-a-thread-or-run-a-command). [Turn hints off](#change-a-setting) to hide both. While any items are open, the TUI tells Rex it needs you, so its tab, Rex's Activity sidebar, and Rex's notifications show it while the tree is out of sight.

A project with no Threads yet says how to start one with `regent create`.

If the [daemon](../reference/glossary.md#daemon) goes away, such as while it restarts, the last tree stays dimmed above the line `Lost connection. Retrying. Press r to retry now.` The TUI retries until the daemon is back. It doesn't start the daemon by itself: after `regent daemon stop`, press `r`, or run any `regent` command.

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
| Ctrl+P      | Find a Thread or run a command                                                           |
| q, or Esc   | Quit. Esc closes help first. Use q to quit right after returning from chat               |

The wheel or a trackpad scrolls it a few rows at a time. You can scroll the selected row out of sight: ↑ ↓ still move from it and bring it back. Enter, or any other key that acts on the selected row, asks you to select a visible row first, so you never act on a row you can't see.

Click a Thread to open it, a project to fold it, or `Fleet` or `Inbox` to switch views. Drag a Thread to [move it](#move-a-thread). Right-click a Thread or press `m`. Choose Chat, Attach or Focus, Refresh pull requests, Move Thread or Archive. Use ↑ ↓ to move, Enter or a click to choose, and Esc to close. On Open in ▸, press → to attach through a [named layout](../reference/config.md#named-layouts) just this time.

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
│ Chat  lead                                                 C │
│ Archive…  lead                                             X │
│                                                              │
│ Enter open  Tab all projects  > commands  Esc close          │
╰──────────────────────────────────────────────────────────────╯
```

With nothing typed, it lists the Threads waiting for you, approvals first, then the ones you visited, then the commands that apply now with their keys. Type to search, folded children included. It starts in this project each time. Press Tab to search every project, and again to come back. Start with `>` to search commands only.

Enter or a click opens the Thread as [Enter does in the tree](../reference/config.md#tui), or runs the command. Going to another Thread keeps the draft you were writing. Esc, Ctrl+P, or a click beside the list closes it.

If another Thread starts waiting for you while the list is open, nothing moves. Choose `Show 1 new result`, at the end of the search line, to add it. From the first row, press ↑.

### Change a setting

Press Ctrl+P and choose Settings, or search for a setting by its name.

| Setting        | What it does                                                        |
| -------------- | ------------------------------------------------------------------- |
| Enter opens | `chat`, or `attach` for the native TUI |
| Click | `Follow Enter`, `chat`, `attach`, or `select` to move the selection only |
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

What agents write is formatted, whether it's a live reply, saved history or a report from another Thread. Your own prompts, code and command output stay as written. A `┃` bar marks what was sent to the Thread, labelled with who sent it. The Thread's own replies have no bar. Each tool call takes one indented line that says what it does. When Regent knows, the line ends with how the call went: `✓`, `✗ failed` or `◌ running`. `regent history THREAD` shows the recorded input, which can be shortened. In a very narrow pane, the labels stand alone.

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

Some terminals can't tell Shift+Enter from Enter. Ctrl+J and Alt+Enter always add a line.

An open question appears under the conversation, and what you type answers it. To write a separate Message instead, press Tab until the line above the draft starts with Message. Tab also moves between several questions and approvals. Chat stays on Messages until the Thread asks something new. A question that arrives while you're writing a Message leaves your draft alone and waits until you send it. If you opened chat from a Message in the Inbox tab, you reply to that Message.

An approval appears under the conversation as a card with the command or file and its working directory. While the card is short, typing still writes your Message or answer. Press Tab until it shows the whole request with its choices. Chat opens there if you have no question or draft waiting. Use PgUp to review a long one. Choose `y` for once, `Y` for the session or `d` to deny, then press Enter to confirm. A denial can include a reason. Esc takes the choice back.

If someone else answers first, or the question or call is withdrawn, Enter sends nothing. Your text stays, and Tab moves on.

A Message you send appears in the conversation at once. It can wake the Thread or wait in its inbox. If it fails, the reason appears under it and your text stays there. Press Ctrl+R to retry every failed Message in order, or ↑ in an empty composer to edit the last one. If delivery is unknown, a retry never sends it twice. Esc keeps your recent drafts and failed Messages until you quit.

### Attach

Press `o` for the harness's native TUI. Its [layout](../reference/config.md#layouts) usually opens a new Rex tab after the tree's tab. If the TUI is already open, it gets focus. The status line shows progress or explains a failure. Closing the native TUI returns the Thread to headless.

### Act from the menu

Right-click a Thread, or select it and press `m`, for a menu of what you can do to it: Chat, Attach or Focus, Open in ▸, Refresh pull requests, Move Thread, and Archive. An archived Thread offers Unarchive and Chat. Move with ↑ ↓, open Open in ▸ with →, run an item with Enter or a click, and close the menu with Esc. Open in ▸ lists your [named layouts](../reference/config.md#named-layouts), such as `float`, and opens the Thread through the one you pick, this time only.

Archive, from the menu or `X`, asks on the status line first, since archiving stops the Thread and its children, and fails the Messages and Requests waiting on them. Press `y` to archive, or `n` to keep it. If another child joined or left in the meantime, nothing is archived, and it asks again about the Threads that would go now. An archive that closes TUIs takes a moment. If you have opened something else by then, a notice tells you instead: press `X` to be asked again.

### Move a Thread

Drag a Thread's row to change its order among its siblings. The Threads below it go along. Let go anywhere on another row, its name included: going up, it goes above the sibling that row is in, and going down, below it. Above the first sibling it goes first, and below the last one, last. `↑` marks the Thread it would go above.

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
m1 lead → general-1 running 4m Add tests for the date parser in src/dates.ts.
m2 lead → reviewer-1 running 1m Review the date parser tests
m6 general-1 → lead queued 30s Should the parser accept two-digit years?
```

Add `--all` to include Requests that ended. For an ended Request, the age says how long it ran, such as `ran 39s`.

## 7. Read your inbox

Press `i` or Tab. The Inbox tab lists every open attention item in the projects shown, in two groups. **For you** holds what only you can answer: [approvals](../reference/glossary.md#approval) (`■`), then [questions](../reference/glossary.md#question) (`?`), then Messages Threads sent you (`»`). **Problems** holds the rest, such as a spent Wake budget (`⏸`) or a failed turn (`✗`). Older items come first in each group.

```text
 Regent · demo   Fleet  Inbox 4 · 1 new                              1 Message · 2 to answer · 1 problem
──────────────────────────────────────────────────────────────────────────────────────────────────────
 For you · 3 · 1 new
  ■  reviewer-1  Bash: {"command":"vp test run test/dates.test.ts"}                                 1m
  ?  general-1   Should the parser accept two-digit years?                                         30s
▌ »• lead        The date parser tests pass. Ready for you to merge.                                2m
 Problems · 1
  ✗  band-dots   claude exited 1                                                                   20m
…
──────────────────────────────────────────────────────────────────────────────────────────────────────
 » lead  message · 2m   open inbox
 The date parser tests pass. Ready for you to merge.
──────────────────────────────────────────────────────────────────────────────────────────────────────
 r reply  x mark read  C Chat  i tree  a show read  ? help  q quit                     ctrl+p commands
```

Select an item to see its details beside the list or underneath it. Check the command and its working directory before you allow a call. If the details are cut off, press `C` to review the call in chat. `y` and `Y` work only while the whole call is in view.

| Key       | Action                                                                                                      |
| --------- | ----------------------------------------------------------------------------------------------------------- |
| y         | Allow the approval's call                                                                                   |
| Y         | Allow it, and [calls like it](./triage.md#_2-answer-approvals) for the rest of the [harness session](../reference/glossary.md#harness-session) |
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

`r` and `d` open a line to type in:

```text
 Reply to lead › Merged. Retry band-dots now, and archive the reviewer when it's done.█
 Enter send  Esc cancel
```

Enter sends it, and Esc closes it without sending anything. While it's open, every other key, `q` included, is text, and pasted text never acts as a key. The status line then says `Sent`, or why it failed.

A `•` marks an item that is new to you. A question, an approval or a problem stops being new once you choose it here and its details stay in view for a moment, or once you see a question or approval in chat. It stays in the list and in the counts until it's resolved, and looking never answers or allows anything. What you've seen is kept for every TUI and your next visit.

A Message stays new until it's read. Moving the selection never reads one. It is read, and leaves the Inbox tab until you press `a`, when you reply to it with `r`, press `x`, run `regent inbox`, or see it in chat. Attaching reads every Message that Thread sent you, once its TUI opens.

## 8. Act on what you see

The TUI stops a Thread only when you confirm Archive. For a `!` badge or a `■` mark, press `i` to see what needs you. To work through everything, see [Triage after being away](./triage.md).
