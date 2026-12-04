/**
 * The footer's fitting ladder and the help overlay (#543), as pure functions of a width, against
 * the spec's frames (`docs/research/tui-redesign.md`, Fitting the footer and Help).
 */
import { describe, expect, it } from "@effect/vitest";
import { type HelpEntry, type Hint, helpEntries, hintsFor } from "../src/tui/bindings.ts";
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
  { key: "v", label: "peek", priority: 1 },
  { key: "s", label: "settle", priority: 2 },
  { key: "←→", label: "fold", priority: 4 },
  { key: "n", label: "next needing you", short: "next !", priority: 1 },
  { key: "p", label: "all projects", short: "scope", priority: 5 },
  { key: "a", label: "archived", priority: 6 },
  { key: "q", label: "quit", priority: 3 },
];

/** The spec's ladder, at each width. */
const LADDER = `
140 │  ⏎ open  i inbox 3  v peek  s settle  ←→ fold  n next needing you  p all projects  a archived  q quit                                ? help
100 │  ⏎ open  i inbox 3  v peek  s settle  ←→ fold  n next !  p scope  a archived  q quit         ? help
 80 │  ⏎ open  i inbox 3  v peek  s settle  ←→ fold  n next !  q quit          ? help
 64 │  ⏎ open  i inbox 3  v peek  s settle  n next !  q quit   ? help
 52 │  ⏎ open  i inbox 3  v peek  n next !         ? help
 40 │  ⏎ i v n                         ? help
 30 │  ⏎ i v n               ? help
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
    settledAt: null,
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

  it("fits every width from 30 to 140 whole, with ? help at the right edge", () => {
    for (const hints of [SPEC_HINTS, tableHints, hintsFor("help", selected, CONTEXT)]) {
      for (let width = 30; width <= 140; width++) {
        const line = fitHints(hints, width);
        expect(cells(line), `${width}`).toBe(width);
        expect(text(line)).not.toContain("…");
        expect(text(line).endsWith("? help "), `${width}: ${text(line)}`).toBe(true);
      }
    }
  });

  it.each([
    [140, " ⏎ open  i inbox 3  v peek  s settle  ←→ fold  p all projects  a archived  q quit"],
    [100, " ⏎ open  i inbox 3  v peek  s settle  ←→ fold  p all projects  a archived  q quit"],
    [80, " ⏎ open  i inbox 3  v peek  s settle  ←→ fold  p scope  q quit"],
    [64, " ⏎ open  i inbox 3  v peek  s settle  ←→ fold  q quit"],
    [52, " ⏎ open  i inbox 3  v peek  s settle"],
    [40, " ⏎ open  i inbox 3  v peek"],
    [30, " ⏎ i v"],
  ])("keeps the spec's ladder for the table's own hints at %i columns", (width, kept) => {
    const footer = text(fitHints(tableHints, width));
    expect(footer.slice(0, kept.length)).toBe(kept);
    expect(footer.slice(kept.length).trim()).toBe("? help");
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
    expect(line.find((part) => part.text === "?")).toMatchObject({ role: "accent", bold: true });
  });

  it("drops keys too, lowest priority first, rather than cut one, when keys alone don't fit", () => {
    const many: ReadonlyArray<Hint> = Array.from({ length: 20 }, (_, at) => ({
      key: `k${at}`,
      label: "label",
      priority: at % 2,
    }));
    const line = text(fitHints(many, 30));
    // The priority-1 keys go first, then the rightmost of the priority-0 ones.
    expect(line).toBe(" k0 k2 k4 k6 k8 k10    ? help ");
  });

  it("hints i inbox N second, while any item is open", () => {
    expect(text(fitHints(tableHints, 100)).trimEnd()).toBe(
      " ⏎ open  i inbox 3  v peek  s settle  ←→ fold  p all projects  a archived  q quit            ? help",
    );
    expect(text(fitHints(tableHints, 30)).trimEnd()).toBe(" ⏎ i v                 ? help");
    expect(hintsFor("fleet", selected, { ...CONTEXT, inbox: 0 }).map((hint) => hint.key)).toEqual([
      "⏎",
      "v",
      "s",
      "←→",
      "p",
      "a",
      "q",
    ]);
  });
});

/** The Inbox keys the spec's help lists that #548 binds. */
const LATER: ReadonlyArray<HelpEntry> = [
  { group: "Inbox", keys: "y  Y", text: "allow / for the session" },
  { group: "Inbox", keys: "d", text: "deny, with a reason" },
  { group: "Inbox", keys: "r", text: "reply, or answer" },
  { group: "Inbox", keys: "b", text: "reset the Wake budget" },
];

/**
 * The spec's frames, with `r` (#549), which reconnects only while the Daemon is lost, and the
 * Inbox's `a` (#547), which shows the Messages you have read.
 */
const HELP_80 = `
   ╭─ Keys ─────────────────────────────────────────────────────────────────╮
   │ Move                                    Inbox                          │
   │ ↑↓ jk  previous / next row              i Tab  fleet ⇄ inbox           │
   │ ←→ hl  fold / unfold, or to parent      y  Y   allow / for the session │
   │ n  N   next / previous that needs you   d      deny, with a reason     │
   │ g  G   first / last row                 r      reply, or answer        │
   │                                         x      mark a Message read     │
   │ Act on the selected Thread              b      reset the Wake budget   │
   │ ⏎      open its TUI (focus if open)     o      open its Thread         │
   │ v      peek at its live turns           a      show read Messages      │
   │ s      settle; select the next in play                                 │
   │ u      unsettle                         Legend                         │
   │                                         ●  working                     │
   │ View                                    ◐  waiting on a Reply          │
   │ p      this project / all projects      ○  idle                        │
   │ a      show archived Threads            ◌  cut off                     │
   │ r      reconnect to a lost Daemon now   ■  needs approval              │
   │ ?      this help                        ✓  settled                     │
   │ q Esc  quit                             ◆  attached in Rex             │
   │                                         !2 items in your inbox         │
   │                                         »  a Message to you            │
   │                                         ?  a question for you          │
   ╰────────────────────────────────────────────────────────────────────────╯
     ? or Esc closes`;

const HELP_48 = `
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
 │ a      show read Messages                  │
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
   ? or Esc closes`;

/**
 * The table's entries with #548's keys in the spec's order, as its frames show them all. The
 * spec's frames have no line for the Inbox's `a`, which this build adds after `o`.
 */
const SPEC_ENTRIES = (() => {
  const entries = helpEntries();
  const inbox = (keys: string) =>
    entries.find((each) => each.group === "Inbox" && each.keys === keys)!;
  const [both, deny, reply, budget] = LATER;
  return [
    ...entries.filter((each) => each.group !== "Inbox"),
    inbox("i Tab"),
    both!,
    deny!,
    reply!,
    inbox("x"),
    budget!,
    inbox("o"),
    inbox("a"),
  ];
})();

describe("the help overlay", () => {
  it("matches the spec's frame at 80 columns, in two columns", () => {
    expect(frame(helpLines(SPEC_ENTRIES, 80))).toEqual(HELP_80.split("\n").slice(1));
  });

  it("matches the spec's frame at 48 columns, in one column", () => {
    expect(frame(helpLines(SPEC_ENTRIES, 48))).toEqual(HELP_48.split("\n").slice(1));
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
      for (const entries of [SPEC_ENTRIES, helpEntries()]) {
        const lines = helpLines(entries, width);
        for (const line of lines)
          expect(cells(line), `${width}: ${text(line)}`).toBeLessThanOrEqual(width);
        const twoColumns = lines.some((line) => /Move +(Inbox|Legend)/.test(text(line)));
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
