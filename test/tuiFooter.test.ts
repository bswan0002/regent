/**
 * The footer's fitting ladder and the help overlay (#543), as pure functions of a width, against
 * the spec's frames (`docs/research/tui-redesign.md`, Fitting the footer and Help).
 */
import { describe, expect, it } from "@effect/vitest";
import { type Hint, helpEntries, hintsFor } from "../src/tui/bindings.ts";
import type { FleetThread, ThreadRow } from "../src/tui/fleetModel.ts";
import { fitHints } from "../src/tui/footer.ts";
import { helpLines } from "../src/tui/help.ts";
import { cells, type Line } from "../src/tui/line.ts";

const text = (line: Line) => line.map((part) => part.text).join("");

/** The frame's lines as Ink writes them: trailing spaces trimmed. */
const frame = (lines: ReadonlyArray<Line>) => lines.map((line) => text(line).trimEnd());

/** The spec's hints with `tui-design` selected, `i` and `n` included. */
const SPEC_HINTS: ReadonlyArray<Hint> = [
  { key: "⏎", label: "open", priority: 0 },
  { key: "i", label: "inbox 3", priority: 0 },
  { key: "←→", label: "fold", priority: 4 },
  { key: "n", label: "next needing you", short: "next !", priority: 1 },
  { key: "p", label: "all projects", short: "scope", priority: 5 },
  { key: "a", label: "archived", priority: 6 },
  { key: "q", label: "quit", priority: 3 },
];

/** The spec's ladder, at each width. */
const LADDER = `
140 │  ⏎ open  i inbox 3  ←→ fold  n next needing you  p all projects  a archived  q quit                                         ctrl+p commands
100 │  ⏎ open  i inbox 3  ←→ fold  n next !  p scope  a archived  q quit                  ctrl+p commands
 80 │  ⏎ open  i inbox 3  ←→ fold  n next !  p scope  q quit          ctrl+p commands
 64 │  ⏎ open  i inbox 3  ←→ fold  n next !  q quit   ctrl+p commands
 52 │  ⏎ open  i inbox 3  n next !        ctrl+p commands
 40 │  ⏎ open  i inbox 3  n next !     ctrl+p
 30 │  ⏎ i n                 ctrl+p
`
  .trim()
  .split("\n")
  .map((line) => ({ width: Number(line.slice(0, 3)), footer: line.slice(6) }));

const thread = (fields: Partial<FleetThread> = {}) =>
  ({
    id: "tui-design",
    name: "tui-design",
    parent: "lead",
    mode: "headless",
    archivedAt: null,
    ...fields,
  }) as unknown as FleetThread;

const selected: ThreadRow = {
  kind: "thread",
  thread: thread(),
  depth: 1,
  children: 2,
  collapsed: false,
};

const CONTEXT = { everyProject: false, needsYou: false, lost: false, inbox: 3, showRead: false };

/** The footer's hints from the binding table, with three attention items open. */
const tableHints = hintsFor("fleet", selected, CONTEXT);

describe("the footer", () => {
  it.each(LADDER)("matches the spec's ladder at $width columns", ({ width, footer }) => {
    expect(text(fitHints(SPEC_HINTS, width)).trimEnd()).toBe(footer);
  });

  it("fits every width from 30 to 140 whole, with the way to the palette at the right edge", () => {
    for (const hints of [SPEC_HINTS, tableHints, hintsFor("help", selected, CONTEXT)]) {
      for (let width = 30; width <= 140; width++) {
        const line = fitHints(hints, width);
        expect(cells(line), `${width}`).toBe(width);
        expect(text(line)).not.toContain("…");
        expect(text(line), `${width}`).toMatch(/ {2}ctrl\+p(?: commands)? $/);
      }
    }
  });

  it.each([
    [140, " ⏎ open  i inbox 3  ←→ fold  p all projects  a archived  R refresh PRs  q quit"],
    [100, " ⏎ open  i inbox 3  ←→ fold  p all projects  a archived  R refresh PRs  q quit"],
    [90, " ⏎ open  i inbox 3  ←→ fold  p scope  a archived  R refresh  q quit"],
    // R goes first.
    [80, " ⏎ open  i inbox 3  ←→ fold  p scope  a archived  q quit"],
    [64, " ⏎ open  i inbox 3  ←→ fold  p scope  q quit"],
    [52, " ⏎ open  i inbox 3  q quit"],
    [40, " ⏎ open  i inbox 3"],
    [30, " ⏎ open  i inbox 3"],
  ])("keeps the spec's ladder for the table's own hints at %i columns", (width, kept) => {
    const footer = text(fitHints(tableHints, width));
    expect(footer.slice(0, kept.length)).toBe(kept);
    expect(footer.slice(kept.length).trim()).toBe(width > 30 ? "ctrl+p commands" : "ctrl+p");
  });

  it("never cuts a hint or fails, down to no width at all", () => {
    for (const hints of [[], SPEC_HINTS, tableHints]) {
      for (let width = 0; width < 30; width++) {
        const line = text(fitHints(hints, width));
        expect(cells(line), `${width}: ${line}`).toBeLessThanOrEqual(width);
        expect(line).not.toContain("…");
      }
    }
  });

  it("draws keys in bold accent and labels muted", () => {
    const line = fitHints(SPEC_HINTS.slice(0, 1), 40);
    expect(line.find((part) => part.text === "⏎")).toMatchObject({ role: "accent", bold: true });
    expect(line.find((part) => part.text === " open")).toMatchObject({ role: "muted" });
    // The palette's key is no accent.
    expect(line.find((part) => part.text === "ctrl+p")).toMatchObject({ role: "text" });
    expect(line.find((part) => part.text === " commands")).toMatchObject({ role: "muted" });
  });

  it("drops keys too, lowest priority first, rather than cut one, when keys alone don't fit", () => {
    const many: ReadonlyArray<Hint> = Array.from({ length: 20 }, (_, at) => ({
      key: `k${at}`,
      label: "label",
      priority: at % 2,
    }));
    const line = text(fitHints(many, 30));
    // The priority-1 keys go first, then the rightmost of the priority-0 ones.
    expect(line).toBe(" k0 k2 k4 k6 k8 k10    ctrl+p ");
  });

  it("hints i inbox N second, while any item is open", () => {
    expect(text(fitHints(tableHints, 100)).trimEnd()).toBe(
      " ⏎ open  i inbox 3  ←→ fold  p all projects  a archived  R refresh PRs  q quit      ctrl+p commands",
    );
    expect(text(fitHints(tableHints, 30)).trimEnd()).toBe(" ⏎ open  i inbox 3     ctrl+p");
    expect(hintsFor("fleet", selected, { ...CONTEXT, inbox: 0 }).map((hint) => hint.key)).toEqual([
      "⏎",
      "←→",
      "p",
      "a",
      "R",
      "q",
    ]);
  });
});

/**
 * The spec's frames, with `r` (#549), which reconnects only while the Daemon is lost, and the
 * Inbox's `a` (#547), which shows the Messages you have read, ◐ for a wait as well as a Reply (#714),
 * a pull request's states (#792), and `R` (#803), which refreshes the pull requests of every Thread in view,
 * and the keys that scroll the Fleet's tree (#868).
 */
const HELP_80 = `
 ╭─ Keys ─────────────────────────────────────────────────────────────────────╮
 │ Move                                    Menu                               │
 │ ↑↓ jk   previous / next row             ↑↓ jk   previous / next item       │
 │ ←→ hl   fold / unfold, or to parent     ⏎       run it, as a click does    │
 │ n  N    next / previous that needs you  → ←     open / close Open in ▸     │
 │ g  G    first / last row                Esc     close it, or click outside │
 │ Pg↑↓    scroll a page, or the wheel                                        │
 │ Home    scroll to top, End to bottom    Inbox                              │
 │                                         i Tab   fleet ⇄ inbox              │
 │ Act on the selected Thread              y  Y    allow / for the session    │
 │ ⏎       open Thread (Chat by default)   d       deny, with a reason        │
 │ o       attach or focus native TUI      r       reply, or answer           │
 │ C       Chat here, Esc to return        x       mark a Message read        │
 │ c       cancel its oldest wait          b       reset the Wake budget      │
 │ m       menu (or right-click a row)     ⏎       open the item's Thread     │
 │ X       archive, once you confirm       o       attach to its native TUI   │
 │ M       move in tree (or drag a row)    a       show read Messages         │
 │                                                                            │
 │ View                                    Legend                             │
 │ p       this project / all projects     ●  working                         │
 │ a       show archived Threads           ◐  waiting on a Reply or a wait    │
 │ R       refresh pull requests in view   ○  idle                            │
 │ r       reconnect to a lost Daemon now  ◌  cut off                         │
 │ Ctrl+P  find a Thread or command        ■  needs approval                  │
 │ ?       this help                       ◆  attached in Rex                 │
 │ q Esc   quit                            !2 open items in your inbox        │
 │                                         •  new: you have yet to see it     │
 │                                         »  a Message to you                │
 │                                         ?  a question for you              │
 │                                           pull request open               │
 │                                           pull request draft              │
 │                                           pull request merged             │
 │                                           pull request closed             │
 ╰────────────────────────────────────────────────────────────────────────────╯
   ? or Esc closes`;

const HELP_48 = `
 ╭─ Keys ─────────────────────────────────────╮
 │ Move                                       │
 │ ↑↓ jk   previous / next row                │
 │ ←→ hl   fold / unfold, or to parent        │
 │ n  N    next / previous that needs you     │
 │ g  G    first / last row                   │
 │ Pg↑↓    scroll a page, or the wheel        │
 │ Home    scroll to top, End to bottom       │
 │                                            │
 │ Act on the selected Thread                 │
 │ ⏎       open Thread (Chat by default)      │
 │ o       attach or focus native TUI         │
 │ C       Chat here, Esc to return           │
 │ c       cancel its oldest wait             │
 │ m       menu (or right-click a row)        │
 │ X       archive, once you confirm          │
 │ M       move in tree (or drag a row)       │
 │                                            │
 │ Menu                                       │
 │ ↑↓ jk   previous / next item               │
 │ ⏎       run it, as a click does            │
 │ → ←     open / close Open in ▸             │
 │ Esc     close it, or click outside         │
 │                                            │
 │ View                                       │
 │ p       this project / all projects        │
 │ a       show archived Threads              │
 │ R       refresh pull requests in view      │
 │ r       reconnect to a lost Daemon now     │
 │ Ctrl+P  find a Thread or command           │
 │ ?       this help                          │
 │ q Esc   quit                               │
 │                                            │
 │ Inbox                                      │
 │ i Tab   fleet ⇄ inbox                      │
 │ y  Y    allow / for the session            │
 │ d       deny, with a reason                │
 │ r       reply, or answer                   │
 │ x       mark a Message read                │
 │ b       reset the Wake budget              │
 │ ⏎       open the item's Thread             │
 │ o       attach to its native TUI           │
 │ a       show read Messages                 │
 │                                            │
 │ Legend                                     │
 │ ●  working                                 │
 │ ◐  waiting on a Reply or a wait            │
 │ ○  idle                                    │
 │ ◌  cut off                                 │
 │ ■  needs approval                          │
 │ ◆  attached in Rex                         │
 │ !2 open items in your inbox                │
 │ •  new: you have yet to see it             │
 │ »  a Message to you                        │
 │ ?  a question for you                      │
 │   pull request open                       │
 │   pull request draft                      │
 │   pull request merged                     │
 │   pull request closed                     │
 ╰────────────────────────────────────────────╯
   ? or Esc closes`;

describe("the help overlay", () => {
  it("matches the spec's frame at 80 columns, in two columns", () => {
    expect(frame(helpLines(helpEntries(), 80))).toEqual(HELP_80.split("\n").slice(1));
  });

  it("matches the spec's frame at 48 columns, in one column", () => {
    expect(frame(helpLines(helpEntries(), 48))).toEqual(HELP_48.split("\n").slice(1));
  });

  it("lists every binding in the table", () => {
    const shown = frame(helpLines(helpEntries(), 80)).join("\n");
    for (const entry of helpEntries()) {
      expect(shown).toContain(`${entry.keys}`);
      expect(shown).toContain(entry.text);
    }
  });

  it("uses two columns from 64 columns and one below, and fits every width from 30 to 140", () => {
    for (let width = 30; width <= 140; width++) {
      {
        const entries = helpEntries();
        const lines = helpLines(entries, width);
        for (const line of lines)
          expect(cells(line), `${width}: ${text(line)}`).toBeLessThanOrEqual(width);
        const twoColumns = lines.some((line) => /Move +(Menu|Inbox|Legend)/.test(text(line)));
        expect(twoColumns, `${width}`).toBe(width >= 64);
        // Wrapped, not cut: every word of every entry is still there.
        const words = new Set(lines.flatMap((line) => text(line).split(/[\s│]+/)));
        for (const entry of entries) {
          for (const word of entry.text.split(" "))
            expect(words, `${width}: ${word}`).toContain(word);
        }
      }
    }
  });
});
