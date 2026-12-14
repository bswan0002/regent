/**
 * Hover in `regent tui` (#788): the hover reducer, which keeps the hover it has for motion within
 * one target, and, drawn over the sample fleet, the pointer tinting a header tab, a Fleet row, or a
 * menu item apart from the selection, and the tint clearing off them, on a key, and when the
 * layout changes.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";
import { type HoverTarget, hoverStep, shownHover } from "../src/tui/hover.ts";
import { cells } from "../src/tui/line.ts";
import { QUIET_CHAT, renderTui } from "./tuiRender.ts";
import { INBOX_SAMPLE, SAMPLE, sampleInbox, thread } from "./tuiSample.ts";

// The tints are colours, so this file's Ink draws them: set before chalk reads it at import.
vi.hoisted(() => {
  process.env["FORCE_COLOR"] = "3";
});

const ROW: HoverTarget = { kind: "line", key: "worker" };

describe("hoverStep", () => {
  it("keeps the same hover for the same target in the same layout, so nothing redraws", () => {
    const first = hoverStep(null, ROW, "a");
    expect(first).toEqual({ target: ROW, layout: "a" });
    // A new but equal target is still the hover it had.
    expect(hoverStep(first, { kind: "line", key: "worker" }, "a")).toBe(first);
    const tab = hoverStep(null, { kind: "tab", view: "inbox" }, "a");
    expect(hoverStep(tab, { kind: "tab", view: "inbox" }, "a")).toBe(tab);
    const item = hoverStep(null, { kind: "menu", box: "sub", index: 2 }, "a");
    expect(hoverStep(item, { kind: "menu", box: "sub", index: 2 }, "a")).toBe(item);
    // Over nothing clickable, twice: null both times.
    expect(hoverStep(null, null, "a")).toBeNull();
  });

  it("moves to another target, clears off them, and starts again in another layout", () => {
    const first = hoverStep(null, ROW, "a");
    expect(hoverStep(first, { kind: "line", key: "lead" }, "a")).toEqual({
      target: { kind: "line", key: "lead" },
      layout: "a",
    });
    expect(hoverStep(first, { kind: "menu", box: "main", index: 0 }, "a")?.target.kind).toBe(
      "menu",
    );
    expect(hoverStep(first, { kind: "menu", box: "main", index: 0 }, "a")).not.toBe(
      hoverStep(first, { kind: "menu", box: "sub", index: 0 }, "a"),
    );
    expect(hoverStep(first, null, "a")).toBeNull();
    const moved = hoverStep(first, ROW, "b");
    expect(moved).not.toBe(first);
    expect(moved).toEqual({ target: ROW, layout: "b" });
  });

  it("is shown only in the layout it was found in", () => {
    const hover = hoverStep(null, ROW, "a");
    expect(shownHover(hover, "a")).toEqual(ROW);
    expect(shownHover(hover, "b")).toBeNull();
    expect(shownHover(null, "a")).toBeNull();
  });
});

/** The cells on `line` before `text`, as the terminal counts them. */
const cellsBefore = (line: string, text: string) => cells(line.slice(0, line.indexOf(text)));

/** The SGR background each tint draws: the selection's, and the fainter hover's. */
const SELECTION = "\u001B[48;2;44;49;58m";
const HOVER = "\u001B[48;2;35;39;46m";

/** The 1-based cells of a raw frame line drawn on the hover's background. */
const hoverColumns = (raw: string): ReadonlyArray<number> => {
  const tinted: Array<number> = [];
  let on = false;
  let column = 1;
  for (const piece of raw.split(/(\u001B\[[0-9;]*m)/)) {
    if (piece.startsWith("\u001B[")) {
      if (piece === HOVER) on = true;
      else if (/^\u001B\[(?:0|49)?m$/.test(piece) || piece.includes("[48;")) on = false;
      continue;
    }
    for (const char of piece) {
      for (let cell = 0; cell < cells(char); cell++) {
        if (on) tinted.push(column);
        column++;
      }
    }
  }
  return tinted;
};

describe("hover in regent tui", () => {
  /** The 1-based screen row of the line that holds `text`. */
  const rowWith = (lines: ReadonlyArray<string>, text: string) =>
    lines.findIndex((line) => line.includes(text)) + 1;
  /** The 1-based cell where `text` starts on its line. */
  const columnOf = (lines: ReadonlyArray<string>, text: string) =>
    cellsBefore(
      lines.find((line) => line.includes(text))!,
      text,
    ) + 1;
  /** The raw frame's line at a 1-based screen row, with its styling. */
  const rawLine = (raw: string, row: number) => raw.split("\n")[row - 1] ?? "";

  it.effect("tints the row, tab, or menu item under the pointer, and nothing else", () =>
    Effect.gen(function* () {
      const tui = yield* renderTui(100, 30);
      yield* tui.emit(SAMPLE);
      const hovered = () => tui.raw().includes(HOVER);
      expect(hovered()).toBe(false);

      // A row that is not selected: tinted, and the selection stays where it was.
      const selected = tui.selectedLine();
      const row = rowWith(tui.lines(), "tui-design");
      yield* tui.move(30, row);
      yield* tui.renders("the row hovered", hovered);
      expect(rawLine(tui.raw(), row)).toContain(HOVER);
      expect(tui.raw()).toContain(SELECTION);
      expect(tui.selectedLine()).toBe(selected);

      // Motion within the row draws nothing new.
      const drawn = tui.frames().length;
      yield* tui.move(31, row);
      yield* tui.move(40, row);
      // Moving off it clears the tint; the frame after that is the first since the row's.
      yield* tui.move(30, 29);
      yield* tui.renders("the hover cleared", () => !hovered());
      expect(tui.frames().length).toBe(drawn + 1);

      // The blank cell just left of the Inbox tab is not the tab (#824): it draws no hover, so
      // the tab's is the first frame after it.
      const unhovered = tui.frames().length;
      yield* tui.move(columnOf(tui.lines(), "Inbox") - 1, 1);
      // The tint covers the label's text, its counts included, and never the rule.
      yield* tui.move(columnOf(tui.lines(), "Inbox"), 1);
      yield* tui.renders("the tab hovered", () => rawLine(tui.raw(), 1).includes(HOVER));
      expect(tui.frames().length).toBe(unhovered + 1);
      const inbox = tui.lines()[0]!.match(/Inbox(?: \d+)?(?: · \d+ new)?/)![0];
      const from = columnOf(tui.lines(), "Inbox");
      const columns = Array.from({ length: cells(inbox) }, (_, i) => from + i);
      expect(hoverColumns(rawLine(tui.raw(), 1))).toEqual(columns);
      expect(hoverColumns(rawLine(tui.raw(), 2))).toEqual([]);
      // The rule below the button is not part of it: moving onto it clears the tint.
      yield* tui.move(columnOf(tui.lines(), "Inbox") + 1, 2);
      yield* tui.renders("the hover cleared on the rule", () => !hovered());
      // The header's Inbox tab.
      yield* tui.move(columnOf(tui.lines(), "Inbox") + 1, 1);
      yield* tui.renders("the tab hovered", () => rawLine(tui.raw(), 1).includes(HOVER));
      // A key clears it.
      yield* tui.press("j");
      yield* tui.renders("the hover cleared by a key", () => !hovered());

      // The selected row shows the selection's tint, not the hover's.
      expect(tui.selectedLine()).toContain("tui-design");
      yield* tui.move(30, row);
      yield* tui.move(30, rowWith(tui.lines(), "fix-peek-scroll"));
      yield* tui.renders("another row hovered", hovered);
      // A menu item, and the menu opening clears the hovered row.
      yield* tui.press("m");
      yield* tui.renders("the menu", () => tui.lines().some((line) => line.includes("│ Archive…")));
      expect(hovered()).toBe(false);
      const archive = rowWith(tui.lines(), "│ Archive…");
      yield* tui.move(columnOf(tui.lines(), "Archive…"), archive);
      yield* tui.renders("the item hovered", () => rawLine(tui.raw(), archive).includes(HOVER));
      // The selected item keeps the selection's tint, not the hover's.
      const open = rowWith(tui.lines(), "│ Open ");
      expect(rawLine(tui.raw(), open)).toContain(SELECTION);
      // A row under an open menu is not hovered: a click there only closes the menu.
      yield* tui.move(30, 29);
      yield* tui.renders("the hover cleared", () => !hovered());
      yield* tui.press("\u001B");
      yield* tui.renders(
        "the menu closed",
        () => !tui.lines().some((line) => line.includes("│ Archive…")),
      );

      // Clicking still works with motion reported: a left click on the row opens it.
      yield* tui.move(30, row);
      yield* tui.click(30, row);
      yield* tui.renders("the attach", () => tui.attached.length === 1);
      expect(tui.attached).toEqual(["tui-design"]);
    }).pipe(Effect.scoped),
  );

  it.effect.each(["Fleet", "Inbox"] as const)(
    "draws Chat's way back to the %s as that tab, hover and all (#872)",
    (origin) =>
      Effect.gen(function* () {
        const { source: inbox } = sampleInbox();
        const tui = yield* renderTui(100, 30, { chat: QUIET_CHAT, inbox });
        yield* tui.emit(INBOX_SAMPLE);
        if (origin === "Inbox") yield* tui.press("i");
        // The styles the active tab's label starts with, whatever order Ink nests them in.
        const styled = (label: string) => {
          const before = rawLine(tui.raw(), 1).split(label)[0]!;
          return before
            .match(/(?:\u001B\[[0-9;]*m)*$/)![0]
            .split("\u001B")
            .toSorted();
        };
        yield* tui.renders("the active tab", () => styled(origin).includes("[4m"));
        const tab = styled(origin);
        const selected = tui.selectedLine();
        yield* tui.press("C");
        const back = "‹ " + origin;
        yield* tui.renders("the Chat", () => tui.lines()[0]!.includes(back));
        expect(styled(back)).toEqual(tab);
        const from = columnOf(tui.lines(), back);
        const label = Array.from({ length: cells(back) }, (_, i) => from + i);
        const hovered = () => hoverColumns(rawLine(tui.raw(), 1));
        yield* tui.move(from, 1);
        yield* tui.renders("the hover", () => hovered().length > 0);
        expect(hovered()).toEqual(label);
        yield* tui.move(label.at(-1)! + 1, 1);
        yield* tui.renders("the hover cleared beside it", () => hovered().length === 0);
        yield* tui.move(label.at(-1)!, 1);
        yield* tui.renders("the hover at its end", () => hovered().length > 0);
        yield* tui.click(label.at(-1)!, 1);
        yield* tui.renders("the same place", () => tui.selectedLine() === selected);
        expect(styled(origin)).toEqual(tab);
      }).pipe(Effect.scoped),
  );

  it.effect("tints the row scrolled under the pointer once it moves (#868)", () =>
    Effect.gen(function* () {
      const tui = yield* renderTui(80, 17);
      const threads = Array.from({ length: 30 }, (_, at) => ({
        ...thread(`t-${at + 10}`),
        createdAt: `2026-12-04T10:${at + 10}:00Z`,
      }));
      yield* tui.emit({ loaded: true, threads, attention: [] });
      const row = rowWith(tui.lines(), "t-15");
      const hovered = () => tui.raw().includes(HOVER);
      yield* tui.move(30, row);
      yield* tui.renders("the row hovered", hovered);
      yield* tui.wheel("down");
      yield* tui.renders("the tree scrolled", () => rowWith(tui.lines(), "t-18") === row);
      // The pointer has not moved, so what is under it now is not tinted yet.
      expect(hovered()).toBe(false);
      yield* tui.move(31, row);
      yield* tui.renders("the next row hovered", hovered);
      expect(rawLine(tui.raw(), row)).toContain(HOVER);
      expect(rawLine(tui.raw(), row)).toContain("t-18");
    }).pipe(Effect.scoped),
  );

  it.effect("tints the palette's hint, and clears off it and once the palette opens", () =>
    Effect.gen(function* () {
      const tui = yield* renderTui(60, 30, { chat: QUIET_CHAT });
      yield* tui.emit({ loaded: true, attention: [], threads: [thread("reader")] });
      yield* tui.press("C");
      yield* tui.renders("the Chat", () => tui.lines()[0]!.includes("‹ Fleet"));
      const from = columnOf(tui.lines().slice(-1), "ctrl+p commands");
      const tinted = () => hoverColumns(rawLine(tui.raw(), 30));
      expect(tinted()).toEqual([]);
      yield* tui.move(from, 30);
      yield* tui.renders("the hint hovered", () => tinted().length > 0);
      expect(tinted()).toEqual(Array.from({ length: 15 }, (_, i) => from + i));
      yield* tui.move(from - 1, 30);
      yield* tui.renders("no hover", () => tinted().length === 0);
      yield* tui.move(from + 5, 30);
      yield* tui.renders("the hover again", () => tinted().length > 0);
      yield* tui.click(from + 5, 30);
      yield* tui.renders("the palette", () => tui.lines().join("\n").includes("Find a Thread"));
      expect(tui.raw()).not.toContain(HOVER);
    }).pipe(Effect.scoped),
  );
});
