/**
 * The Inbox view (#547, spec `docs/research/tui-redesign.md`, Inbox): the spec's sample Inbox
 * rendered by the app with Ink's test renderer at the spec's widths, its keys, a width sweep, and
 * its lines as pure functions of the items.
 *
 * The spec's frames show #548's keys too (`y Y d r b` and the composer). This build leaves them
 * out, so each frame is compared with its footer and the pane's key line as this build draws them.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type { AttentionItemView } from "../src/attention/attention.ts";
import {
  inboxLines,
  inboxRows,
  itemStripLines,
  noDetails,
  summaryLine,
  summaryOf,
} from "../src/tui/inbox.ts";
import { cells, type Line } from "../src/tui/line.ts";
import { KEYS, renderTui, specFrame } from "./tuiRender.ts";
import {
  APPROVAL,
  HOME_DIR,
  INBOX_SAMPLE,
  MESSAGES,
  NOW,
  QUESTION,
  READ_MESSAGE,
  SAMPLE,
  sampleInbox,
} from "./tuiSample.ts";

/** The selected item's Thread name, after its bar and glyph. */
const SELECTED_ITEM = /^▌ \S {2}(\S+)/;

const SPEC_140 = specFrame(`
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
`);

const SPEC_80 = specFrame(`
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
`);

const SPEC_60 = specFrame(`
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
`);

const SPEC_48 = specFrame(`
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
`);

/**
 * The spec's frame as this build draws it: without #548's keys, the footer is `footer`, and the
 * pane leaves out its line of an approval's keys.
 */
const asBuilt = (frame: ReadonlyArray<string>, footer: string) =>
  frame.map((line, at) =>
    at === frame.length - 1 ? footer : line.replace(/│ y allow {2}Y for session {2}d deny$/, "│"),
  );

/** The sample Inbox, every project shown, with the item whose Thread is `name` selected. */
const inboxAt = (columns: number, rows: number, name: string) =>
  Effect.gen(function* () {
    const { source, marked } = sampleInbox();
    const tui = yield* renderTui(columns, rows, { all: true, inbox: source });
    yield* tui.emit(INBOX_SAMPLE);
    yield* tui.press("i");
    yield* tui.renders(
      "the Inbox with every item's text",
      () =>
        tui.lines().some((line) => line.includes("Bash: vp test run")) &&
        tui.lines().some((line) => line.includes("Should the footer")) &&
        tui.lines().some((line) => line.includes("Opened PR #541")),
    );
    yield* tui.press("g");
    yield* tui.renders("the first item selected", () =>
      /^▌ ■ {2}fix-peek-scroll/.test(tui.selectedLine() ?? ""),
    );
    for (let step = 0; step < 10; step++) {
      const shown = tui.selectedLine();
      if (shown !== undefined && SELECTED_ITEM.exec(shown)?.[1] === name) break;
      yield* tui.press(KEYS.down);
      yield* tui.renders("the selection moving", () => tui.selectedLine() !== shown);
    }
    return { tui, marked };
  });

describe("regent tui's Inbox", () => {
  it.effect("draws the spec's 140-column Inbox, an approval in the pane", () =>
    Effect.gen(function* () {
      const { tui } = yield* inboxAt(140, SPEC_140.length, "fix-peek-scroll");
      yield* tui.renders("the approval in the pane", () =>
        tui.lines().some((line) => line.endsWith("│ in ~/wt/regent.fix-peek-scroll")),
      );
      expect(tui.lines()).toEqual(
        asBuilt(
          SPEC_140,
          " o open Thread  i fleet  a read Messages  q quit                                                                                     ? help",
        ),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("draws the spec's 80-column Inbox, a question in the strip", () =>
    Effect.gen(function* () {
      const { tui } = yield* inboxAt(80, SPEC_80.length, "style-pass");
      yield* tui.renders("the question in the strip", () =>
        tui.lines().some((line) => line.startsWith(" ? style-pass  question")),
      );
      expect(tui.lines()).toEqual(
        asBuilt(
          SPEC_80,
          " o open Thread  i fleet  a read Messages  q quit                         ? help",
        ),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("draws the spec's 60-column Inbox, a Message in the strip", () =>
    Effect.gen(function* () {
      const { tui } = yield* inboxAt(60, SPEC_60.length, "lead");
      yield* tui.renders("the Message in the strip", () =>
        tui.lines().some((line) => line.startsWith(" » lead  Message")),
      );
      expect(tui.lines()).toEqual(
        asBuilt(SPEC_60, " x read  o open  i fleet  a read  q quit             ? help"),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("draws the spec's 48-column Inbox, an approval in the strip", () =>
    Effect.gen(function* () {
      const { tui } = yield* inboxAt(48, SPEC_48.length, "fix-peek-scroll");
      yield* tui.renders("the approval in the strip", () =>
        tui.lines().some((line) => line.startsWith(" ■ fix-peek-scroll  approval")),
      );
      expect(tui.lines()).toEqual(
        asBuilt(SPEC_48, " o open  i fleet  a read  q quit         ? help"),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("opens at a Thread's oldest item, and i or Tab goes back to the Fleet", () =>
    Effect.gen(function* () {
      const { source } = sampleInbox();
      const tui = yield* renderTui(80, 24, { all: true, inbox: source });
      yield* tui.emit(INBOX_SAMPLE);
      yield* tui.select("style-pass");
      expect(tui.lines().at(-1)).toMatch(/^ ⏎ open {2}i inbox 6 {2}/);
      yield* tui.press("i");
      // style-pass's budget item is older than its question, though the question comes first.
      yield* tui.renders("style-pass's spent budget selected", () =>
        /^▌ ⏸ {2}style-pass/.test(tui.selectedLine() ?? ""),
      );
      expect(tui.lines()[0]).toMatch(/Inbox 6 {3}2 Messages · 2 to answer · 2 problems$/);
      yield* tui.press(KEYS.tab);
      yield* tui.renders("the Fleet", () =>
        tui.lines().some((line) => line.includes("◐ style-pass")),
      );
      yield* tui.press(KEYS.tab);
      yield* tui.renders("the Inbox", () => tui.lines()[2] === " For you · 4");
      yield* tui.press("i");
      yield* tui.renders("the Fleet", () =>
        tui.lines().some((line) => line.includes("◐ style-pass")),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("marks a Message read only on x, never as the selection moves", () =>
    Effect.gen(function* () {
      const { tui, marked } = yield* inboxAt(80, 24, "lead");
      /** Moves the selection one item, and waits for it to show. */
      const step = (key: string) =>
        Effect.gen(function* () {
          const shown = tui.selectedLine();
          yield* tui.press(key);
          yield* tui.renders("the selection moving", () => tui.selectedLine() !== shown);
        });
      // Over every item and back: nothing is marked.
      for (const _ of [1, 2, 3]) yield* step(KEYS.down);
      yield* step("g");
      expect(marked).toEqual([]);
      // x on an approval does nothing: the next key's frame shows it was handled.
      yield* tui.press("x");
      yield* step(KEYS.down);
      yield* step(KEYS.down);
      expect(marked).toEqual([]);
      expect(tui.selectedLine()).toMatch(/^▌ » {2}lead/);
      expect(tui.lines().at(-1)).toMatch(/^ x mark read {2}o open Thread/);
      yield* tui.press("x");
      yield* tui.renders("the outcome", () =>
        tui.lines().some((line) => line === " ✓ Marked the Message from lead read."),
      );
      expect(marked).toEqual(["human:lead-1"]);
    }).pipe(Effect.scoped),
  );

  it.effect("opens the item's Thread with o, and peeks at a problem's with v", () =>
    Effect.gen(function* () {
      const { tui } = yield* inboxAt(140, 24, "band-dots");
      expect(tui.lines().at(-1)).toMatch(/^ v peek {2}o open Thread {2}i fleet/);
      // The pane lists the item's own keys after it.
      expect(tui.lines().some((line) => line.endsWith("│ v peek"))).toBe(true);
      yield* tui.press("v");
      yield* tui.renders("the peek", () => tui.peeked.length === 1);
      yield* tui.press("o");
      yield* tui.renders("the attach", () => tui.attached.length === 1);
      expect(tui.peeked).toEqual(["band-dots"]);
      expect(tui.attached).toEqual(["band-dots"]);
    }).pipe(Effect.scoped),
  );

  it.effect("shows the Messages you have read with a, and hides them again", () =>
    Effect.gen(function* () {
      const { tui } = yield* inboxAt(80, 24, "lead");
      expect(tui.lines().join("\n")).not.toContain("Read · 1");
      yield* tui.press("a");
      yield* tui.renders("the read Messages", () => tui.lines().includes(" Read · 1"));
      expect(tui.lines()[0]).toMatch(/Inbox 6 {3}2 Messages · 2 to answer · 2 problems$/);
      yield* tui.press("G");
      yield* tui.renders("the read Message selected", () =>
        /^▌ » {2}lead +Started the redesign/.test(tui.selectedLine() ?? ""),
      );
      expect(tui.lines().join("\n")).toContain(" » lead  read Message · 1h ago");
      expect(tui.lines().at(-1)).not.toContain("x ");
      yield* tui.press("a");
      yield* tui.renders("no read Messages", () => !tui.lines().includes(" Read · 1"));
    }).pipe(Effect.scoped),
  );

  it.effect("says when nothing needs you", () =>
    Effect.gen(function* () {
      const tui = yield* renderTui(80, 16, { inbox: sampleInbox().source });
      yield* tui.emit({ ...SAMPLE, attention: [] });
      yield* tui.press("i");
      yield* tui.renders("the empty Inbox", () => tui.lines()[2] === "   Nothing needs you.");
      expect(tui.lines()[0]).toBe(" regent · regent   Fleet  Inbox");
    }).pipe(Effect.scoped),
  );

  it.effect("keeps every line inside the terminal at every width and height tried", () =>
    Effect.gen(function* () {
      const { tui } = yield* inboxAt(140, 24, "lead");
      for (const rows of [6, 12, 16, 30]) {
        for (let columns = 30; columns <= 140; columns += 1) {
          yield* tui.resize(columns, rows);
          yield* tui.renders(
            `${columns}×${rows}`,
            () => tui.lines()[1]?.replace(/[┬]/, "─") === "─".repeat(columns),
          );
          const lines = tui.lines();
          for (const line of lines)
            expect(cells(line), `${columns}×${rows}`).toBeLessThanOrEqual(columns);
          expect(lines.length).toBeLessThanOrEqual(rows);
          const footer = lines.at(-1)!;
          expect(footer.endsWith("? help"), `${columns}×${rows}: ${footer}`).toBe(true);
          expect(footer).not.toContain("…");
        }
      }
    }).pipe(Effect.scoped),
  );
});

const text = (lines: ReadonlyArray<Line>) =>
  lines.map((line) =>
    line
      .map((part) => part.text)
      .join("")
      .trimEnd(),
  );

const DETAILS = {
  messages: MESSAGES,
  approvals: new Map([[APPROVAL.id, APPROVAL]]),
  questions: new Map([[QUESTION.id, QUESTION]]),
};

const rowsOf = (attention: ReadonlyArray<AttentionItemView>, showRead = false) =>
  inboxRows({
    attention,
    threads: SAMPLE.threads,
    details: showRead ? { ...DETAILS, messages: [READ_MESSAGE, ...MESSAGES] } : DETAILS,
    showRead,
    project: null,
  });

describe("the Inbox's rows", () => {
  it("lists every open item once: approvals, questions, Messages, then problems, older first", () => {
    const rows = rowsOf(INBOX_SAMPLE.attention);
    expect(rows).toHaveLength(INBOX_SAMPLE.attention.length);
    expect(new Set(rows.map((row) => row.key)).size).toBe(rows.length);
    expect(rows.map((row) => [row.what, row.name])).toEqual([
      ["approval", "fix-peek-scroll"],
      ["question", "style-pass"],
      ["message", "lead"],
      ["message", "footer-fit"],
      ["budget", "style-pass"],
      ["failure", "band-dots"],
    ]);
    // The cause key in each id names what the item is about.
    expect(rows.map((row) => row.approvalId ?? row.questionId ?? row.messageId)).toEqual([
      "ap-1",
      "request-q1",
      "human:lead-1",
      "human:footer-fit-1",
      null,
      null,
    ]);
  });

  it("counts Messages, what you answer, and problems, leaving 0s out", () => {
    const rows = rowsOf(INBOX_SAMPLE.attention, true);
    expect(rows).toHaveLength(7);
    expect(summaryOf(rows)).toEqual({ messages: 2, toAnswer: 2, problems: 2 });
    expect(text([summaryLine(summaryOf(rows))])).toEqual(["2 Messages · 2 to answer · 2 problems"]);
    expect(text([summaryLine({ messages: 1, toAnswer: 0, problems: 1 })])).toEqual([
      "1 Message · 1 problem",
    ]);
    expect(summaryLine({ messages: 0, toAnswer: 0, problems: 0 })).toEqual([]);
  });

  it("shows an item's summary until the Daemon says what it is about", () => {
    const rows = inboxRows({
      attention: INBOX_SAMPLE.attention,
      threads: SAMPLE.threads,
      details: noDetails,
      showRead: false,
      project: null,
    });
    const lines = inboxLines(rows, { width: 140, now: NOW, selected: null, details: noDetails });
    expect(text(lines.map((line) => line.line))[1]).toMatch(
      /^ {2}■ {2}fix-peek-scroll {2}Bash wants approval: vp test run test\/peek\.test\.ts +4m$/,
    );
    // The Message's id still comes from the item's cause key.
    expect(rows[2]!.messageId).toBe("human:lead-1");
  });

  it("keeps a row whole at narrow widths, dropping the text, then the age", () => {
    const rows = rowsOf(INBOX_SAMPLE.attention);
    for (let width = 0; width <= 60; width++) {
      const lines = inboxLines(rows, { width, now: NOW, selected: rows[0]!.key, details: DETAILS });
      for (const { line } of lines) expect(cells(line)).toBeLessThanOrEqual(Math.max(0, width - 1));
    }
    const at = (width: number) =>
      text(
        inboxLines(rows, { width, now: NOW, selected: null, details: DETAILS }).map((l) => l.line),
      );
    expect(at(30)[1]).toBe("  ■  fix-peek-scroll   4m");
    expect(at(24)[1]).toBe("  ■  fix-peek-scroll");
  });

  it("lists a Message once while the fleet still shows it open and the inbox says it's read", () => {
    const rows = inboxRows({
      attention: INBOX_SAMPLE.attention,
      threads: SAMPLE.threads,
      details: {
        ...DETAILS,
        messages: [READ_MESSAGE, { ...MESSAGES[0]!, readAt: READ_MESSAGE.readAt }, MESSAGES[1]!],
      },
      showRead: true,
      project: null,
    });
    expect(rows.filter((row) => row.messageId === MESSAGES[0]!.id)).toHaveLength(1);
    expect(rows.filter((row) => row.group === "read").map((row) => row.messageId)).toEqual([
      READ_MESSAGE.id,
    ]);
  });

  it("shows the directory an approval's input names, as Codex's do", () => {
    const [approval] = rowsOf(INBOX_SAMPLE.attention);
    const codex = { ...APPROVAL, input: { command: "make", cwd: `${HOME_DIR}/elsewhere` } };
    const details = { ...DETAILS, approvals: new Map([[APPROVAL.id, codex]]) };
    expect(text(itemStripLines(approval!, { now: NOW, details, homeDir: HOME_DIR }, 100))[1]).toBe(
      " Bash: make  in ~/elsewhere",
    );
  });

  it("shows where an approval's call runs, under the home directory as ~", () => {
    const [approval] = rowsOf(INBOX_SAMPLE.attention);
    expect(
      text(itemStripLines(approval!, { now: NOW, details: DETAILS, homeDir: HOME_DIR }, 100)),
    ).toEqual([
      " ■ fix-peek-scroll  approval · 4m ago",
      " Bash: vp test run test/peek.test.ts  in ~/wt/regent.fix-peek-scroll",
    ]);
  });
});
