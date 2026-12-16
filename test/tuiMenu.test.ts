/**
 * The Fleet view's context menu (#782): its items, where it is drawn, how keys and clicks move
 * through it, and, drawn over the sample fleet, a right click or `m` opening it, its items running,
 * and Archive asking first.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { type Menu, menuBoxes, menuClick, menuHit, menuItems, menuKey } from "../src/tui/menu.ts";
import { KEYS, renderTui } from "./tuiRender.ts";
import { SAMPLE, thread } from "./tuiSample.ts";

const LAYOUTS = ["tab", "float", "side"];
const labels = (items: ReturnType<typeof menuItems>) => items.map((item) => item.label);
const menu = (fields: Partial<Menu> = {}): Menu => ({
  threadId: "worker",
  layouts: LAYOUTS,
  anchor: { column: 10, row: 5 },
  index: 0,
  sub: null,
  ...fields,
});

describe("the menu's items", () => {
  it("are those that apply to the Thread", () => {
    expect(labels(menuItems(thread("worker"), LAYOUTS))).toEqual([
      "Open",
      "Open in",
      "Move Thread…",
      "Archive…",
    ]);
    // An attached Thread is focused, not opened elsewhere.
    expect(labels(menuItems(thread("lead", { attach: "running" }), LAYOUTS))).toEqual([
      "Focus",
      "Move Thread…",
      "Archive…",
    ]);
    // The owner of an isolated workspace refreshes its pull requests (#798).
    expect(labels(menuItems(thread("worker", { branch: "worker" }), LAYOUTS))).toEqual([
      "Open",
      "Open in",
      "Refresh pull requests",
      "Move Thread…",
      "Archive…",
    ]);
    // So does a shared Thread linked to a pull request (#948).
    const linked = {
      ...thread("worker"),
      pullRequestLink: "https://github.com/acme/widgets/pull/12",
    };
    expect(labels(menuItems(linked, LAYOUTS))).toContain("Refresh pull requests");
    const archived = { ...thread("gone"), archivedAt: "2026-12-04T11:00:00.000Z" };
    expect(labels(menuItems(archived, LAYOUTS))).toEqual([]);
  });

  it("list the named layouts under Open in", () => {
    const openIn = menuItems(thread("worker"), LAYOUTS)[1]!;
    expect("submenu" in openIn && openIn.submenu.map((item) => item.label)).toEqual(LAYOUTS);
  });
});

describe("the menu's boxes", () => {
  const items = menuItems(thread("worker"), LAYOUTS);

  it("open at the anchor, and stay on the screen", () => {
    const { main } = menuBoxes(menu(), items, { columns: 80, rows: 24 });
    expect(main).toMatchObject({ left: 9, top: 4, width: 18 });
    const corner = menuBoxes(menu({ anchor: { column: 80, row: 24 } }), items, {
      columns: 80,
      rows: 24,
    }).main;
    expect(corner).toMatchObject({ left: 62, top: 18 });
  });

  it("put the submenu beside its item, on the left when the right has no room", () => {
    const open = menu({ index: 1, sub: 0 });
    expect(menuBoxes(open, items, { columns: 80, rows: 24 }).sub).toMatchObject({
      left: 27,
      top: 5,
    });
    const atEdge = menuBoxes({ ...open, anchor: { column: 70, row: 5 } }, items, {
      columns: 80,
      rows: 24,
    });
    expect(atEdge.sub!.left + atEdge.sub!.width).toBe(atEdge.main.left);
  });

  it("show as many layouts as fit, scrolled to keep the selected one in sight", () => {
    const many = Array.from({ length: 27 }, (_, at) => `layout-${at}`);
    const long = menuItems(thread("worker"), many);
    const boxes = menuBoxes(menu({ layouts: many, index: 1, sub: 26 }), long, {
      columns: 80,
      rows: 24,
    });
    expect(boxes.sub).toMatchObject({ top: 0, first: 5, selected: 21 });
    expect(boxes.sub!.items).toHaveLength(22);
    expect(boxes.sub!.items.at(-1)!.label).toBe("layout-26");
    // A click on the last row shown hits the last layout.
    expect(menuHit(boxes, boxes.sub!.left + 2, 23)).toEqual({ box: "sub", index: 26 });
  });

  it("are hit by item, border, or not at all", () => {
    const boxes = menuBoxes(menu({ index: 1, sub: 0 }), items, { columns: 80, rows: 24 });
    // The menu's first item is on the row under its top border.
    expect(menuHit(boxes, 12, 6)).toEqual({ box: "main", index: 0 });
    expect(menuHit(boxes, 12, 5)).toEqual({ box: "main", index: null });
    expect(menuHit(boxes, 31, 8)).toEqual({ box: "sub", index: 1 });
    expect(menuHit(boxes, 1, 1)).toBeUndefined();
  });
});

describe("moving through the menu", () => {
  const items = menuItems(thread("worker"), LAYOUTS);

  it("moves, opens the submenu, and runs the item chosen", () => {
    let at = menu();
    at = menuKey(at, items, "down").menu!;
    expect(at).toMatchObject({ index: 1, sub: null });
    at = menuKey(at, items, "into").menu!;
    expect(at.sub).toBe(0);
    at = menuKey(at, items, "down").menu!;
    expect(menuKey(at, items, "choose")).toEqual({
      menu: null,
      run: { kind: "open-in", layout: "float" },
    });
    expect(menuKey(at, items, "back").menu!.sub).toBeNull();
    // Down stops at the last item.
    expect(menuKey(menu({ index: 3 }), items, "down").menu!.index).toBe(3);
    expect(menuKey(menu({ index: 3 }), items, "choose").run).toEqual({ kind: "archive" });
    expect(menuKey(menu({ index: 2 }), items, "choose").run).toEqual({ kind: "move" });
  });

  it("runs a clicked item, opens a clicked submenu, and closes on a click outside", () => {
    expect(menuClick(menu(), items, { box: "main", index: 3 }).run).toEqual({ kind: "archive" });
    expect(menuClick(menu(), items, { box: "main", index: 1 }).menu).toMatchObject({
      index: 1,
      sub: 0,
    });
    expect(menuClick(menu({ index: 1, sub: 0 }), items, { box: "sub", index: 2 }).run).toEqual({
      kind: "open-in",
      layout: "side",
    });
    expect(menuClick(menu(), items, { box: "main", index: null }).menu).toEqual(menu());
    expect(menuClick(menu(), items, undefined)).toEqual({ menu: null });
  });
});

describe("the menu in regent tui", () => {
  /** The 1-based screen row of the line that holds `text`. */
  const rowWith = (lines: ReadonlyArray<string>, text: string) =>
    lines.findIndex((line) => line.includes(text)) + 1;
  /** The 1-based cell where `text` starts on its line. */
  const columnOf = (lines: ReadonlyArray<string>, text: string) =>
    lines.find((line) => line.includes(text))!.indexOf(text) + 1;
  const ESC = "\u001B";

  it.effect("opens on a right click, runs Open in ▸ float, and closes on Esc or a click", () =>
    Effect.gen(function* () {
      const tui = yield* renderTui(100, 30);
      yield* tui.emit(SAMPLE);
      const row = rowWith(tui.lines(), "tui-design");
      yield* tui.click(30, row, "right");
      yield* tui.renders("the menu", () => tui.lines().some((line) => line.includes("│ Open in")));
      expect(tui.selectedLine()).toContain("tui-design");
      expect(tui.lines()[row]).toContain("│ Open ");
      expect(tui.lines().some((line) => line.includes("│ Archive…"))).toBe(true);

      // ↓ to Open in, → into the layouts, ↓ to float, ⏎.
      yield* tui.press("j");
      yield* tui.press(`${ESC}[C`);
      yield* tui.renders("the layouts", () => tui.lines().some((line) => line.includes("│ float")));
      yield* tui.press("j");
      yield* tui.press(KEYS.enter);
      yield* tui.renders(
        "the menu closed",
        () => !tui.lines().some((line) => line.includes("│ Archive…")),
      );
      expect(tui.attached).toEqual(["tui-design in float"]);

      // m opens it beside the selected row; Esc closes it, and quits nothing.
      yield* tui.press("m");
      yield* tui.renders("the menu", () => tui.lines().some((line) => line.includes("│ Archive…")));
      yield* tui.press(ESC);
      yield* tui.renders(
        "the menu closed",
        () => !tui.lines().some((line) => line.includes("│ Archive…")),
      );

      // A left click on an item runs it; one outside closes the menu, opening nothing.
      yield* tui.click(30, row, "right");
      yield* tui.renders("the menu", () => tui.lines().some((line) => line.includes("│ Archive…")));
      yield* tui.click(columnOf(tui.lines(), "Archive…"), rowWith(tui.lines(), "│ Archive…"));
      yield* tui.renders("its question", () =>
        tui.lines().join("\n").includes("Archive tui-design?"),
      );
      yield* tui.press("n");
      yield* tui.click(30, row, "right");
      yield* tui.renders("the menu", () => tui.lines().some((line) => line.includes("│ Archive…")));
      yield* tui.click(95, 2);
      yield* tui.renders(
        "the menu closed",
        () => !tui.lines().some((line) => line.includes("│ Archive…")),
      );
      expect(tui.attached).toEqual(["tui-design in float"]);
    }).pipe(Effect.scoped),
  );

  it.effect("asks before Archive, from the menu or X, and archives only on y", () =>
    Effect.gen(function* () {
      const tui = yield* renderTui(100, 30);
      yield* tui.emit(SAMPLE);
      yield* tui.select("tui-design");
      yield* tui.press("m");
      yield* tui.renders("the menu", () => tui.lines().some((line) => line.includes("│ Archive…")));
      yield* tui.click(columnOf(tui.lines(), "Archive…"), rowWith(tui.lines(), "│ Archive…"));
      yield* tui.renders("the question", () =>
        tui
          .lines()
          .some((line) => line.includes("? Archive tui-design? It stops it and its children")),
      );
      // Keys other than y and n leave it asking.
      yield* tui.press("j");
      yield* tui.press("n");
      yield* tui.renders("kept", () =>
        tui.lines().some((line) => line.includes("Kept tui-design.")),
      );
      expect(tui.archived).toEqual([]);
      expect(tui.selectedLine()).toContain("tui-design");

      yield* tui.press("X");
      yield* tui.renders("the question", () =>
        tui.lines().some((line) => line.includes("? Archive tui-design")),
      );
      yield* tui.press("y");
      yield* tui.renders("archived", () =>
        tui.lines().some((line) => line.includes("Archived tui-design.")),
      );
      expect(tui.archived).toEqual(["tui-design"]);
    }).pipe(Effect.scoped),
  );
});
