/**
 * The Fleet's scroll position (#868): the model, which holds the rows in sight while the tree
 * changes around them, and, drawn over a tree longer than its pane, the wheel and the page keys
 * moving the view alone, while the keys that act on the selection bring it back first.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type { ChatSource } from "../src/tui/chatSource.ts";
import type { FleetState, FleetThread } from "../src/tui/fleetModel.ts";
import { placeScroll, scrollThumb, type TreeScroll } from "../src/tui/treeScroll.ts";
import { KEYS, renderTui, type RenderOptions } from "./tuiRender.ts";
import { thread } from "./tuiSample.ts";

const keys = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, at) => `t${from + at}`);

const scrolled = (fields: Partial<TreeScroll> = {}): TreeScroll => ({
  keys: keys(0, 19),
  first: 8,
  follows: false,
  ...fields,
});

describe("placeScroll", () => {
  it("holds the first row shown while rows come and go above it", () => {
    const was = scrolled();
    const more = ["new", ...keys(0, 19)];
    expect(placeScroll(was, { keys: more, height: 5, selected: 0 }).first).toBe(9);
    const fewer = keys(3, 19);
    expect(placeScroll(was, { keys: fewer, height: 5, selected: 0 }).first).toBe(5);
  });

  it("holds the next row that is left when the first one shown goes", () => {
    const left = [...keys(0, 7), ...keys(10, 19)];
    expect(placeScroll(scrolled(), { keys: left, height: 5, selected: 0 }).first).toBe(8);
    expect(left[8]).toBe("t10");
  });

  it("stays at the top when a row arrives there", () => {
    const more = ["new", ...keys(0, 19)];
    expect(placeScroll(scrolled({ first: 0 }), { keys: more, height: 5, selected: 3 }).first).toBe(
      0,
    );
  });

  it("never scrolls past the last row, in a taller pane or a shorter tree", () => {
    expect(placeScroll(scrolled(), { keys: keys(0, 19), height: 15, selected: 0 }).first).toBe(5);
    expect(placeScroll(scrolled(), { keys: keys(0, 3), height: 5, selected: 0 }).first).toBe(0);
  });

  it("keeps a followed selection in sight, and scrolls no further than that needs", () => {
    const follows = scrolled({ follows: true });
    const at = (selected: number, height = 5) =>
      placeScroll(follows, { keys: follows.keys, height, selected }).first;
    expect(at(10)).toBe(8);
    expect(at(13)).toBe(9);
    expect(at(2)).toBe(2);
    expect(at(12, 3)).toBe(10);
    // A pane with no room for a row counts as one, so the view settles (#802).
    expect(at(12, 0)).toBe(12);
  });

  it("holds its place when a followed selection leaves the tree, and finds the next one", () => {
    const was = scrolled({ follows: true });
    const without = placeScroll(was, { keys: keys(0, 18), height: 5, selected: null });
    expect(without.first).toBe(8);
    expect(placeScroll(without, { keys: without.keys, height: 5, selected: 2 }).first).toBe(2);
  });

  it("keeps its place while the tree is empty, as between two snapshots", () => {
    const was = scrolled();
    expect(placeScroll(was, { keys: [], height: 5, selected: null })).toBe(was);
  });

  it("is the same scroll when nothing changed, so a render can settle", () => {
    const was = scrolled();
    expect(placeScroll(was, { keys: was.keys, height: 5, selected: 0 })).toBe(was);
  });
});

describe("scrollThumb", () => {
  it("shows only when rows are out of sight", () => {
    expect(scrollThumb(0, 5, 5)).toBeNull();
    expect(scrollThumb(0, 0, 9)).toBeNull();
    expect(scrollThumb(0, 1, 9)).toBeNull();
  });

  it("touches an end only when the view does", () => {
    expect(scrollThumb(0, 10, 100)).toEqual({ from: 0, to: 1 });
    expect(scrollThumb(1, 10, 100)).toEqual({ from: 1, to: 2 });
    expect(scrollThumb(89, 10, 100)).toEqual({ from: 8, to: 9 });
    expect(scrollThumb(90, 10, 100)).toEqual({ from: 9, to: 10 });
    expect(scrollThumb(5, 10, 20)).toEqual({ from: 3, to: 8 });
  });
});

/** `name-00` on: a name's number is its place in creation order. */
const named = (name: string, count: number, fields: Parameters<typeof thread>[1] = {}) =>
  Array.from({ length: count }, (_, at) => ({
    ...thread(`${name}-${String(at).padStart(2, "0")}`, fields),
    createdAt: `2026-12-04T10:${String(at).padStart(2, "0")}:00Z`,
  }));
const fleet = (threads: ReadonlyArray<FleetThread>): FleetState => ({
  loaded: true,
  threads,
  attention: [],
});

/** A Chat that opens and hears nothing. */
const QUIET_CHAT: ChatSource = {
  settings: () => null,
  speaker: "human",
  follow: () => ({
    page: () => Promise.reject(new Error("unused")),
    receipts: () => Promise.resolve([]),
    stop: () => {},
  }),
  prepare: () => () => Promise.reject(new Error("unused")),
} as unknown as ChatSource;

/** 30 Threads in an 80-column pane with 10 rows for the tree, and what a test reads from it. */
const longTree = (
  options: RenderOptions & { readonly threads?: ReadonlyArray<FleetThread> } = {},
) =>
  Effect.gen(function* () {
    const tui = yield* renderTui(80, 17, options);
    yield* tui.emit(fleet(options.threads ?? named("t", 30)));
    /** The Threads and headings in sight, top to bottom, above the strip. */
    const shown = () => {
      const lines = tui.lines().slice(2);
      return lines
        .slice(
          0,
          lines.findIndex((line) => line.startsWith("──")),
        )
        .flatMap((line) => /[●◐○◌■✓▾▸] (\S+)/.exec(line)?.[1] ?? []);
    };
    const top = (name: string) => tui.renders(`${name} at the top`, () => shown()[0] === name);
    /** The 1-based screen row a Thread or heading is on. */
    const rowOf = (name: string) => shown().indexOf(name) + 3;
    const footer = () => tui.lines().at(-1) ?? "";
    yield* tui.renders("the first page", () => shown().length < 15);
    return { ...tui, shown, top, rowOf, footer };
  });

describe("scrolling the Fleet", () => {
  it.effect("moves the view and leaves the selection on the wheel and the page keys", () =>
    Effect.gen(function* () {
      const tui = yield* longTree();
      const rows = tui.shown().length;
      const first = tui.shown();
      yield* tui.wheel("down");
      yield* tui.top("t-03");
      expect(tui.selectedLine()).toBeUndefined();
      // The detail still says which Thread is selected.
      expect(tui.lines().some((line) => line.startsWith(" t-00"))).toBe(true);
      yield* tui.wheel("down", 3);
      yield* tui.top("t-12");
      yield* tui.wheel("up", 20);
      yield* tui.top("t-00");
      expect(tui.shown()).toEqual(first);
      expect(tui.selectedLine()).toContain("t-00");
      // A page keeps two rows of the one before it.
      yield* tui.press(KEYS.pageDown);
      yield* tui.top(`t-${String(rows - 2).padStart(2, "0")}`);
      yield* tui.press(KEYS.pageUp);
      yield* tui.top("t-00");
      yield* tui.press(KEYS.end);
      yield* tui.top(`t-${30 - rows}`);
      expect(tui.shown().at(-1)).toBe("t-29");
      yield* tui.press(KEYS.home);
      yield* tui.top("t-00");
      expect(tui.selectedLine()).toContain("t-00");
    }).pipe(Effect.scoped),
  );

  it.effect("moves from the selection on arrows and j/k, and brings it into sight", () =>
    Effect.gen(function* () {
      const tui = yield* longTree();
      yield* tui.select("t-02");
      for (const [key, next] of [
        [KEYS.down, "t-03"],
        ["j", "t-04"],
        ["k", "t-03"],
        [KEYS.up, "t-02"],
      ] as const) {
        yield* tui.press(KEYS.end);
        yield* tui.renders("the end", () => tui.shown().at(-1) === "t-29");
        yield* tui.press(key);
        yield* tui.renders(`${next} selected`, () => tui.selectedLine()?.includes(next) === true);
      }
      // `g` on the first row, which stays selected, still shows it.
      yield* tui.press("g");
      yield* tui.renders("t-00 selected", () => tui.selectedLine()?.includes("t-00") === true);
      yield* tui.press(KEYS.end);
      yield* tui.renders("the end", () => tui.shown().at(-1) === "t-29");
      yield* tui.press("g");
      yield* tui.top("t-00");
    }).pipe(Effect.scoped),
  );

  it.effect("shows a selection out of sight on its first key, and acts on the second", () =>
    Effect.gen(function* () {
      const tui = yield* longTree();
      expect(tui.footer()).toContain("⏎ open");
      for (const key of [KEYS.enter, "o", "C", "v", "s", "m", "X", " "]) {
        yield* tui.press(KEYS.end);
        yield* tui.renders("the end", () => tui.shown().at(-1) === "t-29");
        yield* tui.renders("the hint", () => tui.footer().includes("⏎ show selection"));
        expect(tui.footer()).not.toMatch(/open|peek|settle/);
        yield* tui.press(key);
        yield* tui.top("t-00");
      }
      expect(tui.selectedLine()).toContain("t-00");
      expect(tui.lines().join("\n")).not.toMatch(/Archive/);
      expect([tui.attached, tui.peeked, tui.archived]).toEqual([[], [], []]);
      yield* tui.press("v");
      yield* tui.renders("the peek", () => tui.peeked.length === 1);
      expect(tui.peeked).toEqual(["t-00"]);
      yield* tui.press(KEYS.enter);
      yield* tui.renders("the attach", () => tui.attached.length === 1);
      expect(tui.attached).toEqual(["t-00"]);
    }).pipe(Effect.scoped),
  );

  it.effect("acts on nothing until the selection is drawn, however fast the keys come", () =>
    Effect.gen(function* () {
      const tui = yield* longTree();
      for (const keys of [KEYS.enter + KEYS.enter, `${KEYS.enter}v`, `j${KEYS.enter}`]) {
        yield* tui.press(KEYS.end);
        yield* tui.renders("the end", () => tui.shown().at(-1) === "t-29");
        // One write a key, all before React draws a frame.
        yield* Effect.forEach([...keys], tui.press, { discard: true });
        yield* tui.renders("the selection", () => tui.selectedLine() !== undefined);
      }
      // A pane too short for any row of the tree shows no selection to act on.
      yield* tui.resize(80, 4);
      yield* tui.renders("no rows", () => tui.footer().includes("⏎ show"));
      expect(tui.lines()).toHaveLength(4);
      yield* tui.press(KEYS.enter);
      yield* tui.press("v");
      yield* tui.resize(80, 17);
      yield* tui.renders("the tree", () => tui.selectedLine() !== undefined);
      expect([tui.attached, tui.peeked]).toEqual([[], []]);
      yield* tui.press("v");
      yield* tui.renders("the peek", () => tui.peeked.length === 1);
    }).pipe(Effect.scoped),
  );

  it.effect("holds its place over a selection still in sight as children arrive above it", () =>
    Effect.gen(function* () {
      const tui = yield* longTree();
      yield* tui.press("G");
      yield* tui.renders("the last row", () => tui.selectedLine()?.includes("t-29") === true);
      yield* tui.press("k");
      yield* tui.press("k");
      yield* tui.press("k");
      yield* tui.renders("t-26 selected", () => tui.selectedLine()?.includes("t-26") === true);
      yield* tui.wheel("up");
      yield* tui.renders("it as the last row", () => tui.shown().at(-1) === "t-26");
      const first = tui.shown()[0]!;
      const children = ["x", "y"].map((name) => ({
        ...thread(name, { parent: "t-20" }),
        createdAt: "2026-12-04T11:00:00Z",
      }));
      yield* tui.update({ threads: children });
      yield* tui.renders("the children", () => tui.shown().includes("y"));
      expect(tui.shown()[0]).toBe(first);
      yield* tui.renders("the hint", () => tui.footer().includes("⏎ show selection"));
      // The rows below the new ones moved, and a click finds them where they are.
      yield* tui.click(8, tui.rowOf("t-22"));
      yield* tui.renders("the attach", () => tui.attached.length === 1);
      expect(tui.attached).toEqual(["t-22"]);
    }).pipe(Effect.scoped),
  );

  it.effect("maps clicks and the menu to the rows scrolled into sight", () =>
    Effect.gen(function* () {
      const tui = yield* longTree();
      yield* tui.wheel("down", 4);
      yield* tui.top("t-12");
      yield* tui.click(8, tui.rowOf("t-14"), "right");
      yield* tui.renders("the menu", () => tui.lines().some((line) => line.includes("│ Peek")));
      // The open menu holds the tree still under it.
      const menu = tui.lines();
      yield* tui.wheel("down");
      yield* tui.press(KEYS.pageDown);
      yield* tui.press(KEYS.down);
      yield* tui.press(KEYS.up);
      expect(tui.lines()).toEqual(menu);
      const peek = tui.lines().findIndex((line) => line.includes("│ Peek")) + 1;
      yield* tui.click(11, peek);
      yield* tui.renders("the peek", () => tui.peeked.length === 1);
      expect(tui.peeked).toEqual(["t-14"]);
      yield* tui.renders("the menu closed", () => !tui.lines().join("").includes("│ Peek"));
      expect(tui.shown()[0]).toBe("t-12");
      yield* tui.click(8, tui.rowOf("t-16"));
      yield* tui.renders("the attach", () => tui.attached.length === 1);
      expect(tui.attached).toEqual(["t-16"]);
      yield* tui.renders("t-16 selected", () => tui.selectedLine()?.includes("t-16") === true);
    }).pipe(Effect.scoped),
  );

  it.effect("holds its place as Threads arrive and leave, and the pane resizes", () =>
    Effect.gen(function* () {
      const threads = named("t", 30);
      const tui = yield* longTree({ threads });
      yield* tui.wheel("down", 4);
      yield* tui.top("t-12");
      // Each update also sets one more Thread working, which the header counts once it is drawn.
      let working = 0;
      const update = (event: { threads?: ReadonlyArray<FleetThread>; removed?: Array<string> }) =>
        Effect.gen(function* () {
          const busy = { ...threads[29 - working]!, turnState: "working" as const };
          working++;
          yield* tui.update({ ...event, threads: [...(event.threads ?? []), busy] });
          yield* tui.renders("the update", () => tui.lines()[0]!.includes(`● ${working} working`));
        });
      const child = { ...thread("new", { parent: "t-01" }), createdAt: "2026-12-04T11:00:00Z" };
      const late = { ...thread("late"), createdAt: "2026-12-04T11:01:00Z" };
      const before = tui.shown();
      yield* update({ threads: [child, late] });
      expect(tui.shown()).toEqual(before);
      yield* tui.press(KEYS.end);
      yield* tui.renders("the late Thread", () => tui.shown().at(-1) === "late");
      yield* tui.press(KEYS.home);
      yield* tui.renders("the new child", () => tui.shown().includes("new"));
      yield* tui.wheel("down", 4);
      yield* tui.top("t-11");
      // The selected Thread leaves, then one above the view, then the first one shown.
      for (const [gone, next] of [
        ["t-00", "t-11"],
        ["t-05", "t-11"],
        ["t-11", "t-12"],
      ] as const) {
        yield* update({ removed: [gone] });
        expect(tui.shown()[0]).toBe(next);
      }
      yield* tui.resize(60, 14);
      yield* tui.renders("a shorter pane", () => tui.lines().length === 14);
      yield* tui.top("t-12");
      yield* tui.click(8, tui.rowOf("t-14"));
      yield* tui.renders("the attach", () => tui.attached.length === 1);
      expect(tui.attached).toEqual(["t-14"]);
      yield* tui.resize(80, 60);
      yield* tui.renders("the whole tree", () => tui.shown()[0] === "t-01");
    }).pipe(Effect.scoped),
  );

  it.effect("stays on a project heading clicked to fold it, selection inside or not", () =>
    Effect.gen(function* () {
      const threads = [
        ...named("a", 12, { project: "alpha" }),
        ...named("b", 12, { project: "beta" }),
        ...named("c", 12, { project: "gamma" }),
      ];
      const tui = yield* longTree({ all: true, threads });
      yield* tui.press("G");
      yield* tui.renders("the last row", () => tui.selectedLine()?.includes("c-11") === true);
      yield* tui.press(KEYS.home);
      yield* tui.top("alpha");
      yield* tui.wheel("down", 7);
      yield* tui.top("b-07");
      const heading = (mark: string) =>
        tui.renders(`gamma's heading at ${mark}`, () =>
          tui.lines().some((line) => line.startsWith(` ${mark} gamma`)),
        );
      yield* heading("▾");
      yield* tui.click(4, tui.rowOf("gamma"));
      yield* heading("▸");
      // The tree now ends at the heading, so the view backs up to fill the pane, and no further.
      expect(tui.shown().at(-1)).toBe("gamma");
      const folded = tui.shown();
      yield* tui.click(4, tui.rowOf("gamma"));
      yield* heading("▾");
      expect(tui.shown()).toEqual(folded);
      yield* tui.click(8, tui.rowOf("b-09"));
      yield* tui.renders("the attach", () => tui.attached.length === 1);
      expect(tui.attached).toEqual(["b-09"]);
    }).pipe(Effect.scoped),
  );

  it.effect("shows the next Thread after a settle whose row left first, unless scrolled away", () =>
    Effect.gen(function* () {
      for (const scrolledAway of [false, true]) {
        let settled = () => {};
        const tui = yield* longTree({
          settle: () =>
            new Promise((resolve) => {
              settled = () => resolve({ message: "Settled.", done: true });
            }),
        });
        yield* tui.press("G");
        yield* tui.renders("t-29 selected", () => tui.selectedLine()?.includes("t-29") === true);
        yield* tui.press("s");
        yield* tui.renders("the settle", () => tui.lines().join(" ").includes("Settling t-29"));
        yield* tui.update({ removed: ["t-29"] });
        yield* tui.renders("the tree without it", () => tui.shown().at(-1) === "t-28");
        if (scrolledAway) {
          yield* tui.wheel("up");
          yield* tui.renders("the tree scrolled", () => tui.shown().at(-1) === "t-25");
        }
        yield* Effect.sync(() => settled());
        yield* tui.renders("the outcome", () => tui.lines().join(" ").includes("Settled."));
        if (scrolledAway) expect(tui.footer()).toContain("show selection");
        else yield* tui.top("t-00");
      }
    }).pipe(Effect.scoped),
  );

  it.effect("marks how far down the tree is, only while it overflows", () =>
    Effect.gen(function* () {
      const tui = yield* longTree();
      const marked = () => tui.lines().flatMap((line, at) => (line.endsWith("┃") ? [at - 2] : []));
      expect(marked()[0]).toBe(0);
      yield* tui.press(KEYS.end);
      yield* tui.renders("the mark at the end", () => marked().at(-1) === tui.shown().length - 1);
      expect(marked()).not.toContain(0);
      yield* tui.resize(80, 60);
      yield* tui.renders("the whole tree", () => tui.shown().length === 30);
      expect(marked()).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "ignores the wheel and the page keys under help, the Inbox, and the archive question",
    () =>
      Effect.gen(function* () {
        const tui = yield* longTree();
        yield* tui.press(KEYS.end);
        yield* tui.renders("the end", () => tui.shown().at(-1) === "t-29");
        const before = tui.shown();
        const scroll = Effect.gen(function* () {
          yield* tui.wheel("up", 2);
          yield* tui.press(KEYS.pageUp);
          yield* tui.press(KEYS.home);
        });
        yield* tui.press("?");
        yield* tui.renders("help", () => tui.lines().some((line) => line.includes("Keys")));
        yield* scroll;
        yield* tui.press("?");
        yield* tui.renders("the tree", () => tui.shown().length === before.length);
        expect(tui.shown()).toEqual(before);
        yield* tui.press(KEYS.tab);
        yield* tui.renders("the Inbox", () => tui.lines().join(" ").includes("Nothing needs you."));
        yield* scroll;
        yield* tui.press(KEYS.tab);
        yield* tui.renders("the tree", () => tui.shown().length === before.length);
        expect(tui.shown()).toEqual(before);
        yield* tui.press("G");
        yield* tui.renders("the last row", () => tui.selectedLine()?.includes("t-29") === true);
        yield* tui.press("X");
        const asking = () => tui.lines().join(" ").includes("Archive t-29?");
        yield* tui.renders("the question", asking);
        yield* scroll;
        yield* tui.press("j");
        expect(asking()).toBe(true);
        yield* tui.press("n");
        yield* tui.renders("the answer", () => tui.lines().join(" ").includes("Kept t-29."));
        expect(tui.shown().at(-1)).toBe("t-29");
        expect(tui.archived).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it.effect("keeps its place under a Chat, which takes the wheel", () =>
    Effect.gen(function* () {
      const tui = yield* longTree({ chat: QUIET_CHAT });
      yield* tui.wheel("down", 4);
      yield* tui.top("t-12");
      const before = tui.shown();
      yield* tui.click(8, tui.rowOf("t-14"));
      yield* tui.renders("Chat", () => tui.lines().join(" ").includes("Write a message"));
      yield* tui.wheel("up", 3);
      yield* tui.press(KEYS.pageUp);
      yield* tui.update({ threads: [{ ...thread("new"), createdAt: "2026-12-04T09:00:00Z" }] });
      yield* tui.press("\u001B");
      yield* tui.top("t-12");
      expect(tui.shown()).toEqual(before);
      expect(tui.selectedLine()).toContain("t-14");
    }).pipe(Effect.scoped),
  );
});
