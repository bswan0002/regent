# regent tui redesign

> Since #891 there are no settled Threads, so the settled folds and the `s` and `u` keys below are gone. See [ADR-0027](../adr/0027-a-thread-is-live-until-it-is-archived.md). The rest is kept as written.

Written 2026-12-04 by the `tui-design` worker. Ben approved the design and every recommendation in it on 2026-12-04. This is the spec that workers build from. The review page is at https://claude.ai/artifact/1D5BqKc39Aj2oMoPhJHQoM; it shows the same screens in colour.

Every screen below is a frame rendered by Ink's test renderer. "Now" is regent's own `App` at `8935032`. "Proposed" is a throwaway Ink prototype that reuses regent's `treeRows` and uses only Ink 8 features: `Text` colour, background, bold, dim, and italic, `Box`, and absolute positioning. All frames draw the same sample fleet of 13 Threads in 2 projects. The fleet is invented. The frames are plain text here, so colour and the selected row's tint don't show; the `▌` at the left edge marks the selected row.

## Summary

`regent tui` today is a nine-column table that runs off the right edge below 140 columns, and its key hints end in `…`. The redesign has six parts:

- **Rows** lead with a state glyph and the Thread's name, and add facts by priority as width allows ([Rows](#rows)).
- A **detail pane or strip** shows the selected Thread: what it serves, what it needs from you, and the command that resolves it ([Detail](#detail)).
- **Key hints** are built from the selected row and fitted by a ladder that never cuts a hint, with `? help` always present ([Key bindings and footer](#key-bindings-and-footer)).
- An **Inbox view**, one key away, lists your Messages, questions, approvals, and problems. You answer each one there ([Inbox](#inbox)).
- The **header, status line, and states** say what is happening and what to do next ([Header](#header), [Status line and states](#status-line-and-states)).
- **Colour** comes from a few semantic roles over the terminal's own palette ([Theme](#theme)).

## Contents

- [Today](#today)
- [Layout](#layout)
- [Proposed, at each width](#proposed-at-each-width)
- [Header](#header)
- [Rows](#rows)
- [Detail](#detail)
- [Key bindings and footer](#key-bindings-and-footer)
- [Status line and states](#status-line-and-states)
- [Inbox](#inbox)
- [Theme](#theme)
- [Testing](#testing)
- [Principles and sources](#principles-and-sources)
- [Decided (2026-12-04)](#decided-2026-12-04)
- [Tickets](#tickets)

## Today

Six problems:

1. **It needs 140 columns.** At 80 columns the table stops after STATE, so SERVING, which says what each Thread is doing, never shows. At 100, WORKSPACE is cut mid-branch.
2. **Hints are cut, not fitted.** At 80 the footer ends at `←→ space f…`, so `a`, `p`, and `q` never show. At 48 there are no hints at all.
3. **Colour says little.** Most cells use the default weight and colour. The selection uses inverse video, which removes the state colour from the selected row.
4. **Attention is only a count.** `!1` says something needs you, but not what or how to fix it.
5. **Your inbox isn't here.** Messages Threads send you, their questions, and their approvals are reachable only through `regent inbox`, `regent attention`, `regent answer`, and `regent approve` in a shell. The INBOX column counts something else: Messages waiting to be delivered to that Thread.
6. **Nothing explains itself.** The narrow mode's `◌` and `■` are explained only in the docs, and there is no help screen.

**Now, 48 columns**

```text
Regent · regent
▾ regent (7)
  ▾ lead ● !1
›   ▾ tui-design ●
        tui-research-agents ●
        tui-research-narrow ◐
    ▾ fix-peek-scroll ■ !1
        reviewer-1 ○
      band-dots ◌ !1
    ▸ 2 settled
  ▸ settled (2)






Attention: 3 open
```

**Now, 60 columns**

```text
Regent fleet · Project regent
  THREAD                     ROLE      HARNESS  MODE      S…
▾ regent (7)
  ▾ lead                     lead      claude   attached  w…
›   ▾ tui-design             worker    claude   headless  w…
        tui-research-agents  explorer  pi       headless  w…
        tui-research-narrow  explorer  pi       headless  w…
    ▾ fix-peek-scroll        worker    claude   headless  b…
        reviewer-1           reviewer  pi       headless  i…
      band-dots              worker    claude   headless  c…
    ▸ 2 settled
  ▸ settled (2)





Attention: 3 open  ·  ⏎ open  v peek  s settle  u unsettle …
```

**Now, 80 columns**

```text
Regent fleet · Project regent
  THREAD                     ROLE      HARNESS  MODE      STATE                …
▾ regent (7)
  ▾ lead                     lead      claude   attached  working              …
›   ▾ tui-design             worker    claude   headless  working              …
        tui-research-agents  explorer  pi       headless  working              …
        tui-research-narrow  explorer  pi       headless  waiting              …
    ▾ fix-peek-scroll        worker    claude   headless  blocked-on-approval  …
        reviewer-1           reviewer  pi       headless  idle                 …
      band-dots              worker    claude   headless  cut-off              …
    ▸ 2 settled
  ▸ settled (2)





Attention: 3 open  ·  ⏎ open  v peek  s settle  u unsettle  ↑↓ move  ←→ space f…
```

**Now, 100 columns**

```text
Regent fleet · Project regent
  THREAD                     ROLE      HARNESS  MODE      STATE                INBOX  WORKSPACE    …
▾ regent (7)
  ▾ lead                     lead      claude   attached  working              0                   …
›   ▾ tui-design             worker    claude   headless  working              0      regent/tui-de…
        tui-research-agents  explorer  pi       headless  working              0                   …
        tui-research-narrow  explorer  pi       headless  waiting              0                   …
    ▾ fix-peek-scroll        worker    claude   headless  blocked-on-approval  1      regent/fix-pe…
        reviewer-1           reviewer  pi       headless  idle                 0                   …
      band-dots              worker    claude   headless  cut-off              0      regent/band-d…
    ▸ 2 settled
  ▸ settled (2)





Attention: 3 open  ·  ⏎ open  v peek  s settle  u unsettle  ↑↓ move  ←→ space fold  a archived  p s…
```

**Now, 140 columns**

```text
Regent fleet · all projects
  THREAD                     ROLE      HARNESS  MODE      STATE                INBOX       WORKSPACE               !   SERVING
▾ regent (7)
  ▾ lead                     lead      claude   attached  working              0                                   !1
›   ▾ tui-design             worker    claude   headless  working              0           regent/tui-design           Design task, not a t…
        tui-research-agents  explorer  pi       headless  working              0                                       Research for a redes…
        tui-research-narrow  explorer  pi       headless  waiting              0                                       Research how good TU…
    ▾ fix-peek-scroll        worker    claude   headless  blocked-on-approval  1           regent/fix-peek-scroll  !1  Fix #540: peek loses…
        reviewer-1           reviewer  pi       headless  idle                 0
      band-dots              worker    claude   headless  cut-off              0           regent/band-dots        !1  Show attach state in…
    ▸ 2 settled
  ▸ settled (2)
▾ pi-package (2)
  ▾ style-pass               general   pi       headless  waiting              2 (1 held)                          !2
      footer-fit             general   pi       attached  working              0                                   !1  Make the footer fit …






Attention: 6 open  ·  ⏎ open  v peek  s settle  u unsettle  ↑↓ move  ←→ space fold  a archived  p scope  q quit
```

## Layout

The screen is one frame, top to bottom:

1. **Header**, one line, then a full-width `─` rule.
2. **Body**: the tree or the Inbox list. At 120 columns and wider, the body splits: the list on the left and a detail pane on the right, behind a dim `│`. The rules above and below the body draw `┬` and `┴` where the split meets them.
3. **Strip**, from 72 to 119 columns: a rule, then two or three lines about the selected row.
4. **Status line**, only while there is a message.
5. **Composer**, only while you write a reply or answer.
6. A rule, then the **footer**: one line of key hints.

| Width            | Body                       | Detail                                                     |
| ---------------- | -------------------------- | ---------------------------------------------------------- |
| 120 and wider    | List and pane side by side | Pane: 34% of the width, at least 40 and at most 52 columns |
| 72 to 119        | List                       | Strip under the list, two or three lines                   |
| Narrower than 72 | List                       | None                                                       |

The pane and the strip show only while the list keeps at least 8 rows. On a short pane the list wins (lazygit's portrait rule weighs height as well as width).

When one project is shown, its heading row is dropped, because the header names the project. In the all-projects view, each project gets a heading row.

## Proposed, at each width

The selected Thread is `tui-design` at 48, 60, and 80 columns, and `fix-peek-scroll` at 100 and 140. The 140-column frame shows every project.

**48 columns**

```text
 regent · regent   Fleet  Inbox 3   ●3 ◐1 ◌1 ■1
────────────────────────────────────────────────
  ● lead ◆ !1
▌ ├ ● tui-design                            12m
  │ ├ ● tui-research-agents                  9m
  │ └ ◐ tui-research-narrow                  9m
  ├ ■ fix-peek-scroll !1                    31m
  │ └ ○ reviewer-1
  ├ ◌ band-dots !1                           1h
  └ ▸ 2 settled
  ▸ settled · 2
────────────────────────────────────────────────
 ⏎ open  i inbox 3  v peek  n next !     ? help
```

**60 columns**

```text
 regent · regent   Fleet  Inbox 3               ●3 ◐1 ◌1 ■1
────────────────────────────────────────────────────────────
  ● lead ◆ !1
▌ ├ ● tui-design                                        12m
  │ ├ ● tui-research-agents                              9m
  │ └ ◐ tui-research-narrow                              9m
  ├ ■ fix-peek-scroll !1                                31m
  │ └ ○ reviewer-1
  ├ ◌ band-dots !1                                       1h
  └ ▸ 2 settled
  ▸ settled · 2
────────────────────────────────────────────────────────────
 ⏎ open  i inbox 3  v peek  s settle  n next !       ? help
```

**80 columns**

```text
 regent · regent   Fleet  Inbox 3                                   ●3 ◐1 ◌1 ■1
────────────────────────────────────────────────────────────────────────────────
  ● lead ◆ !1
▌ ├ ● tui-design  Design task, not a ticket: Ben finds regent tui hideou…   12m
  │ ├ ● tui-research-agents  Research for a redesign of a terminal UI (T…    9m
  │ └ ◐ tui-research-narrow  Research how good TUIs handle narrow termin…    9m
  ├ ■ fix-peek-scroll !1  Fix #540: peek loses its scroll position on re…   31m
  │ └ ○ reviewer-1
  ├ ◌ band-dots !1  Show attach state in the Claude band                     1h
  └ ▸ 2 settled
  ▸ settled · 2
────────────────────────────────────────────────────────────────────────────────
 tui-design  ● working  worker · claude · regent/tui-design
 lead · 12m  Design task, not a ticket: Ben finds regent tui hideous and wants…
────────────────────────────────────────────────────────────────────────────────
 ⏎ open  i inbox 3  v peek  s settle  ←→ fold  n next !  q quit          ? help
```

**100 columns**

```text
 regent · regent   Fleet  Inbox 3              ● 3 working  ◐ 1 waiting  ◌ 1 cut off  ■ 1 approval
────────────────────────────────────────────────────────────────────────────────────────────────────
  ● lead ◆ !1                                                                          claude
  ├ ● tui-design  Design task, not a ticket: Ben finds regent tui hideous and wants …  claude   12m
  │ ├ ● tui-research-agents  Research for a redesign of a terminal UI (TUI) called r…  pi        9m
  │ └ ◐ tui-research-narrow  Research how good TUIs handle narrow terminals            pi        9m
▌ ├ ■ fix-peek-scroll !1  Fix #540: peek loses its scroll position on resize           claude   31m
  │ └ ○ reviewer-1                                                                     pi
  ├ ◌ band-dots !1  Show attach state in the Claude band                               claude    1h
  └ ▸ 2 settled
  ▸ settled · 2
────────────────────────────────────────────────────────────────────────────────────────────────────
 fix-peek-scroll  ■ needs approval  worker · claude · regent/fix-peek-scroll
 ! Bash wants approval: vp test run test/peek.test.ts
   Approve with regent approve, or deny with regent deny.
────────────────────────────────────────────────────────────────────────────────────────────────────
 ⏎ open  i inbox 3  v peek  s settle  ←→ fold  n next !  p scope  a archived  q quit         ? help
```

**140 columns**

```text
 regent · all projects   Fleet  Inbox 6                                                ● 4 working  ◐ 2 waiting  ◌ 1 cut off  ■ 1 approval
───────────────────────────────────────────────────────────────────────────────────────────┬────────────────────────────────────────────────
 ▾ regent  7  ●3 !3                                                                        │ fix-peek-scroll  ■ needs approval
  ● lead ◆ !1                                                                 claude       │ worker · claude · claude-opus-5-5
  ├ ● tui-design  Design task, not a ticket: Ben finds regent tui hideous a…  claude   12m │ headless  ⎇ regent/fix-peek-scroll
  │ ├ ● tui-research-agents  Research for a redesign of a terminal UI (TUI)…  pi        9m │
  │ └ ◐ tui-research-narrow  Research how good TUIs handle narrow terminals   pi        9m │ REQUEST  from lead · 31m
▌ ├ ■ fix-peek-scroll !1  Fix #540: peek loses its scroll position on resize  claude   31m │ Fix #540: peek loses its scroll position on
  │ └ ○ reviewer-1                                                            pi           │ resize
  ├ ◌ band-dots !1  Show attach state in the Claude band                      claude    1h │
  └ ▸ 2 settled                                                                            │ NEEDS YOU  i to act
  ▸ settled · 2                                                                            │ ! Bash wants approval: vp test run
 ▾ pi-package  2  ●1 !3                                                                    │   test/peek.test.ts
  ◐ style-pass !2 ⏸1                                                          pi           │   Approve with regent approve, or deny with
  └ ● footer-fit ◇ !1  Make the footer fit at 50 columns                      pi        3m │   regent deny.
                                                                                           │
                                                                                           │ UNDELIVERED  1 Message to it · wake 5/5
                                                                                           │
                                                                                           │
                                                                                           │
───────────────────────────────────────────────────────────────────────────────────────────┴────────────────────────────────────────────────
 ⏎ open  i inbox 6  v peek  s settle  ←→ fold  n next needing you  p this project  a archived  q quit                                ? help
```

## Header

` regent · <project>   Fleet  Inbox 6        ● 3 working  ◐ 1 waiting  ◌ 1 cut off  ■ 1 approval`

- **Left**: `regent` in bold accent, the scope (the project's name, or `all projects`), then the two views as tabs. The active tab is bold, accent, and underlined; the other is muted. The Inbox tab carries the open item count in bold amber when it isn't 0.
- **Right**, in the Fleet view: state tallies, in three forms tried in order: `● 3 working  ◐ 1 waiting …`, then `●3 ◐1 ◌1 ■1`, then nothing. A tally for a state with no Threads is left out. Settled Threads aren't counted.
- **Right**, in the Inbox view: `2 Messages · 2 to answer · 2 problems`, or nothing when it doesn't fit.
- While the TUI connects, or when the scope has no Threads, the right side is empty.

A group moves to a shorter form, or is left out, as a whole. It is never cut. This is how Ben's pi style footer and pi's built-in footer treat their groups (see [Principles and sources](#principles-and-sources)).

## Rows

### Anatomy

```text
▌ ├ ■ fix-peek-scroll !1  Fix #540: peek loses its scroll position on resize           claude   31m
│ │ │ │               │   │                                                            │        │
a b c d               e   f                                                            g        h
```

| Mark | Part          | Rule                                                                                                                                                                                                                                     |
| ---- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a    | Selection bar | Accent `▌` on the selected row, which also gets a background tint. No inverse video anywhere, so state colours stay readable on the selected row.                                                                                        |
| b    | Tree guides   | `├ `, `└ `, `│ `, or two spaces per level, dim. Roots have no guide. A parent with children shows no `▾`: its guides show it is open.                                                                                                    |
| c    | State glyph   | `●` working (ok), `◐` waiting (info), `○` idle (muted), `◌` cut-off (warn), `■` blocked on approval (err), `✓` settled (faint). Shape alone carries the state under `NO_COLOR`.                                                          |
| d    | Name          | Default colour. Bold when selected or when the Thread has open attention items. Faint when settled.                                                                                                                                      |
| e    | Badges        | `+N` children folded away (muted); `◆` attached and running (accent); `◇` attach opening or closing (muted); `!N` open attention items (bold, err when one is an approval, else warn); `⏸N` Messages held by a spent Wake budget (warn). |
| f    | Request       | The summary of the Request the Thread serves, or its first line without one (#854), muted, ending in `…` when it doesn't fit.                                                                                                            |
| g    | Harness, role | Harness from 90 list columns, role from 110, each padded to the widest value shown, so they align as columns.                                                                                                                            |
| h    | Age           | Age of the served Request (`9m`, `1h`, `2d`), right-aligned in 4 columns.                                                                                                                                                                |

### Priority

Glyph, name, and badges always show. Optional facts are added from the right edge in this order while they fit: age (needs 6 free columns), harness (needs its width plus 12), role (its width plus 12). The Request text then takes the space left, if that is at least 14 columns. As the list narrows, they drop in reverse: role, harness, Request, age.

The Request text is the only thing in a row that ends in `…`, because the detail area shows it in full. Measure every width in terminal cells (`string-width`, which Ink already uses), not with `.length`.

There is one row renderer for every width. The separate narrow mode and the table's heading row go away.

### Folds

Settled Threads fold as they do now (#514), restyled:

- A parent's settled children fold into one line under it, `└ ▸ 2 settled`, in faint italics.
- A project's settled roots fold into `▸ settled · 2` at its bottom.
- An opened fold lists its Threads with `✓` glyphs.

A folded parent shows `+N`, and its `!` badge counts the open attention items of its whole subtree, so a fold never hides a request for input. In the all-projects view, each project heading rolls up the same way: `▾ regent  7  ●3 !3`.

**A settled fold, open, at 80 columns**

```text
 regent · regent   Fleet  Inbox 3                                   ●3 ◐1 ◌1 ■1
────────────────────────────────────────────────────────────────────────────────
  ● lead ◆ !1
  ├ ● tui-design  Design task, not a ticket: Ben finds regent tui hideou…   12m
  │ ├ ● tui-research-agents  Research for a redesign of a terminal UI (T…    9m
  │ └ ◐ tui-research-narrow  Research how good TUIs handle narrow termin…    9m
  ├ ■ fix-peek-scroll !1  Fix #540: peek loses its scroll position on re…   31m
  │ └ ○ reviewer-1
  ├ ◌ band-dots !1  Show attach state in the Claude band                     1h
▌ └ ▾ 2 settled
    ├ ✓ settle-key
    └ ✓ project-count
  ▸ settled · 2
────────────────────────────────────────────────────────────────────────────────
 ⏎ hide  i inbox 3  n next !  p scope  a archived  q quit                ? help
```

**Two parents folded, at 80 columns**

```text
 regent · regent   Fleet  Inbox 3                                   ●3 ◐1 ◌1 ■1
────────────────────────────────────────────────────────────────────────────────
  ● lead ◆ !1
▌ ├ ● tui-design +2  Design task, not a ticket: Ben finds regent tui hid…   12m
  ├ ■ fix-peek-scroll +1 !1  Fix #540: peek loses its scroll position on…   31m
  ├ ◌ band-dots !1  Show attach state in the Claude band                     1h
  └ ▸ 2 settled
  ▸ settled · 2
────────────────────────────────────────────────────────────────────────────────
 tui-design  ● working  worker · claude · regent/tui-design
 lead · 12m  Design task, not a ticket: Ben finds regent tui hideous and wants…
────────────────────────────────────────────────────────────────────────────────
 ⏎ open  i inbox 3  v peek  s settle  ←→ unfold  n next !  q quit        ? help
```

### The INBOX column goes

GLOSSARY defines a Thread's **inbox** as the Messages addressed to it that it hasn't received yet. `regent inbox` lists the Messages Threads sent **you**. Today's INBOX column shows the first a few lines above "Attention: N open", so `INBOX 0` reads as "nothing for me". In the TUI, "Inbox" means only yours:

- Rows show only held Messages, as `⏸N`.
- The detail area shows a Thread's own count as `UNDELIVERED  1 Message to it · wake 5/5`.
- GLOSSARY gains an entry for the user's inbox (the Messages Threads sent the user), so both senses are written down.

## Detail

The detail area follows the selection. Moving the selection never changes anything and never opens anything; Enter opens.

**Pane** (120 columns and wider), for a Thread:

1. Name in bold, then the state glyph and word in its colour.
2. `role · harness · model`, muted.
3. `◆ attached in Rex` or `headless`, then `⎇ <branch>` for an isolated workspace.
4. `REQUEST  from <requester> · <age>`, then the Request, wrapped with its line breaks kept, in the height the other parts leave (#853). When it doesn't fit, its last line ends in `…`. The requester `human` shows as `you`.
5. `NEEDS YOU  i to act`, then each open attention item: its `summary` after a bold `!`, and its `hint` in muted text, each wrapped to 2 lines.
6. `UNDELIVERED  N Messages to it · wake <left>/<budget>`.

For a fold line, the pane says how many settled Threads it holds and how to show them.

**Strip** (72 to 119 columns): line 1 is the name, the state glyph and word, and `role · harness · branch`. Then:

- With an attention item: its summary, then its hint, each clipped to one line.
- Otherwise: `<requester> · <age>` and the Request's first line, clipped.
- With neither: `No Request. Idle until a Message wakes it.`

Every value comes from the `fleet` stream the TUI already follows: `ThreadView` and `AttentionItemView` (`summary`, `hint`).

## Key bindings and footer

### One binding table

One table drives key handling, the footer, and the help overlay. Each binding has its keys, a label, an optional short label, a priority (0 is highest), the view it belongs to, and a predicate on the selected row. The footer and help read the same table, so a key can't be bound without a hint, or hinted without a binding.

| Keys | Fleet view                                              | Shown when                   | Priority |
| ---- | ------------------------------------------------------- | ---------------------------- | -------- |
| `⏎`  | open (`focus` when attached)                            | a Thread is selected         | 0        |
| `⏎`  | `show settled` / `hide settled` (short `show` / `hide`) | a fold line is selected      | 0        |
| `i`  | `inbox N`                                               | any item is open             | 0        |
| `v`  | peek                                                    | a Thread is selected         | 1        |
| `s`  | settle                                                  | a Thread in play is selected | 2        |
| `u`  | unsettle                                                | a settled Thread is selected | 1        |
| `←→` | fold / unfold                                           | the row has children         | 4        |
| `n`  | `next needing you` (short `next !`)                     | any Thread needs you         | 1        |
| `p`  | `all projects` / `this project` (short `scope`)         | always                       | 5        |
| `a`  | archived                                                | always                       | 6        |
| `r`  | reconnect now                                           | the Daemon is lost           | 0        |
| `q`  | quit                                                    | always                       | 3        |
| `?`  | help                                                    | always, reserved             | —        |

Bound but not hinted: `↑↓`/`jk` move, `h`/`l` fold or go to the parent, `Space` folds, `N` goes to the previous Thread that needs you, `g`/`G` go to the first and last row, `Tab` switches views, and `Esc` closes help or the composer when one is open and quits otherwise. Inbox bindings are under [Inbox](#inbox).

### Fitting the footer

1. Reserve `? help` at the right edge, with one space after it.
2. Try every hint with full labels, two spaces apart.
3. Try short labels.
4. With short labels, drop whole hints, lowest priority first, while that hint's priority is above 1.
5. If it still doesn't fit, show the remaining keys alone, one space apart.

A hint is placed or dropped whole. The footer never prints `…`. Keys are bold accent and labels are muted, as in pi's `keyHint`. This is the prototype's fitting function, trimmed:

```ts
const fitHints = (hints: Hint[], width: number): Seg[] => {
  const help = [key("?"), label(" help"), pad(1)];
  const room = width - 1 - cells(help) - 2;
  for (const short of [false, true]) {
    let kept = [...hints];
    while (kept.length > 0) {
      const segs = hintSegs(kept, { short });
      if (cells(segs) <= room) return justify(segs, help, width);
      if (!short) break;
      const drop = maxBy(kept, (hint) => hint.priority);
      if (drop.priority <= 1) break;
      kept = kept.filter((hint) => hint !== drop);
    }
  }
  return justify(hintSegs(kept, { keysOnly: true }), help, width);
};
```

The footer with `tui-design` selected, at each width:

```text
140 │  ⏎ open  i inbox 3  v peek  s settle  ←→ fold  n next needing you  p all projects  a archived  q quit                                ? help
100 │  ⏎ open  i inbox 3  v peek  s settle  ←→ fold  n next !  p scope  a archived  q quit         ? help
 80 │  ⏎ open  i inbox 3  v peek  s settle  ←→ fold  n next !  q quit          ? help
 64 │  ⏎ open  i inbox 3  v peek  s settle  n next !  q quit   ? help
 52 │  ⏎ open  i inbox 3  v peek  n next !         ? help
 40 │  ⏎ i v n                         ? help
 30 │  ⏎ i v n               ? help
```

Today:

```text
140 │ Attention: 6 open  ·  ⏎ open  v peek  s settle  u unsettle  ↑↓ move  ←→ space fold  a archived  p scope  q quit
100 │ Attention: 3 open  ·  ⏎ open  v peek  s settle  u unsettle  ↑↓ move  ←→ space fold  a archived  p s…
 80 │ Attention: 3 open  ·  ⏎ open  v peek  s settle  u unsettle  ↑↓ move  ←→ space f…
 60 │ Attention: 3 open  ·  ⏎ open  v peek  s settle  u unsettle …
 48 │ Attention: 3 open
```

### Help

`?` opens a key map over the body, grouped into Move, Act on the selected Thread, View, and Inbox, with a legend of every glyph. It uses two columns from 64 columns and one column below that. `?` or `Esc` closes it. Draw it as an absolutely positioned `Box` or in place of the body.

**`?` help at 80 columns**

```text
 regent · regent   Fleet  Inbox 3                                   ●3 ◐1 ◌1 ■1
────────────────────────────────────────────────────────────────────────────────
   ╭─ Keys ─────────────────────────────────────────────────────────────────╮
   │ Move                                    Inbox                          │
   │ ↑↓ jk  previous / next row              i Tab  fleet ⇄ inbox           │
   │ ←→ hl  fold / unfold, or to parent      y  Y   allow / for the session │
   │ n  N   next / previous that needs you   d      deny, with a reason     │
   │ g  G   first / last row                 r      reply, or answer        │
   │                                         x      mark a Message read     │
   │ Act on the selected Thread              b      reset the Wake budget   │
   │ ⏎      open its TUI (focus if open)     o      open its Thread         │
   │ v      peek at its live turns                                          │
   │ s      settle; select the next in play  Legend                         │
   │ u      unsettle                         ●  working                     │
   │                                         ◐  waiting on a Reply          │
   │ View                                    ○  idle                        │
   │ p      this project / all projects      ◌  cut off                     │
   │ a      show archived Threads            ■  needs approval              │
   │ r      reconnect to a lost Daemon now   ✓  settled                     │
   │ ?      this help                        ◆  attached in Rex             │
   │ q Esc  quit                             !2 items in your inbox         │
   │                                         »  a Message to you            │
   │                                         ?  a question for you          │
   ╰────────────────────────────────────────────────────────────────────────╯
     ? or Esc closes
────────────────────────────────────────────────────────────────────────────────
 Esc close help                                                          ? help
```

**`?` help at 48 columns**

```text
 regent · regent   Fleet  Inbox 3   ●3 ◐1 ◌1 ■1
────────────────────────────────────────────────
 ╭─ Keys ─────────────────────────────────────╮
 │ Move                                       │
 │ ↑↓ jk  previous / next row                 │
 │ ←→ hl  fold / unfold, or to parent         │
 │ n  N   next / previous that needs you      │
 │ g  G   first / last row                    │
 │                                            │
 │ Act on the selected Thread                 │
 │ ⏎      open its TUI (focus if open)        │
 │ v      peek at its live turns              │
 │ s      settle; select the next in play     │
 │ u      unsettle                            │
 │                                            │
 │ View                                       │
 │ p      this project / all projects         │
 │ a      show archived Threads               │
 │ r      reconnect to a lost Daemon now      │
 │ ?      this help                           │
 │ q Esc  quit                                │
 │                                            │
 │ Inbox                                      │
 │ i Tab  fleet ⇄ inbox                       │
 │ y  Y   allow / for the session             │
 │ d      deny, with a reason                 │
 │ r      reply, or answer                    │
 │ x      mark a Message read                 │
 │ b      reset the Wake budget               │
 │ o      open its Thread                     │
 │                                            │
 │ Legend                                     │
 │ ●  working                                 │
 │ ◐  waiting on a Reply                      │
 │ ○  idle                                    │
 │ ◌  cut off                                 │
 │ ■  needs approval                          │
 │ ✓  settled                                 │
 │ ◆  attached in Rex                         │
 │ !2 items in your inbox                     │
 │ »  a Message to you                        │
 │ ?  a question for you                      │
 ╰────────────────────────────────────────────╯
   ? or Esc closes
────────────────────────────────────────────────
 Esc close help                          ? help
```

## Status line and states

### Status line

The status line shows the last action's outcome on one line above the footer's rule, and only while there is one. The behaviour of #537 is the baseline: an `Opening …` status clears or changes when the fleet shows the Thread attached, cancelled, or detached, and an `attach-failed` item still replaces it with that item's summary.

- `◌` muted while an action runs, such as `◌ Opening tui-design…`.
- `✓` ok when it succeeds.
- `✗` err when it fails. The text is in the default colour and wraps rather than truncates, because it may be the only place the reason shows.
- The next key clears a success or busy message. A failure stays until the next action.

### States

- **Connecting**: the body says `◌ Connecting to the Daemon…`. The header shows no tallies, and the footer offers `p` and `q`.
- **No Threads**: the body says `No Threads in <project> yet.`, then `Start one with regent new <name> "<task>"`, then `or press p to see every project.`
- **Daemon lost**: a line under the header says `✗ Lost the Daemon: <reason>  · retrying in 4s`. The last tree stays, dimmed. The feed retries with backoff, and `r` retries at once. Today the TUI shows `Disconnected: …` once and stops. Unlike t3code's connection supervisor (`connection/supervisor.ts`), which brackets each attempt and reconnects inside it, a connection outlives the attempt that opened it: the TUI's commands go on it until the next connection replaces it and closes it. A reconnect never starts a Daemon, so one stopped on purpose stays stopped.

**Connecting, 80 columns**

```text
 regent · regent   Fleet  Inbox 3
────────────────────────────────────────────────────────────────────────────────
   ◌ Connecting to the Daemon…
────────────────────────────────────────────────────────────────────────────────
 p all projects  q quit                                                  ? help
```

**No Threads, 80 columns**

```text
 regent · regent   Fleet  Inbox 3
────────────────────────────────────────────────────────────────────────────────
   No Threads in regent yet.
   Start one with regent new <name> "<task>"
   or press p to see every project.
────────────────────────────────────────────────────────────────────────────────
 p all projects  q quit                                                  ? help
```

**Daemon lost, 80 columns**

```text
 regent · regent   Fleet  Inbox 3                                   ●3 ◐1 ◌1 ■1
────────────────────────────────────────────────────────────────────────────────
 ✗ Lost the Daemon: socket closed  · retrying in 4s
  ● lead ◆ !1
  ├ ● tui-design  Design task, not a ticket: Ben finds regent tui hideou…   12m
  │ ├ ● tui-research-agents  Research for a redesign of a terminal UI (T…    9m
  │ └ ◐ tui-research-narrow  Research how good TUIs handle narrow termin…    9m
  ├ ■ fix-peek-scroll !1  Fix #540: peek loses its scroll position on re…   31m
  │ └ ○ reviewer-1
────────────────────────────────────────────────────────────────────────────────
 r reconnect now  q quit                                                 ? help
```

**An attach fails, 80 columns**

```text
 regent · regent   Fleet  Inbox 3                                   ●3 ◐1 ◌1 ■1
────────────────────────────────────────────────────────────────────────────────
  ● lead ◆ !1
  ├ ● tui-design  Design task, not a ticket: Ben finds regent tui hideou…   12m
  │ ├ ● tui-research-agents  Research for a redesign of a terminal UI (T…    9m
  │ └ ◐ tui-research-narrow  Research how good TUIs handle narrow termin…    9m
  ├ ■ fix-peek-scroll !1  Fix #540: peek loses its scroll position on re…   31m
  │ └ ○ reviewer-1
▌ ├ ◌ band-dots !1  Show attach state in the Claude band                     1h
  └ ▸ 2 settled
  ▸ settled · 2
────────────────────────────────────────────────────────────────────────────────
 band-dots  ◌ cut off  worker · claude · regent/band-dots
 ! A delivery failed after every retry: claude exited 1
   Message it to retry: regent send band-dots "...".
 ✗ Couldn't open band-dots: the layout command exited 1 (rex: no such window)
────────────────────────────────────────────────────────────────────────────────
 ⏎ open  i inbox 3  v peek  s settle  n next !  p scope  q quit          ? help
```

## Inbox

### What it lists

The Inbox view lists every open attention item in scope, in two groups:

- **For you**: what only you can answer. Approvals (`approval-pending`) come first, then questions (`question-unanswered`), then Messages Threads sent you (`message-to-human`).
- **Problems**: every other kind, such as `headless-failure`, `wake-budget-spent`, `workspace-kept`, or `usage-limit`.

Within a group, older items come first. Each Message already raises a `message-to-human` item, so the Inbox count equals today's attention count and nothing is counted twice.

A row is the selection bar, the kind's glyph, the Thread's name padded to the widest name, the item's text (muted, ending in `…` when it doesn't fit), and the item's age. The glyphs are `■` approval (err), `?` question (bold info), `»` Message (bold accent), `⏸` spent budget (warn), and `✗` failure (err). Other problem kinds use `!` (warn).

| Item     | Text in its row      |
| -------- | -------------------- |
| Approval | `<tool>: <input>`    |
| Question | The question         |
| Message  | The Message's body   |
| Other    | The item's `summary` |

### How you reach it

- `i` or `Tab` switches between Fleet and Inbox.
- The header shows both views as tabs, with the count.
- In the Fleet view, `i inbox N` has priority 0, so the footer never drops it.
- On a Thread that needs you, `i` opens the Inbox at that Thread's oldest item.
- The TUI keeps reporting Rex Program Status `blocked` while any item is open, so Rex's tab, Activity sidebar, and notifications still flag it when the TUI is out of sight.

### How you act

The footer lists only the keys that apply to the selected item's kind:

| Item              | Keys                                                                         | Operation                                        |
| ----------------- | ---------------------------------------------------------------------------- | ------------------------------------------------ |
| Approval          | `y` allow, `Y` allow for the session, `d` deny (asks for an optional reason) | `ApprovalAnswer` (`decision`, `scope`, `reason`) |
| Question          | `r` answer                                                                   | `QuestionAnswer`                                 |
| Message           | `r` reply, `x` mark read                                                     | `MessageSend` to the sender, `HumanInboxRead`    |
| Spent Wake budget | `b` reset the budget, `r` message the Thread                                 | `WakeBudgetReset`, `MessageSend`                 |
| Any other         | `r` message the Thread, `v` peek                                             | `MessageSend`                                    |
| Any               | `o` open the Thread it is about, `i` back to Fleet, `a` show read Messages   | `thread.attach`                                  |

Deny is `d`, never `n`, so "next" muscle memory can't deny a tool call.

`r` opens a **composer**: one line above the footer's rule, `reply to <name> › <text>█`, wrapping as the text grows. `⏎` sends, and `Esc` cancels. While the composer is open, the footer shows only `⏎ send  Esc cancel`. A reply marks the Message read. The status line reports the outcome.

Moving the selection never marks anything read. A Message is read when you reply to it or press `x`, or (since #784) when you open its Thread and the TUI opens: your attach, from the TUI or `regent attach`, marks every unread Message that Thread sent you read. An agent's or a hook's attach, a failed open, and peeking with `v` mark nothing.

### Detail for an item

At 120 columns and wider, the pane shows the selected item in full:

- **Approval**: `■ <name> asks to run`, the tool name in bold accent, the full input, `in <cwd>`, then `FOR  <age> · from <requester>` and the Request it serves, then its keys.
- **Question**: `? <name> asks` and its age, the Thread's `project/name`, the full question, `It waits until you answer.`, then its keys.
- **Message**: `» From <name>` and its age, the Thread's `project/name`, the full body, then its keys.
- **Other**: the summary, then the hint, then its keys.

From 72 to 119 columns, the strip shows the item's first line, its kind and age, then up to 3 lines of its text.

### Data

The Daemon already has every operation. The Inbox needs no Daemon change:

| Need                      | Operation                                                                |
| ------------------------- | ------------------------------------------------------------------------ |
| Items and count           | The `fleet` stream, already followed                                     |
| Message bodies            | `HumanInbox`, queried when the view opens and when the item list changes |
| Mark read                 | `HumanInboxRead`; opening a Thread reads its Messages in the Daemon      |
| Approval details          | `ApprovalGet`                                                            |
| Allow or deny             | `ApprovalAnswer`                                                         |
| Answer a question         | `QuestionAnswer`                                                         |
| Reply or message a Thread | `MessageSend`                                                            |
| Reset a Wake budget       | `WakeBudgetReset`                                                        |

These are answers only you can give. The TUI sends each one only when you press its key on a selected item. Opening a Thread also marks read what it sent you (#784). It still never stops or archives a Thread, and never sends a Message by itself. This reverses spec #156's read-only rule for these actions only (decision 6).

**Inbox at 140 columns, an approval selected**

```text
 regent · all projects   Fleet  Inbox 6                                                               2 Messages · 2 to answer · 2 problems
───────────────────────────────────────────────────────────────────────────────────────────┬────────────────────────────────────────────────
 For you · 4                                                                               │ ■ fix-peek-scroll asks to run
▌ ■  fix-peek-scroll  Bash: vp test run test/peek.test.ts                               4m │
  ?  style-pass       Should the footer drop the cost segment below 60 columns, or w…   6m │ Bash
  »  lead             Opened PR #541 for the peek fix. CI is green and the reviewer …   4m │ vp test run test/peek.test.ts
  »  footer-fit       The footer fits at 50 columns now: the right group wraps onto …   2m │ in ~/wt/regent.fix-peek-scroll
                                                                                           │
 Problems · 2                                                                              │ FOR  31m · from lead
  ⏸  style-pass       Wake budget spent: 1 Message is held                             55m │ Fix #540: peek loses its scroll position on
  ✗  band-dots        A delivery failed after every retry: claude exited 1             20m │ resize
                                                                                           │
                                                                                           │ y allow  Y for session  d deny
                                                                                           │
                                                                                           │
                                                                                           │
                                                                                           │
                                                                                           │
                                                                                           │
                                                                                           │
───────────────────────────────────────────────────────────────────────────────────────────┴────────────────────────────────────────────────
 y allow  Y allow for session  d deny  o open Thread  i fleet  a read Messages  q quit                                               ? help
```

**Inbox at 80 columns, a question selected**

```text
 regent · all projects   Fleet  Inbox 6   2 Messages · 2 to answer · 2 problems
────────────────────────────────────────────────────────────────────────────────
 For you · 4
  ■  fix-peek-scroll  Bash: vp test run test/peek.test.ts                    4m
▌ ?  style-pass       Should the footer drop the cost segment below 60 co…   6m
  »  lead             Opened PR #541 for the peek fix. CI is green and th…   4m
  »  footer-fit       The footer fits at 50 columns now: the right group …   2m
 Problems · 2
  ⏸  style-pass       Wake budget spent: 1 Message is held                  55m
  ✗  band-dots        A delivery failed after every retry: claude exited 1  20m
────────────────────────────────────────────────────────────────────────────────
 ? style-pass  question · 6m ago
 Should the footer drop the cost segment below 60 columns, or wrap it onto a
 second line?
────────────────────────────────────────────────────────────────────────────────
 r answer  o open Thread  i fleet  a read Messages  q quit               ? help
```

**Replying to a Message, 80 columns**

```text
 regent · all projects   Fleet  Inbox 6   2 Messages · 2 to answer · 2 problems
────────────────────────────────────────────────────────────────────────────────
 For you · 4
  ■  fix-peek-scroll  Bash: vp test run test/peek.test.ts                    4m
  ?  style-pass       Should the footer drop the cost segment below 60 co…   6m
▌ »  lead             Opened PR #541 for the peek fix. CI is green and th…   4m
  »  footer-fit       The footer fits at 50 columns now: the right group …   2m
 Problems · 2
  ⏸  style-pass       Wake budget spent: 1 Message is held                  55m
  ✗  band-dots        A delivery failed after every retry: claude exited 1  20m
────────────────────────────────────────────────────────────────────────────────
 » lead  Message · 4m ago
 Opened PR #541 for the peek fix. CI is green and the reviewer found nothing
 blocking, so it's ready for you to merge. band-dots is still cut off; I'll
 retry it after the merge.
────────────────────────────────────────────────────────────────────────────────
 reply to lead › Merged. Retry band-dots now, and settle the reviewer when it's
                 done.
────────────────────────────────────────────────────────────────────────────────
 ⏎ send  Esc cancel                                                      ? help
```

**Inbox at 60 columns**

```text
 regent · all projects   Fleet  Inbox 6
────────────────────────────────────────────────────────────
 For you · 4
  ■  fix-peek-scroll  Bash: vp test run test/peek.tes…   4m
  ?  style-pass       Should the footer drop the cost…   6m
▌ »  lead             Opened PR #541 for the peek fix…   4m
  »  footer-fit       The footer fits at 50 columns n…   2m
 Problems · 2
  ⏸  style-pass       Wake budget spent: 1 Message is…  55m
  ✗  band-dots        A delivery failed after every r…  20m
────────────────────────────────────────────────────────────
 » lead  Message · 4m ago
 Opened PR #541 for the peek fix. CI is green and the
 reviewer found nothing blocking, so it's ready for you to
 merge. band-dots is still cut off; I'll retry it after th…
────────────────────────────────────────────────────────────
 r reply  x read  o open  i fleet  a read  q quit    ? help
```

**Inbox at 48 columns**

```text
 regent · all projects   Fleet  Inbox 6
────────────────────────────────────────────────
 For you · 4
▌ ■  fix-peek-scroll  Bash: vp test run t…   4m
  ?  style-pass       Should the footer d…   6m
  »  lead             Opened PR #541 for …   4m
  »  footer-fit       The footer fits at …   2m
 Problems · 2
  ⏸  style-pass       Wake budget spent: …  55m
  ✗  band-dots        A delivery failed a…  20m
────────────────────────────────────────────────
 ■ fix-peek-scroll  approval · 4m ago
 Bash: vp test run test/peek.test.ts  in
 ~/wt/regent.fix-peek-scroll
────────────────────────────────────────────────
 y allow  Y session  d deny  i fleet     ? help
```

## Theme

A theme module names roles, and each role maps to one of the terminal's 16 ANSI colours, so the TUI follows Rex's theme or any terminal's. The tints are the only truecolor values. The user's `[tui.colors]` (#880) can replace what some roles map to. For that, Chat has roles of its own, such as `code` and `link`, which look like `info` and `accent` until then.

| Role      | Ink colour           | Used for                                                        |
| --------- | -------------------- | --------------------------------------------------------------- |
| accent    | `blueBright`         | `regent`, the selection bar, `◆`, keys in hints, the active tab |
| text      | default              | Thread names; text in the detail pane                           |
| muted     | `gray`               | Request text in rows, hint labels, harness, ages                |
| faint     | `gray` + dim         | Guides, rules, settled rows, roles                              |
| ok        | `greenBright`        | `●` working, `✓` on the status line                             |
| info      | `cyanBright`         | `◐` waiting, `?` question                                       |
| warn      | `yellowBright`       | `◌` cut-off, `!N`, `⏸N`, the Inbox count                        |
| err       | `redBright`          | `■` approval, `!N` when one is an approval, `✗`                 |
| selection | `#2c313a` background | The selected row's tint                                         |

Rules:

- Colour the glyph, not the word or the row.
- Bold marks what to look at: the selected name, names that need you, and the header's `regent`.
- Dim marks structure: guides, rules, settled rows, and roles.
- Amber and red mean attention and failure, and nothing else uses them.
- Use only Unicode geometric shapes and box drawing (`● ◐ ○ ◌ ■ ✓ ◆ ◇ ⏸ » ▸ ▾ ▌ ├ └ │ ─ ┬ ┴`), no Nerd Font icons. Each is one cell wide in the fonts Rex might use.

## Testing

- **Width sweep.** Render the Fleet and Inbox views at every width from 30 to 140 columns with Ink's test renderer. Assert that no line is wider than the terminal, that no footer line contains `…`, and that `? help` is on the footer line, as Zellij's status-bar tests do.
- **Pure fitting.** The line, row, header, and footer fitting functions are pure functions of a width and a model. Test them without a frame.
- **Daemon effects.** Follow AGENTS.md: after a TUI command such as an approval, drain the world, then assert on Daemon state.

## Principles and sources

Five pi explorers did the research. Three surveyed agent managers, dashboard TUIs, and narrow terminals. Two read source code: one read Ben's pi-package and pi's own TUI, and one read the footers of Textual, Posting, Harlequin, gitui, gh-dash, superfile, and Gemini CLI. `pi:` paths are under `~/Dev/pi-package/node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/`.

| Principle                                       | What regent takes                                                     | Source                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------------------------------------- | --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Try shorter forms before dropping actions       | Footer ladder: full labels, short labels, drop by priority, keys only | [zellij first_line.rs](https://github.com/zellij-org/zellij/blob/HEAD/default-plugins/bars/src/status_bar/first_line.rs#L211-L316), [second_line.rs](https://github.com/zellij-org/zellij/blob/HEAD/default-plugins/bars/src/status_bar/second_line.rs#L253-L348)                                                                                                                                                                                        |
| Keep every hint whole                           | Hints are placed or dropped whole, never cut                          | `pi:tree-selector.js:1044–1075`, [gitui cmdbar.rs](https://github.com/gitui-org/gitui/blob/d7214eccb3cac52ce3f8d9ca18f218671821eeee/src/cmdbar.rs#L63-L123)                                                                                                                                                                                                                                                                                              |
| Reserve a slot for help                         | `? help` pinned right before any hint is placed                       | [lazygit keybindings menu](https://github.com/jesseduffield/lazygit/blob/HEAD/pkg/gui/controllers/options_menu_action.go#L17-L98); counter-examples: [gh-dash footer](https://github.com/dlvhdr/gh-dash/blob/38fca36ba753805ad2df3598e68ea5f0790425b7/internal/tui/components/footer/footer.go#L32-L108), [Textual footer](https://github.com/Textualize/textual/blob/5e5b7ef58b8c5572c13a3ff9027d756623661495/src/textual/widgets/_footer.py#L244-L327) |
| Show what applies now                           | Hints built from the selected row                                     | [Textual Footer](https://github.com/Textualize/textual/blob/HEAD/src/textual/widgets/_footer.py), [Helix infobox](https://github.com/helix-editor/helix/blob/HEAD/helix-term/src/keymap.rs#L57-L85)                                                                                                                                                                                                                                                      |
| Measure what will render                        | Widths in terminal cells with `string-width`                          | `pi-tui` `utils.js:285–339` (`visibleWidth`); [Gemini CLI textUtils.ts](https://github.com/google-gemini/gemini-cli/blob/52ea5bea1e915b078f7c2812279e4e5ed313ae71/packages/cli/src/ui/utils/textUtils.ts#L171-L245)                                                                                                                                                                                                                                      |
| Move or shorten a group whole                   | Header tallies and the header's right side                            | Ben's `~/Dev/pi-package/extensions/style/index.ts:273–306`; `pi:footer.js:149–249`                                                                                                                                                                                                                                                                                                                                                                       |
| Test every width                                | A width sweep from 30 to 140 columns                                  | [zellij width-sweep test](https://github.com/zellij-org/zellij/blob/HEAD/default-plugins/bars/src/render_tests/status_bar.rs#L332-L355)                                                                                                                                                                                                                                                                                                                  |
| Spend height only when it is free               | Pane and strip only while 8 list rows remain                          | [lazygit portrait rule](https://github.com/jesseduffield/lazygit/blob/HEAD/pkg/gui/controllers/helpers/window_arrangement_helper.go#L152-L174)                                                                                                                                                                                                                                                                                                           |
| Protect the name; add columns by priority       | Row facts admitted from the right; short ages                         | [k9s column predicates](https://github.com/derailed/k9s/blob/HEAD/internal/ui/table.go#L465-L470), [HumanDuration](https://github.com/kubernetes/apimachinery/blob/HEAD/pkg/util/duration/duration.go#L48-L74)                                                                                                                                                                                                                                           |
| Separate marks for state, selection, and attach | Glyph slot, selection bar, `◆` badge                                  | [CCManager glyphs](https://github.com/kbwo/ccmanager/blob/main/src/constants/statusIcons.ts), [tmux choose-tree](https://github.com/tmux/tmux/wiki/Getting-Started#tree-mode)                                                                                                                                                                                                                                                                            |
| A fold never hides a request for input          | `!` rolls up to folded parents and project rows                       | [Agent Deck tree](https://github.com/asheshgoplani/agent-deck/blob/main/internal/ui/home_view_list.go#L318-L440), [Herdr rollups](https://herdr.dev/tui/docs/agents/#state-rollups)                                                                                                                                                                                                                                                                      |
| Attention is a destination                      | `n`/`N`, and the Inbox                                                | [fleet](https://github.com/brizzai/fleet#readme)                                                                                                                                                                                                                                                                                                                                                                                                         |
| Act where you read                              | Allow, deny, answer, and reply in the Inbox                           | [Crush permission dialog](https://crush.charm.land/advanced/sessions), [fleet preview](https://github.com/brizzai/fleet#readme)                                                                                                                                                                                                                                                                                                                          |
| Preview on selection; attach on purpose         | Detail follows the cursor; only Enter opens                           | [sesh preview](https://github.com/joshmedeski/sesh#preview-pane), [agent-manager](https://github.com/wainmann/agent-manager#readme)                                                                                                                                                                                                                                                                                                                      |
| Selection is a quiet fill, not reverse video    | Accent bar and tint                                                   | [lazygit](https://github.com/jesseduffield/lazygit/blob/HEAD/docs/Config.md#highlighting-the-selected-line), [gitui](https://github.com/gitui-org/gitui/blob/HEAD/THEMES.md#customizing-selection)                                                                                                                                                                                                                                                       |
| Contrast before hue                             | Bold names, muted facts, dim structure                                | [Frogmouth](https://github.com/Textualize/frogmouth/blob/HEAD/frogmouth/widgets/navigation_panes/history.py), [lazydocker](https://raw.githubusercontent.com/jesseduffield/lazydocker/HEAD/docs/resources/demo3.gif)                                                                                                                                                                                                                                     |
| Chrome carries information                      | The header holds scope, views, and tallies                            | [k9s](https://raw.githubusercontent.com/derailed/k9s/HEAD/assets/skins/dracula.png), [Posting](https://raw.githubusercontent.com/darrenburns/posting/HEAD/docs/assets/themes/galaxy.png)                                                                                                                                                                                                                                                                 |
| Theme roles, not widgets                        | Theme roles over ANSI colours                                         | [Posting themes](https://posting.sh/guide/themes/), [gitui themes](https://github.com/gitui-org/gitui/blob/HEAD/THEMES.md)                                                                                                                                                                                                                                                                                                                               |
| Key and label in two tones                      | Bold accent key, muted label                                          | `pi:keybinding-hints.js:6–35`                                                                                                                                                                                                                                                                                                                                                                                                                            |

How other footers handle a narrow width, from their source:

| TUI                          | When hints don't fit                                                                                        | Source                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Zellij                       | Tries three whole strips: full labels, abbreviated modifiers, keys only                                     | [first_line.rs](https://github.com/zellij-org/zellij/blob/HEAD/default-plugins/bars/src/status_bar/first_line.rs#L211-L316)                                                                                                                                                                                                                |
| pi tree selector             | Packs whole key-and-action items onto as many rows as needed                                                | `pi:tree-selector.js:1044–1128`                                                                                                                                                                                                                                                                                                            |
| Ben's pi style footer        | Left and right groups flush on one row; when they don't fit, the right group moves to its own row           | `~/Dev/pi-package/extensions/style/index.ts:273–306`                                                                                                                                                                                                                                                                                       |
| pi built-in footer           | Drops the `(provider)` prefix as a unit, then cuts the model name with no marker                            | `pi:footer.js:149–249`                                                                                                                                                                                                                                                                                                                     |
| pi session selector          | Fixed rows, each cut with `…`                                                                               | `pi:session-selector.js:97–149`                                                                                                                                                                                                                                                                                                            |
| gitui                        | Packs whole commands by an order number; collapsed to one row with `more [.]`; help can fall below the fold | [cmdbar.rs](https://github.com/gitui-org/gitui/blob/d7214eccb3cac52ce3f8d9ca18f218671821eeee/src/cmdbar.rs#L37-L198)                                                                                                                                                                                                                       |
| Textual (Posting, Harlequin) | One row that scrolls sideways; at 60 columns Posting's `F1 Help` is off screen                              | [_footer.py](https://github.com/Textualize/textual/blob/5e5b7ef58b8c5572c13a3ff9027d756623661495/src/textual/widgets/_footer.py#L244-L327)                                                                                                                                                                                                 |
| gh-dash                      | Nothing protects the `? help` chip when the pieces overflow                                                 | [footer.go](https://github.com/dlvhdr/gh-dash/blob/38fca36ba753805ad2df3598e68ea5f0790425b7/internal/tui/components/footer/footer.go#L32-L108)                                                                                                                                                                                             |
| Bubbles help, lazygit        | Stop at the first hint that doesn't fit and append `…`                                                      | [help.go](https://github.com/charmbracelet/bubbles/blob/master/help/help.go), [options_map.go](https://github.com/jesseduffield/lazygit/blob/HEAD/pkg/gui/options_map.go#L36-L145)                                                                                                                                                         |
| Gemini CLI (Ink)             | Hides the shortcut tip when it doesn't fit or below 80 columns; help reflows to one column below 80         | [StatusRow.tsx](https://github.com/google-gemini/gemini-cli/blob/52ea5bea1e915b078f7c2812279e4e5ed313ae71/packages/cli/src/ui/components/StatusRow.tsx#L190-L266), [ShortcutsHelp.tsx](https://github.com/google-gemini/gemini-cli/blob/52ea5bea1e915b078f7c2812279e4e5ed313ae71/packages/cli/src/ui/components/ShortcutsHelp.tsx#L21-L95) |

Screenshots: [fleet](https://raw.githubusercontent.com/brizzai/fleet/master/.github/assets/demo.png), [agent-manager](https://raw.githubusercontent.com/wainmann/agent-manager/main/docs/screenshot-sessions.png), [Herdr](https://raw.githubusercontent.com/herdrdev/herdr/master/assets/screenshot.png), [Claude Squad](https://raw.githubusercontent.com/smtg-ai/claude-squad/main/assets/screenshot.png), [tmux choose-tree](https://raw.githubusercontent.com/wiki/tmux/tmux/images/tmux_choose_tree2.png), [sesh](https://raw.githubusercontent.com/joshmedeski/sesh/main/sesh-demo.gif), [lazygit](https://raw.githubusercontent.com/jesseduffield/lazygit/assets/colored-border-example.png), [k9s](https://raw.githubusercontent.com/derailed/k9s/HEAD/assets/skins/dracula.png), [btop](https://raw.githubusercontent.com/aristocratos/btop/HEAD/Img/normal.png), [gitui](https://raw.githubusercontent.com/gitui-org/gitui/HEAD/assets/light-theme.png), [Posting](https://raw.githubusercontent.com/darrenburns/posting/HEAD/docs/assets/themes/themes.gif), [gh-dash](https://raw.githubusercontent.com/dlvhdr/gh-dash/HEAD/docs/src/assets/overview.gif), [Toolong](https://github.com/Textualize/toolong/assets/554369/1595e8e0-f5bf-428b-9b84-f0b5c7f506a1), [Soft Serve](https://stuff.charm.sh/soft-serve/soft-serve-demo-commit.png).

## Decided (2026-12-04)

Ben approved each of these on 2026-12-04.

1. **Glyph-first rows replace the table.** The column headings go away. Role and harness move to the right edge at wide widths and to the detail area.
2. **Colours follow the terminal's palette** through theme roles. The selection tint is the only truecolor value. A theme setting can come later.
3. **Detail shows by default**: a pane from 120 columns, a strip from 72 to 119, each only while the list keeps 8 rows.
4. **Attention stays inline** in the tree, with `n`/`N` to jump and the reason in the detail area. No pinned "Needs you" section.
5. **No spinner.** `●` stays still; the header tally shows that work is running.
6. **The TUI answers what only you can answer**: allow, deny, answer, reply, mark read, and reset a Wake budget, each on a key you press on a selected item. It still never stops or archives a Thread, and never sends a Message by itself. This reverses spec #156 for these actions only.
7. **The TUI reconnects** when the Daemon goes away, with backoff, and `r` retries at once.
8. **New keys**: `?`, `n`/`N`, `g`/`G`, `i`/`Tab`, and the Inbox keys `y Y d r x b o`. `Esc` closes help or the composer when open and quits otherwise. `q` always quits.
9. **Unicode geometric glyphs only**, no Nerd Font icons.
10. **One footer row.** Hints that don't fit are dropped by priority, and `?` lists them all.
11. **"Inbox" in the TUI means the user's inbox.** A Thread's own count is "undelivered". GLOSSARY gains an entry for the user's inbox.

## Tickets

The tickets are filed as GitHub issues with native blocking links and the `ready-for-agent` label. They are #542 to #549.

Most of this work edits `src/tui/App.ts`. The first ticket splits it into sections (header, body, strip, status line, footer), each in its own module, and adds the one binding table. After that, #543 (footer), #544 (rows), and #545 (header) each own a section and touch `App.ts` only to wire it, so they run in parallel. The detail ticket changes the body's layout and waits for all three.

| #    | Ticket                                                                                | Spec sections                                                                                          | Blocked by       |
| ---- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ---------------- |
| #542 | Theme roles, cell-measured lines, one binding table, and sections (no visible change) | [Layout](#layout), [Key bindings and footer](#key-bindings-and-footer), [Theme](#theme)                | #537             |
| #543 | Footer and help                                                                       | [Key bindings and footer](#key-bindings-and-footer), [Testing](#testing)                               | #542             |
| #544 | Rows                                                                                  | [Rows](#rows)                                                                                          | #542             |
| #545 | Header, status line, and states                                                       | [Header](#header), [Status line and states](#status-line-and-states)                                   | #542             |
| #546 | Detail pane and strip                                                                 | [Layout](#layout), [Detail](#detail)                                                                   | #543, #544, #545 |
| #547 | Inbox view                                                                            | [Inbox](#inbox)                                                                                        | #546             |
| #548 | Inbox actions                                                                         | [Inbox](#inbox)                                                                                        | #547             |
| #549 | Navigation and reconnect                                                              | [Key bindings and footer](#key-bindings-and-footer), [Status line and states](#status-line-and-states) | #543, #544, #545 |

#549 can run beside #546, #547, and #548: it adds bindings to the table and changes the feed, not the body's layout. Every ticket updates `docs/user/guides/watch-the-fleet.md`.
