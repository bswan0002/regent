/**
 * The Inbox view (#547, spec `docs/research/tui-redesign.md`, Inbox): the spec's sample Inbox
 * rendered by the app with Ink's test renderer at the spec's widths, its keys and composer (#548),
 * a width sweep, and its lines as pure functions of the items. What its keys do to the Daemon is
 * tested in `tui.test.ts`, against a real one.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type { AttentionItemView } from "../src/attention/attention.ts";
import {
  inboxLines,
  inboxRows,
  itemPane,
  itemStrip,
  noDetails,
  summaryLine,
  summaryOf,
} from "../src/tui/inbox.ts";
import { cells, type Line } from "../src/tui/line.ts";
import { NO_PROJECT } from "../src/threads/vocabulary.ts";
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
  thread,
} from "./tuiSample.ts";

/** The selected item's Thread name, after its bar and glyph. */
const SELECTED_ITEM = /^▌ \S[ •] (\S+)/;

const SPEC_140 = specFrame(`
 Regent · all projects   Fleet  Inbox 6 · 2 new                                                       2 Messages · 2 to answer · 2 problems
───────────────────────────────────────────────────────────────────────────────────────────┬────────────────────────────────────────────────
 For you · 4 · 2 new                                                                       │ ■ fix-peek-scroll asks to run
▌ ■  fix-peek-scroll  Bash: vp test run test/peek.test.ts                               4m │
  ?  style-pass       Should the footer drop the cost segment below 60 columns, or w…   6m │ Bash
  »• lead             Opened PR #541 for the peek fix. CI is green and the reviewer …   4m │ vp test run test/peek.test.ts
  »• footer-fit       The footer fits at 50 columns now: the right group wraps onto …   2m │ in ~/wt/regent.fix-peek-scroll
                                                                                           │
 Problems · 2                                                                              │ For  31m · from lead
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
 Regent · all projects   Fleet  Inbox 6   2 Messages · 2 to answer · 2 problems
────────────────────────────────────────────────────────────────────────────────
 For you · 4 · 2 new
  ■  fix-peek-scroll  Bash: vp test run test/peek.test.ts                    4m
▌ ?  style-pass       Should the footer drop the cost segment below 60 co…   6m
  »• lead             Opened PR #541 for the peek fix. CI is green and th…   4m
  »• footer-fit       The footer fits at 50 columns now: the right group …   2m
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
 Regent · all projects   Fleet  Inbox 6 · 2 new
────────────────────────────────────────────────────────────
 For you · 4 · 2 new
  ■  fix-peek-scroll  Bash: vp test run test/peek.tes…   4m
  ?  style-pass       Should the footer drop the cost…   6m
▌ »• lead             Opened PR #541 for the peek fix…   4m
  »• footer-fit       The footer fits at 50 columns n…   2m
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
 Regent · all projects   Fleet  Inbox 6 · 2 new
────────────────────────────────────────────────
 For you · 4 · 2 new
▌ ■  fix-peek-scroll  Bash: vp test run t…   4m
  ?  style-pass       Should the footer d…   6m
  »• lead             Opened PR #541 for …   4m
  »• footer-fit       The footer fits at …   2m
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

const SPEC_REPLY = specFrame(`
 Regent · all projects   Fleet  Inbox 6   2 Messages · 2 to answer · 2 problems
────────────────────────────────────────────────────────────────────────────────
 For you · 4 · 2 new
  ■  fix-peek-scroll  Bash: vp test run test/peek.test.ts                    4m
  ?  style-pass       Should the footer drop the cost segment below 60 co…   6m
▌ »• lead             Opened PR #541 for the peek fix. CI is green and th…   4m
  »• footer-fit       The footer fits at 50 columns now: the right group …   2m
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
`);

/** The sample Inbox, every project shown, with the item whose Thread is `name` selected. */
const inboxAt = (columns: number, rows: number, name: string) =>
  Effect.gen(function* () {
    const { source, marked, sent } = sampleInbox();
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
    return { tui, marked, sent };
  });

describe("regent tui's Inbox", () => {
  it.effect("draws the spec's 140-column Inbox, an approval in the pane", () =>
    Effect.gen(function* () {
      const { tui } = yield* inboxAt(140, SPEC_140.length, "fix-peek-scroll");
      yield* tui.renders("the approval in the pane", () =>
        tui.lines().some((line) => line.endsWith("│ in ~/wt/regent.fix-peek-scroll")),
      );
      expect(tui.lines()).toEqual(SPEC_140);
    }).pipe(Effect.scoped),
  );

  it.effect("draws the spec's 80-column Inbox, a question in the strip", () =>
    Effect.gen(function* () {
      const { tui } = yield* inboxAt(80, SPEC_80.length, "style-pass");
      yield* tui.renders("the question in the strip", () =>
        tui.lines().some((line) => line.startsWith(" ? style-pass  question")),
      );
      expect(tui.lines()).toEqual(SPEC_80);
    }).pipe(Effect.scoped),
  );

  it.effect("draws the spec's 60-column Inbox, a Message in the strip", () =>
    Effect.gen(function* () {
      const { tui } = yield* inboxAt(60, SPEC_60.length, "lead");
      yield* tui.renders("the Message in the strip", () =>
        tui.lines().some((line) => line.startsWith(" » lead  Message")),
      );
      expect(tui.lines()).toEqual(SPEC_60);
    }).pipe(Effect.scoped),
  );

  it.effect("draws the spec's 48-column Inbox, an approval in the strip", () =>
    Effect.gen(function* () {
      const { tui } = yield* inboxAt(48, SPEC_48.length, "fix-peek-scroll");
      yield* tui.renders("the approval in the strip", () =>
        tui.lines().some((line) => line.startsWith(" ■ fix-peek-scroll  approval")),
      );
      expect(tui.lines()).toEqual(SPEC_48);
    }).pipe(Effect.scoped),
  );

  it.effect("draws the spec's reply frame: the composer above the footer's rule", () =>
    Effect.gen(function* () {
      const { tui, sent } = yield* inboxAt(80, SPEC_REPLY.length, "lead");
      yield* tui.press("r");
      yield* tui.renders("the composer", () => tui.lines().includes(" reply to lead ›"));
      // Typed a key at a time, then pasted.
      for (const key of "Merged.") yield* tui.press(key);
      yield* tui.press(" Retry band-dots now, and settle the reviewer when it's done.");
      yield* tui.renders("the reply wrapped", () =>
        tui.lines().some((line) => line.endsWith(" done.")),
      );
      expect(tui.lines()).toEqual(SPEC_REPLY);
      expect(sent).toEqual([]);
      yield* tui.press(KEYS.enter);
      yield* tui.renders("the composer closed", () => tui.lines().at(-1)!.startsWith(" r reply"));
      expect(sent).toEqual([
        "send lead: Merged. Retry band-dots now, and settle the reviewer when it's done.",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("sends nothing when Esc closes the composer, and edits its text", () =>
    Effect.gen(function* () {
      const { tui, sent } = yield* inboxAt(80, 24, "style-pass");
      yield* tui.press("r");
      yield* tui.renders("the composer", () => tui.lines().includes(" answer style-pass ›"));
      expect(tui.lines().at(-1)).toBe(
        " ⏎ send  Esc cancel                                                      ? help",
      );
      // Keys the Inbox binds are text here; ⏎ on no text sends nothing.
      yield* tui.press(KEYS.enter);
      for (const key of ["y", "q", "x", "?", "i"]) yield* tui.press(key);
      yield* tui.renders("the text", () => tui.lines().includes(" answer style-pass › yqx?i"));
      yield* tui.press("\u007F");
      yield* tui.press("\u007F");
      yield* tui.renders("the text edited", () => tui.lines().includes(" answer style-pass › yqx"));
      yield* tui.press("\u001B");
      yield* tui.renders("the composer closed", () => tui.lines().at(-1)!.startsWith(" r answer"));
      expect(tui.lines().join("\n")).not.toContain("answer style-pass ›");
      // The next key goes to the Inbox again: the item's keys are unchanged, and nothing was sent.
      yield* tui.press("d");
      yield* tui.press(KEYS.down);
      yield* tui.renders("the selection moving", () => /^▌ »• lead/.test(tui.selectedLine() ?? ""));
      expect(sent).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("shows a long draft's end, and keeps the footer", () =>
    Effect.gen(function* () {
      const { tui } = yield* inboxAt(80, 24, "style-pass");
      yield* tui.press("r");
      yield* tui.renders("the composer", () => tui.lines().includes(" answer style-pass ›"));
      yield* tui.press(`\u001B[200~${"word ".repeat(400)}end\u001B[201~`);
      yield* tui.renders("the draft's end", () =>
        tui.lines().some((line) => line.trimEnd().endsWith("word end")),
      );
      expect(tui.lines()).toHaveLength(24);
      expect(tui.lines().at(-1)).toBe(
        " ⏎ send  Esc cancel                                                      ? help",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("takes a paste as the composer's text, never as a key, and ignores clicks there", () =>
    Effect.gen(function* () {
      const { tui, sent } = yield* inboxAt(140, 24, "fix-peek-scroll");
      /** Text pasted in bracketed paste mode, as a terminal sends it. */
      const paste = (text: string) => tui.press(`\u001B[200~${text}\u001B[201~`);
      // A pasted Y on an approval allows nothing.
      yield* paste("Y");
      yield* tui.press("d");
      yield* tui.renders("the composer", () =>
        tui.lines().some((line) => line.startsWith(" deny fix-peek-scroll because ›")),
      );
      expect(sent).toEqual([]);
      // A pasted line break is a space, and sends nothing.
      yield* paste("Not\rnow.");
      yield* tui.renders("the pasted reason", () =>
        tui.lines().some((line) => line.startsWith(" deny fix-peek-scroll because › Not now.")),
      );
      expect(sent).toEqual([]);
      // A click on another item leaves the selection on the one the composer answers.
      const lead = tui.lines().findIndex((line) => / »• lead /.test(line));
      yield* tui.press(`\u001B[<0;5;${lead + 1}M\u001B[<0;5;${lead + 1}m`);
      yield* tui.press(KEYS.enter);
      yield* tui.renders("the denial", () => sent.length === 1);
      expect(sent).toEqual(["approval fix-peek-scroll: deny Not now."]);
      expect(tui.selectedLine()).toMatch(/^▌ ■ {2}fix-peek-scroll/);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { columns: 80, rows: 12 },
    { columns: 140, rows: 10 },
  ])(
    "shows the command's directory before allowing it in a $columns×$rows Inbox",
    ({ columns, rows }) =>
      Effect.gen(function* () {
        const { source, sent } = sampleInbox();
        const tui = yield* renderTui(columns, rows, {
          all: true,
          inbox: {
            ...source,
            approval: () =>
              Promise.resolve({
                ...APPROVAL,
                tool: "command",
                input: { command: "make test", cwd: "/other/project" },
              }),
          },
        });
        yield* tui.emit({
          ...INBOX_SAMPLE,
          attention: INBOX_SAMPLE.attention.filter((item) => item.kind === "approval-pending"),
        });
        yield* tui.press("i");
        const frame = () => tui.lines().join("\n");
        yield* tui.renders(
          "the selected command",
          () => frame().includes("command: make test") && frame().includes("y allow"),
        );
        expect(frame()).toContain("in /other/project");
        expect(tui.lines()).toHaveLength(rows);
        yield* tui.resize(28, 7);
        yield* tui.renders(
          "a list too small for the command and the directory",
          () => tui.lines().length === 7,
        );
        expect(frame()).not.toContain("y allow");
        yield* tui.press("y");
        yield* tui.press("Y");
        yield* tui.resize(columns, rows);
        yield* tui.renders("the directory after resizing back", () =>
          frame().includes("in /other/project"),
        );
        expect(sent).toEqual([]);
        yield* tui.press("y");
        yield* tui.renders("the decision", () => frame().includes("allow once."));
        expect(sent).toEqual(["approval fix-peek-scroll: allow once"]);
      }).pipe(Effect.scoped),
  );

  it.effect.each([28, 48, 120])(
    "keeps the directory and withholds allow when a long command overflows a %i-column Inbox",
    (columns) =>
      Effect.gen(function* () {
        const { source, sent } = sampleInbox();
        const command =
          "vp test run test/tuiInbox.test.ts test/tuiBindings.test.ts test/conversation.test.ts test/chatAttached.test.ts test/chatFinals.test.ts test/nativeHistory.test.ts";
        const tui = yield* renderTui(columns, 12, {
          all: true,
          inbox: {
            ...source,
            approval: () =>
              Promise.resolve({
                ...APPROVAL,
                tool: "command",
                input: { command, cwd: "/other/project" },
              }),
          },
        });
        yield* tui.emit({
          ...INBOX_SAMPLE,
          attention: INBOX_SAMPLE.attention.filter((item) => item.kind === "approval-pending"),
        });
        yield* tui.press("i");
        const frame = () => tui.lines().join("\n");
        yield* tui.renders("the selected call", () => frame().includes("vp test"));
        expect(frame()).toContain("in /other/project");
        expect(frame()).not.toContain("y allow");
        yield* tui.press("y");
        yield* tui.press("Y");
        yield* tui.resize(140, 26);
        yield* tui.renders(
          "room for the whole command",
          () => frame().includes("test/nativeHistory.test.ts") && frame().includes("y allow"),
        );
        expect(frame()).toContain("in /other/project");
        expect(sent).toEqual([]);
        yield* tui.press("Y");
        yield* tui.renders("the session decision", () => frame().includes("allow session."));
        expect(sent).toEqual(["approval fix-peek-scroll: allow session"]);
      }).pipe(Effect.scoped),
  );

  it.effect.each(["loading", "unavailable"])(
    "does not allow a call or guess its directory while approval details are %s",
    (state) =>
      Effect.gen(function* () {
        const { source, sent } = sampleInbox();
        const lookup = Promise.withResolvers<typeof APPROVAL>();
        const loading = state === "loading";
        const tui = yield* renderTui(loading ? 80 : 140, 24, {
          all: true,
          inbox: {
            ...source,
            approval: () => (loading ? lookup.promise : Promise.reject(new Error("offline"))),
          },
        });
        yield* tui.emit({
          ...INBOX_SAMPLE,
          attention: INBOX_SAMPLE.attention.filter((item) => item.kind === "approval-pending"),
        });
        yield* tui.press("i");
        const frame = () => tui.lines().join("\n");
        yield* tui.renders("the approval lookup state", () =>
          frame().includes(loading ? "Loading approval" : "Approval unavailable"),
        );
        expect(frame()).not.toContain("y allow");
        expect(frame()).not.toContain("in ~/wt/regent.fix-peek-scroll");
        yield* tui.press("y");
        yield* tui.press("Y");
        yield* tui.press("d");
        yield* tui.renders("the denial composer", () =>
          frame().includes("deny fix-peek-scroll because"),
        );
        expect(sent).toEqual([]);
        if (loading) {
          yield* tui.press("\u001B");
          yield* tui.renders(
            "the composer closing",
            () => !frame().includes("deny fix-peek-scroll because"),
          );
          lookup.resolve({ ...APPROVAL, input: { command: "make test", cwd: "/other/project" } });
          yield* tui.renders("the requested command directory", () =>
            frame().includes("in /other/project"),
          );
          yield* tui.press("Y");
          yield* tui.renders("the session decision", () => frame().includes("allow session."));
          expect(sent).toEqual(["approval fix-peek-scroll: allow session"]);
        } else {
          yield* tui.press(KEYS.enter);
          yield* tui.renders("the denial", () => frame().includes("deny (no reason)."));
          expect(sent).toEqual(["approval fix-peek-scroll: deny (no reason)"]);
        }
      }).pipe(Effect.scoped),
  );

  it.effect("answers an approval on y and Y, and denies it with a reason on d", () =>
    Effect.gen(function* () {
      const { tui, sent } = yield* inboxAt(140, 24, "fix-peek-scroll");
      yield* tui.press("y");
      yield* tui.renders("the outcome", () =>
        tui.lines().some((line) => line.includes("✓ Did approval fix-peek-scroll: allow once.")),
      );
      yield* tui.press("Y");
      yield* tui.press("d");
      yield* tui.renders("the composer", () =>
        tui.lines().some((line) => line.startsWith(" deny fix-peek-scroll because ›")),
      );
      // The composer closes the pane with its own rule.
      expect(tui.lines().at(-4)).toMatch(/^─+┴─+$/);
      expect(tui.lines().at(-2)).toBe("─".repeat(140));
      yield* tui.press(KEYS.enter);
      yield* tui.renders("the composer closed", () => tui.lines().at(-1)!.startsWith(" y allow"));
      yield* tui.press("d");
      yield* tui.press("Not now.");
      yield* tui.press(KEYS.enter);
      yield* tui.renders("the second denial", () => sent.length === 4);
      expect(sent).toEqual([
        "approval fix-peek-scroll: allow once",
        "approval fix-peek-scroll: allow session",
        "approval fix-peek-scroll: deny (no reason)",
        "approval fix-peek-scroll: deny Not now.",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("resets a spent budget on b, and messages a problem's Thread on r", () =>
    Effect.gen(function* () {
      const { tui, sent } = yield* inboxAt(80, 24, "band-dots");
      yield* tui.press(KEYS.up);
      yield* tui.renders("the spent budget selected", () =>
        /^▌ ⏸ {2}style-pass/.test(tui.selectedLine() ?? ""),
      );
      yield* tui.press("b");
      yield* tui.renders("the reset", () => sent.length === 1);
      yield* tui.press(KEYS.down);
      yield* tui.renders("the failure selected", () =>
        /^▌ ✗ {2}band-dots/.test(tui.selectedLine() ?? ""),
      );
      yield* tui.press("r");
      yield* tui.renders("the composer", () => tui.lines().includes(" message band-dots ›"));
      yield* tui.press("Retry it.");
      yield* tui.press(KEYS.enter);
      yield* tui.renders("the Message", () => sent.length === 2);
      expect(sent).toEqual(["reset style-pass", "send band-dots: Retry it."]);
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
      yield* tui.renders("the Inbox", () => tui.lines()[2] === " For you · 4 · 2 new");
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
      expect(tui.selectedLine()).toMatch(/^▌ »• lead/);
      expect(tui.lines().at(-1)).toMatch(/^ r reply {2}x mark read {2}o open Thread/);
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
      expect(tui.lines().at(-1)).toMatch(
        /^ r message Thread {2}v peek {2}o open Thread {2}i fleet/,
      );
      // The pane lists the item's own keys after it.
      expect(tui.lines().some((line) => line.endsWith("│ r message Thread  v peek"))).toBe(true);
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
      expect(tui.lines()[0]).toBe(" Regent · regent   Fleet  Inbox");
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

  it("names an item about no Thread Regent", () => {
    const item = { ...INBOX_SAMPLE.attention.at(-1)!, thread: null, threadId: null };
    expect(rowsOf([item]).map((row) => row.name)).toEqual(["Regent"]);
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

  it("lists read Messages from the one project shown, and none from others", () => {
    const elsewhere = { ...READ_MESSAGE, id: "human:other-0", from: "pi-package:style-pass" };
    const outside = { ...READ_MESSAGE, id: "human:outside-0", from: ":scratch" };
    const readIn = (project: string | null) =>
      inboxRows({
        attention: INBOX_SAMPLE.attention,
        threads: SAMPLE.threads,
        details: { ...DETAILS, messages: [READ_MESSAGE, elsewhere, outside, ...MESSAGES] },
        showRead: true,
        project,
      })
        .filter((row) => row.group === "read")
        .map((row) => [row.messageId, row.name]);
    expect(READ_MESSAGE.from).toBe("regent:lead");
    expect(readIn("regent")).toEqual([["human:lead-0", "lead"]]);
    expect(readIn("pi-package")).toEqual([["human:other-0", "style-pass"]]);
    expect(readIn(NO_PROJECT)).toEqual([["human:outside-0", "scratch"]]);
    expect(readIn(null)).toHaveLength(3);
  });

  it("withholds the approval directory in the pane and strip until the call is known", () => {
    const [row] = rowsOf(INBOX_SAMPLE.attention);
    const context = { now: NOW, details: noDetails, homeDir: HOME_DIR };
    for (const lines of [
      itemStrip(row!, context, 100).lines,
      itemPane(row!, context, [], 48).lines,
    ]) {
      const shown = text(lines).join("\n");
      expect(shown).not.toContain("in ~/wt/regent.fix-peek-scroll");
      expect(shown).toContain("Loading approval");
    }
  });

  it("shows the directory an approval's input names, as Codex's do", () => {
    const [approval] = rowsOf(INBOX_SAMPLE.attention);
    const codex = { ...APPROVAL, input: { command: "make", cwd: `${HOME_DIR}/elsewhere` } };
    const details = { ...DETAILS, approvals: new Map([[APPROVAL.id, codex]]) };
    expect(text(itemStrip(approval!, { now: NOW, details, homeDir: HOME_DIR }, 100).lines)[1]).toBe(
      " Bash: make  in ~/elsewhere",
    );
  });

  it("withholds allow when the directory itself exceeds the preview", () => {
    const [row] = rowsOf(INBOX_SAMPLE.attention);
    const call = { ...APPROVAL, input: { command: "make", cwd: "/project/東京".repeat(30) } };
    const details = { ...DETAILS, approvals: new Map([[APPROVAL.id, call]]) };
    const context = { now: NOW, details };
    expect(itemStrip(row!, context, 48).allow).toBe(false);
    expect(itemPane(row!, context, [], 48, 8).allow).toBeFalsy();
    expect(itemPane(row!, context, [], 48, 30).allow).toBe(true);
  });

  it("shows an approval's whole input in the pane, not only what it acts on", () => {
    const [approval] = rowsOf(INBOX_SAMPLE.attention);
    const edit = {
      ...APPROVAL,
      tool: "Edit",
      input: { file_path: "src/peek.ts", old_string: "a\nb", new_string: "c", cwd: "/x" },
    };
    const details = { ...DETAILS, approvals: new Map([[APPROVAL.id, edit]]) };
    const pane = text(itemPane(approval!, { now: NOW, details, homeDir: HOME_DIR }, [], 48).lines);
    expect(pane.slice(2, 7)).toEqual([
      " Edit",
      " src/peek.ts",
      " old_string: a b",
      " new_string: c",
      " in /x",
    ]);
  });

  it("shows an approval's Request past its first line, as far as the pane's height goes (#853)", () => {
    const [approval] = rowsOf(INBOX_SAMPLE.attention);
    const worker = thread("fix-peek-scroll", {
      request: { text: "Fix #540.", excerpt: `Fix #540.\n\n${"word ".repeat(60)}`, minutes: 31 },
    });
    const paneAt = (height?: number) =>
      text(
        itemPane(
          { ...approval!, thread: worker },
          { now: NOW, details: DETAILS, homeDir: HOME_DIR },
          [],
          30,
          height,
        ).lines,
      );
    const whole = paneAt();
    const at = whole.indexOf(" Fix #540.");
    expect(whole.slice(at, at + 3)).toEqual([" Fix #540.", "", " word word word word word"]);
    expect(whole.slice(at + 2)).toHaveLength(12);
    const short = paneAt(at + 4);
    expect(short).toHaveLength(at + 4);
    expect(short.at(-1)).toBe(" word word word word word…");
  });

  it("ends a pane too short for the whole text in …, and keeps the item's keys", () => {
    const rows = rowsOf(INBOX_SAMPLE.attention);
    const message = rows.find((row) => row.what === "message")!;
    const body = "word ".repeat(80).trim();
    const details = { ...DETAILS, messages: [{ ...MESSAGES[0]!, id: message.messageId!, body }] };
    const keys: Line = [{ text: "r reply" }];
    const pane = text(
      itemPane(message, { now: NOW, details, homeDir: HOME_DIR }, keys, 30, 8).lines,
    );
    expect(pane).toHaveLength(8);
    expect(pane[5]!.endsWith("…")).toBe(true);
    expect(pane.slice(6)).toEqual(["", " r reply"]);
  });

  it("shows where an approval's call runs, under the home directory as ~", () => {
    const [approval] = rowsOf(INBOX_SAMPLE.attention);
    expect(
      text(itemStrip(approval!, { now: NOW, details: DETAILS, homeDir: HOME_DIR }, 100).lines),
    ).toEqual([
      " ■ fix-peek-scroll  approval · 4m ago",
      " Bash: vp test run test/peek.test.ts  in ~/wt/regent.fix-peek-scroll",
    ]);
  });
});
