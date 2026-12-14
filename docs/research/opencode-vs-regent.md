# OpenCode's TUI versus regent's, before the command palette

Written 2026-12-14 as background research for the palette, Settings and slash work. It decides nothing and opens no tickets.

- **OpenCode** was read at commit [`5b98f6f`](https://github.com/anomalyco/opencode/tree/5b98f6f4ca3a928824fd489440b49a688b6d8090), in `packages/tui` and the config service in `packages/cli`.
- **regent** was read at commit [`0808131`](https://github.com/bswan0002/regent/tree/08081311968d0d75b784102c9a7016396add10b7).

Each claim is one of three kinds. **Source** is the default: the linked lines say it. **Observed** means I ran it and saw it. **Inference** means I concluded it. [How this was checked](#how-this-was-checked) has the setup and what I did not test.

## Summary

Take OpenCode's structure and leave its three separate pickers.

1. **Build one command registry first.** OpenCode declares a command once, and the palette, keys, slash list and footer all read it. regent's `BINDINGS` is close, but Chat is not in it, so a palette built today would need a second list.
2. **Keep Ben's single palette.** OpenCode splits commands, sessions, and recent sessions with projects over three dialogs. Its "Open" dialog already has the order the brief wants: what needs you, then recent.
3. **Let the palette own the keyboard, and let approvals arrive behind it.** OpenCode does this well. Do not copy what follows: there, a second Esc rejects the approval.
4. **"Recent" has no data yet.** The Fleet stream sends `createdAt` but no last activity.
5. **A click cannot reach regent while mouse reporting is off.** The brief's "clickable even mouse off" needs another reading.
6. **Settings needs a TOML editor that regent does not have.** OpenCode's JSONC writer is a good model, with one bug to avoid: it replaces a symlinked config with a regular file.

## Palette and session switching

OpenCode has three surfaces:

| Surface                                                                                                                                                    | Key      | Holds                                             | Empty query                                     |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ------------------------------------------------- | ----------------------------------------------- |
| [Commands](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/component/command-palette.tsx#L94-L158)    | Ctrl+P   | Commands and settings                             | Suggested commands, then every command by group |
| [Sessions](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/component/dialog-session-list.tsx#L53-L96) | Ctrl+X L | Root sessions, searched on the server, 50 at most | By date, pinned first                           |
| [Open](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/component/dialog-open.tsx#L158-L206)           | Ctrl+O   | Sessions and projects                             | Sessions that need you, then recent, 8 or more  |

The command palette finds a session only by [its exact ID](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/component/command-palette.tsx#L34-L38).

"Open" is the closest counterpart to the brief:

- It sorts sessions that need attention first, then by [last update](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/component/dialog-open.tsx#L169-L174).
- An empty query leaves out sessions already open in tabs unless they need you. Typing [widens the list to every session](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/component/dialog-open.tsx#L196-L206).
- Once you move the selection, a refresh [keeps it on the same row](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/component/dialog-open.tsx#L343-L349).
- It leaves out the current session, even one with an approval waiting. Observed: Ctrl+O over that session's approval listed no session at all.

regent has no palette. Its Fleet tree and Inbox are the switchers, and `n` selects [the next Thread that needs you](https://github.com/bswan0002/regent/blob/08081311968d0d75b784102c9a7016396add10b7/src/tui/fleetModel.ts#L215). From Chat you leave with Esc first. Two things stand in the way of switching directly (inference):

- `visitThread` [returns early](https://github.com/bswan0002/regent/blob/08081311968d0d75b784102c9a7016396add10b7/src/tui/App.ts#L588) during a visit.
- `Chat` is rendered [without a React key](https://github.com/bswan0002/regent/blob/08081311968d0d75b784102c9a7016396add10b7/src/tui/App.ts#L1183-L1198), so a new visit would inherit the old one's scroll, target and pending choice.

OpenCode avoids the second by [keying the session view by session](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/app.tsx#L1491).

## Search and ranking

OpenCode's lists use [fuzzysort](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/ui/dialog-select.tsx#L230-L237) over title, category and search text, with the title counted twice. Attention and recency do not affect a search. Results become [one flat list](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/ui/dialog-select.tsx#L241), and each row then names its group at the right. Every new query [selects the first result](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/ui/dialog-select.tsx#L395-L405).

The slash list accepts any fuzzy score ([threshold 0](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/component/prompt/autocomplete.tsx#L577)). Observed: `/se` showed `/settings` and `/sessions`, then `/new`, `/mcps`, `/clear` and other poor matches.

Inference, for regent: mixing Threads and commands in plain fuzzy scoring would let a long Thread summary outrank `Settings` for "sett". Rank by match tier first (exact, prefix, start of a word, substring, fuzzy). Break ties by needs-you, then recent, then commands. Match names, titles and aliases before summaries.

## One registry of commands

An OpenCode command has [an ID, title, group, enabled test, keys, palette flag, slash name with aliases, and `run`](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/plugin/src/tui/context.ts#L412-L438). A view registers a [layer](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/context/keymap.tsx#L224-L232) while it is mounted. From that one declaration:

- The palette lists only [commands reachable now](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/context/keymap.tsx#L379-L385).
- The slash list takes [those with a slash name](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/component/prompt/autocomplete.tsx#L484-L494).
- Hints show the key [the user configured](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/context/keymap.tsx#L335-L340).
- A [mode stack](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/context/keymap.tsx#L478-L500) turns off the base keys while a dialog is open.

regent's [`BINDINGS`](https://github.com/bswan0002/regent/blob/08081311968d0d75b784102c9a7016396add10b7/src/tui/bindings.ts#L303) already feeds dispatch, footer and help for the Fleet, Inbox, menu and composer. It lacks an ID, search words, aliases and slash names. Chat is outside it, with its own [key handling](https://github.com/bswan0002/regent/blob/08081311968d0d75b784102c9a7016396add10b7/src/tui/Chat.ts#L611-L711), [hints](https://github.com/bswan0002/regent/blob/08081311968d0d75b784102c9a7016396add10b7/src/tui/Chat.ts#L800-L818) and [static key list](https://github.com/bswan0002/regent/blob/08081311968d0d75b784102c9a7016396add10b7/src/tui/chatFrame.ts#L214-L235).

Two facts about Ctrl+P today:

- [`keyOf`](https://github.com/bswan0002/regent/blob/08081311968d0d75b784102c9a7016396add10b7/src/tui/bindings.ts#L48-L67) ignores Ctrl except in Ctrl+C, so a Ctrl+letter acts as the bare letter. Observed: Ctrl+P in the Fleet ran `p`, the project scope toggle.
- In Chat, Ctrl+P and Ctrl+N [move the caret a line](https://github.com/bswan0002/regent/blob/08081311968d0d75b784102c9a7016396add10b7/src/tui/chatEditor.ts#L248) (observed for Ctrl+P). Retiring only Ctrl+P leaves Ctrl+N unpaired.

## Dialogs

| Concern        | OpenCode                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | regent today, and what follows                                                                                                                                                                             |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Stacking       | [One dialog at a time](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/ui/dialog.tsx#L507-L528): `replace`, no push. "Back" reopens the parent.                                                                                                                                                                                                                                                                                              | Menu, help, composer and archive question have [a fixed precedence](https://github.com/bswan0002/regent/blob/08081311968d0d75b784102c9a7016396add10b7/src/tui/App.ts#L803-L812). One modal slot is enough. |
| Dimming        | A [translucent backdrop](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/ui/dialog.tsx#L94-L98). Observed: white text fell to `#696969`.                                                                                                                                                                                                                                                                                                     | Ink has no opacity. Redraw the view under the palette dimmed, as regent does for [a lost Daemon](https://github.com/bswan0002/regent/blob/08081311968d0d75b784102c9a7016396add10b7/src/tui/App.ts#L1231).  |
| Position       | Centred across, top at [a quarter of the height](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/ui/dialog.tsx#L56-L60).                                                                                                                                                                                                                                                                                                                     | The [context menu](https://github.com/bswan0002/regent/blob/08081311968d0d75b784102c9a7016396add10b7/src/tui/menu.ts#L1-L9) already draws and hit-tests one set of boxes. Use that pattern.                |
| Focus          | [Saves the focused element](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/ui/dialog.tsx#L508-L511), then [restores it](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/ui/dialog.tsx#L432-L449). The prompt [cannot take focus](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/component/prompt/index.tsx#L836-L848) meanwhile. | Keys go [to Chat first](https://github.com/bswan0002/regent/blob/08081311968d0d75b784102c9a7016396add10b7/src/tui/App.ts#L839). The palette must come before it, and Chat must stay mounted.               |
| Mouse          | Pointer selects, release runs, click outside closes. [Ending a text selection](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/ui/dialog.tsx#L105-L111) does not close it.                                                                                                                                                                                                                                                                   | The menu has the parts. Add the palette to [`clickable`](https://github.com/bswan0002/regent/blob/08081311968d0d75b784102c9a7016396add10b7/src/tui/App.ts#L1062-L1068).                                    |
| Resize         | The list is [half the height, less six rows](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/ui/dialog-select.tsx#L282). Observed: at 52×18 it kept three rows and the draft.                                                                                                                                                                                                                                                                | Keep query and selection. regent already ignores [clicks from before a resize](https://github.com/bswan0002/regent/blob/08081311968d0d75b784102c9a7016396add10b7/src/tui/mouse.ts#L139-L146).              |
| Same key again | Observed: Ctrl+P inside the palette moves up, and wraps from the first row to the last.                                                                                                                                                                                                                                                                                                                                                                                                           | Surprising for the key that opened it. See [decision 4](#decisions-for-ben).                                                                                                                               |

### An approval arrives while the palette is open

OpenCode draws the approval [in place of the prompt](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/routes/session/index.tsx#L1928-L1940), behind the dialog. Its keys [work only in base mode](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/routes/session/permission.tsx#L441-L497), so the palette keeps the keyboard. [Tests](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/test/cli/tui/form.test.tsx#L918) cover the same case for questions.

Observed, with a draft in the prompt and "sett" in the palette: the approval appeared, dimmed, and the query stayed. Esc closed only the palette. **A second Esc rejected the call and interrupted the turn.** The draft came back afterwards.

regent's Chat is safer. An approval needs `y`, `Y` or `d`, then Enter, and Esc only takes the choice back. Keep that, and make the palette clear any pending choice when it opens. After Esc closes the palette, ignore repeats for a moment, as regent does [when Chat closes](https://github.com/bswan0002/regent/blob/08081311968d0d75b784102c9a7016396add10b7/src/tui/App.ts#L846-L852). Otherwise a double Esc also leaves Chat.

## Visual language and footer

OpenCode's hint is `ctrl+p commands`: the key in normal text, [the word muted](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/feature-plugins/prompt/footer.tsx#L116-L127). That is the look the brief asks for. Three differences:

- **It is not clickable.** It has no mouse handler, and a click did nothing (observed). The count of running subagents beside it [is clickable](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/feature-plugins/prompt/footer.tsx#L71-L77).
- It is hidden below [44 columns](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/feature-plugins/prompt/footer.tsx#L57), or when a setting turns hints off.
- It dims while the prompt does not own the keyboard.

regent's footer pins [`? help`](https://github.com/bswan0002/regent/blob/08081311968d0d75b784102c9a7016396add10b7/src/tui/footer.ts#L42-L45) at the right and gives keys the accent colour. A normal-coloured `ctrl+p` would look different from every hint beside it (inference). That works if it is the one fixed hint: pin it last, and let the other hints shrink first.

Chat shows a [clickable `? help`](https://github.com/bswan0002/regent/blob/08081311968d0d75b784102c9a7016396add10b7/src/tui/Chat.ts#L757) only [while the mouse is on](https://github.com/bswan0002/regent/blob/08081311968d0d75b784102c9a7016396add10b7/src/tui/Chat.ts#L888). With it off, `^T resume mouse` is all that remains (observed). `?` itself is text in Chat, so the palette hint should replace `? help` there.

## Settings and persistence

OpenCode declares settings [as data](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/component/dialog-config.tsx#L10-L28): title, category, path, default, values, labels and search words. The same list feeds Settings and [the palette](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/component/command-palette.tsx#L114-L123), where a setting opens the dialog at its row. Enter takes the next value, ←/→ step, and [each change saves at once](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/component/dialog-config.tsx#L452-L472).

[The save](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/cli/src/config/config.ts#L88-L115) locks, rereads the file, applies only the changed keys to the text, parses and validates the result, then renames a temporary file over the old one. The TUI also [watches the file](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/config/index.tsx#L374-L386) for outside edits.

Observed:

- "shortcut hints" in the palette opened Settings on that row. Enter hid the hint at once and wrote `"hints": false`.
- Line and block comments survived, but one inline object was reflowed onto several lines.
- Mouse off stopped mouse reporting at once.
- **With `cli.json` a symlink, saving replaced the link with a regular file** and left the target unchanged. [The rename](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/cli/src/config/config.ts#L41-L46) targets the link's path. Anyone who links their config from a dotfiles repo loses the link.

regent reads [`[tui]`](https://github.com/bswan0002/regent/blob/08081311968d0d75b784102c9a7016396add10b7/src/config/Config.ts#L90-L96) from TOML and has no hints or mouse key. `open` and `click` are [reread at each visit](https://github.com/bswan0002/regent/blob/08081311968d0d75b784102c9a7016396add10b7/src/tui/App.ts#L593), so a change to them applies without new work. Nothing in regent edits an existing TOML file, and its parser, `smol-toml`, does not keep comments. The writer needs to:

- set, add **and delete** a key, since click "same as Enter" is [an absent `click`](https://github.com/bswan0002/regent/blob/08081311968d0d75b784102c9a7016396add10b7/src/config/Config.ts#L414-L418);
- create the file or the `[tui]` table if it is missing;
- keep comments and layout, and refuse to save over a file that does not parse;
- lock, validate, and rename over the **resolved** path.

Candidate libraries are `@decimalturn/toml-patch` and `@rainbowatcher/toml-edit-js`. Both are MIT-licensed on npm. I tested neither.

## Composer: slash and @

**Slash.** The list is [positioned above the prompt](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/component/prompt/autocomplete.tsx#L874-L880) and the prompt does not move (observed). It shows at most ten rows, or [as many as fit](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/component/prompt/autocomplete.tsx#L842-L847). It opens only for [a `/` at the very start](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/component/prompt/autocomplete.tsx#L825-L830), and closes at [the first space](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/component/prompt/autocomplete.tsx#L810-L818).

Choosing a command [removes only the `/word`](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/component/prompt/autocomplete.tsx#L762-L770), then runs it, so the rest of the draft stays. An unknown name is sent as ordinary text: observed with `/zzz foo`.

regent has no slash handling. `/attach` is text (observed). The plan fits, with two cautions (inference):

- Match prefixes and aliases only. With three commands, fuzzy matching would offer `/attach` for text meant for the agent.
- regent's names hide any harness command of the same name. Keep the list short. Treat `/attach now please` as text, because it has a space.

**Drafts.** OpenCode keeps [one draft per session in memory](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/component/prompt/draft-stash.ts#L10). regent keeps one per Thread and target. Observed: a draft returned after I visited another Thread. regent [drops the oldest past 12](https://github.com/bswan0002/regent/blob/08081311968d0d75b784102c9a7016396add10b7/src/tui/chatDrafts.ts#L91-L97), which fast switching will reach sooner. Evict empty fields first. The Inbox composer's text is [separate state](https://github.com/bswan0002/regent/blob/08081311968d0d75b784102c9a7016396add10b7/src/tui/App.ts#L294) and needs its own handling.

**@, later.** OpenCode puts [skills, references and agents](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/component/prompt/autocomplete.tsx#L559-L562) in one list with files. Files arrive [already ranked](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/component/prompt/autocomplete.tsx#L555-L557) from the server. A choice is stored as [a typed part of the message](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/component/prompt/autocomplete.tsx#L173-L180), not only text. Inference: regent would need a file search in the Thread's workspace, a skill list per harness, and typed parts in Messages. Keep the popup generic now, and leave the rest.

## Adopt, adapt, depart, defer

|            | Pattern                                                                                       | For regent                                                                      |
| ---------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| **Adopt**  | One command declaration for every surface                                                     | Extend `BINDINGS` with ID, search words, aliases and slash name. Bring Chat in. |
| **Adopt**  | Only reachable commands are listed                                                            | Reuse each binding's `when` and `shown`.                                        |
| **Adopt**  | A dialog owns the keyboard, and approvals wait behind it                                      | As above.                                                                       |
| **Adopt**  | Selection survives live updates                                                               | Select by key, not index.                                                       |
| **Adopt**  | Settings as data, searchable in the palette, saved at once                                    | Three rows to start: Enter, Click, Shortcut hints.                              |
| **Adopt**  | `/word` removed on choice, and unknown names pass through                                     | `/attach`, `/settings`, `/keys`.                                                |
| **Adapt**  | "Open" ordering                                                                               | One palette: needs you, recent, commands.                                       |
| **Adapt**  | Fuzzy ranking                                                                                 | Match tiers first, then needs-you and recency.                                  |
| **Adapt**  | Translucent backdrop                                                                          | Redraw the view dimmed.                                                         |
| **Adapt**  | Locked, validated config edit                                                                 | TOML, with key deletion and symlinks respected.                                 |
| **Adapt**  | Key normal, word muted                                                                        | Only for the pinned palette hint.                                               |
| **Depart** | Three pickers                                                                                 | One.                                                                            |
| **Depart** | Hint is not clickable                                                                         | Make it clickable.                                                              |
| **Depart** | Esc rejects an approval, Enter allows it                                                      | Keep regent's choose, then confirm.                                             |
| **Depart** | Ctrl+P moves up inside the palette                                                            | Close it.                                                                       |
| **Depart** | Any fuzzy score in the slash list                                                             | Prefix and alias only.                                                          |
| **Defer**  | `@`, configurable keys, leader key, which-key panel, tabs, plugins, themes, use-based ranking | None is needed for the palette.                                                 |

## Patterns easy to overlook

- **The session lists show why a session needs you.** The gutter has [`!` for an approval and `?` for a question](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/component/dialog-session-list.tsx#L337-L355). regent's stream already sends [`attentionKinds`](https://github.com/bswan0002/regent/blob/08081311968d0d75b784102c9a7016396add10b7/src/threads/operations.ts#L130).
- **An empty result offers a next step:** ["No matches · search all sessions with …"](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/component/dialog-open.tsx#L427-L430).
- **A failed search does not crash the TUI.** It [returns an empty list with the error](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/component/dialog-session-list.tsx#L90-L94). regent's palette should still open while the Daemon is lost, and say which commands cannot run.
- **Aliases belong to the command**, so `/keys`, `/help` and `/shortcuts` can share one entry with the palette's search words.
- **Nothing opens over work in progress.** Release notes appear only [on an idle home screen with no draft](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/app.tsx#L766-L768).
- **Opening the same dialog twice does nothing**, through [a key on the dialog](https://github.com/anomalyco/opencode/blob/5b98f6f4ca3a928824fd489440b49a688b6d8090/packages/tui/src/app.tsx#L863-L868).

## Decisions for Ben

In order of how much they block. Each has a recommendation to use if there is no answer.

1. **What does "recent" mean?** The stream's [`ThreadView`](https://github.com/bswan0002/regent/blob/08081311968d0d75b784102c9a7016396add10b7/src/threads/operations.ts#L140-L141) has no last-activity time. _Recommend:_ the Daemon adds one, from the Thread's latest turn or Message. The alternative, what you last visited in this TUI, is cheaper but is empty at each start.
2. **What does "clickable even mouse off" mean?** Ctrl+T tells the terminal [to stop sending clicks](https://github.com/bswan0002/regent/blob/08081311968d0d75b784102c9a7016396add10b7/src/tui/mouse.ts#L33-L34) so it can select text itself. _Recommend:_ the hint stays visible with the mouse off, beside `^T resume mouse`, and is clickable whenever the mouse is on.
3. **How wide is "search all"?** _Recommend:_ live Threads in every project, whatever the tree's scope, with the project named on each row. Archived Threads come later, because the stream sends them only [when asked](https://github.com/bswan0002/regent/blob/08081311968d0d75b784102c9a7016396add10b7/src/tui/App.ts#L309).
4. **What does Ctrl+P do when something is already open?** _Recommend:_ in the palette, close it. Over help, the menu or the archive question, close that and open the palette. In the Inbox composer, open over it and keep the text.
5. **What happens to `open = "peek"` and `click = "peek"`?** _Recommend:_ remove both, since Peek moves to the palette and CLI. A config that still says `peek` should get a clear error that names the replacement.
6. **What does Enter do from Chat, and where does Esc then go?** _Recommend:_ Enter follows `open`, exactly as in the tree. With `chat`, it switches directly, and Esc still returns to the Fleet or Inbox row you first came from. Choosing the current Thread only closes the palette.
7. **What does "hints off" hide?** _Recommend:_ the row hints and `ctrl+p commands`, but never a confirmation (`↵ deny`, `Esc cancel`) or `^T resume mouse`. `/settings` and Ctrl+P remain the way back.

Smaller defaults I would take without asking:

- Keep Ctrl+N in the composer only if something else needs it. Otherwise retire it with Ctrl+P.
- Treat `?` in the palette and Settings as search text.
- Open Settings in place of the palette. Esc closes it and does not go back.

Inference, on order: the first ticket should be the registry, with Chat's keys in it and Ctrl+letters told apart from letters. The palette, `/keys` and the slash list all rest on it.

## How this was checked

**OpenCode, run.** I ran the pinned source with its own home and config directories, a fake model on localhost, and a Python terminal emulator at 100×30, 100×36 and 52×18. It ran as a development build, which adds a debug bar.

**regent, run.** I ran it at 80×24 with a scratch state directory and three idle Threads. No harness was started.

**Not tested:**

- Any real terminal, Rex included. Whether Rex or a terminal takes Ctrl+P first is unknown.
- The Kitty keyboard protocol, real model providers, and OpenCode's `@` list.
- OpenCode keeping a draft across a session switch. My one attempt was inconclusive, so that claim is from source.
- How each harness treats a Message that starts with `/`.
- Either TOML library.
- Windows, accessibility, and speed with many Threads.

Colours and layout come from the emulator's cells, not screenshots. A script checked that every linked line range exists at its pinned commit. I read the linked lines, but the script does not prove that they support the claim.
