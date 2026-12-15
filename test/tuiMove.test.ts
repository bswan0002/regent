/**
 * Moving a Thread in the Fleet's tree: the places the model finds and what it says of them, and,
 * drawn over a small fleet, a drag with the mouse and the same move with the keys, the question
 * before a change of parent, and the tree back as it was after a cancel.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { type FleetState, type FleetThread, treeRows } from "../src/tui/fleetModel.ts";
import {
  describeDrop,
  type Drop,
  dropOn,
  marksOf,
  type MovePlan,
  moveRequest,
  planMove,
  type Slot,
  slotIn,
  slotOf,
  slotOut,
  slotsOf,
} from "../src/tui/move.ts";
import { cells } from "../src/tui/line.ts";
import { markedLines, rowLines } from "../src/tui/rows.ts";
import { moveLines } from "../src/tui/moveDialog.ts";
import { err } from "../src/tui/statusLine.ts";
import { KEYS, renderTui, type RenderOptions } from "./tuiRender.ts";
import { NOW, thread } from "./tuiSample.ts";

const fleet = (...threads: ReadonlyArray<FleetThread>): FleetState => ({
  loaded: true,
  threads,
  attention: [],
});

const LEAD = thread("lead");
const ALPHA = thread("alpha", { parent: "lead" });
const DEEP = thread("deep", { parent: "alpha" });
const BRAVO = thread("bravo", { parent: "lead" });
const CHARLIE = thread("charlie", { parent: "lead" });
const OTHER = thread("other");
const AWAY = thread("away", { project: "elsewhere" });
/** lead over alpha (over deep), bravo and charlie, then other; away is in another project. */
const FLEET = fleet(LEAD, ALPHA, DEEP, BRAVO, CHARLIE, OTHER, AWAY);

const OPEN = { collapsed: new Set<string>(), collapsedProjects: new Set<string>() };
const ROWS = treeRows(FLEET, { ...OPEN, project: "regent" });
const at = (id: string) => ROWS.findIndex((row) => row.kind === "thread" && row.thread.id === id);
const reorder = (moved: FleetThread, row: string | number) =>
  dropOn(FLEET, ROWS, moved, typeof row === "number" ? row : at(row), "reorder");
const reparent = (moved: FleetThread, row: string | number) =>
  dropOn(FLEET, ROWS, moved, typeof row === "number" ? row : at(row), "reparent");
const slot = (parent: string | null, before: string | null): Drop => ({
  kind: "slot",
  slot: { parent, before },
});
const NONE = { kind: "none" };

describe("what a reorder over a row means (#938)", () => {
  it("is before the sibling a row is in going up, and after it going down", () => {
    expect(reorder(BRAVO, "alpha")).toEqual(slot("lead", "alpha"));
    // Inside a sibling's subtree is that sibling's place.
    expect(reorder(BRAVO, "deep")).toEqual(slot("lead", "alpha"));
    expect(reorder(BRAVO, "charlie")).toEqual(slot("lead", null));
    expect(reorder(ALPHA, "bravo")).toEqual(slot("lead", "charlie"));
    expect(reorder(OTHER, "charlie")).toEqual(slot(null, "lead"));
  });

  it("is first above the first sibling and last below the last one's subtree", () => {
    for (const row of ["lead", -1]) expect(reorder(BRAVO, row)).toEqual(slot("lead", "alpha"));
    for (const row of ["other", ROWS.length]) {
      expect(reorder(ALPHA, row)).toEqual(slot("lead", null));
    }
    for (const row of ["alpha", "deep", -1])
      expect(reorder(OTHER, row)).toEqual(slot(null, "lead"));
  });

  it("is refused on another project's rows", () => {
    const every = treeRows(FLEET, { ...OPEN, project: null });
    const index = (key: string) =>
      every.findIndex((row) =>
        row.kind === "project" ? `project:${row.project}` === key : row.thread.id === key,
      );
    for (const key of ["project:elsewhere", "away"]) {
      expect(dropOn(FLEET, every, BRAVO, index(key), "reorder")).toEqual({
        kind: "invalid",
        key,
        reason: "bravo can't leave regent.",
      });
    }
    // Its own project's heading is above its siblings: first.
    expect(dropOn(FLEET, every, OTHER, index("project:regent"), "reorder")).toEqual(
      slot(null, "lead"),
    );
  });

  it("is nothing on itself, below itself, or with no sibling that way", () => {
    expect(reorder(ALPHA, "alpha")).toEqual(NONE);
    expect(reorder(ALPHA, "deep")).toEqual(NONE);
    expect(reorder(ALPHA, "lead")).toEqual(NONE);
    expect(reorder(CHARLIE, "other")).toEqual(NONE);
    expect(reorder(OTHER, ROWS.length)).toEqual(NONE);
    expect(reorder(DEEP, "bravo")).toEqual(NONE);
    // An archived sibling between it and the next live one is its own place.
    const gone = { ...BRAVO, archivedAt: "2026-12-04T11:00:00.000Z" };
    const shown = fleet(LEAD, ALPHA, gone, CHARLIE);
    const rows = treeRows(shown, { ...OPEN, project: "regent" });
    expect(dropOn(shown, rows, CHARLIE, 2, "reorder")).toEqual(NONE);
    expect(dropOn(shown, rows, CHARLIE, 1, "reorder")).toEqual(slot("lead", "alpha"));
  });
});

describe("what a reparent over a row means (#938)", () => {
  it("is inside the row, last, and the root under the tree and on the project's heading", () => {
    expect(reparent(BRAVO, "alpha")).toEqual(slot("alpha", null));
    expect(reparent(BRAVO, "other")).toEqual(slot("other", null));
    // The line above the list is the first row's.
    expect(reparent(OTHER, -1)).toEqual(slot("lead", null));
    expect(reparent(BRAVO, ROWS.length)).toEqual(slot(null, null));
    const every = treeRows(FLEET, { ...OPEN, project: null });
    const heading = (project: string) =>
      every.findIndex((row) => row.kind === "project" && row.project === project);
    expect(dropOn(FLEET, every, BRAVO, heading("regent"), "reparent")).toEqual(slot(null, null));
    expect(dropOn(FLEET, every, BRAVO, -1, "reparent")).toEqual(slot(null, null));
    expect(dropOn(FLEET, every, BRAVO, heading("elsewhere"), "reparent")).toMatchObject({
      kind: "invalid",
      key: "project:elsewhere",
    });
  });

  it("is nothing on itself, and refused below itself, elsewhere, and on an archived Thread", () => {
    expect(reparent(ALPHA, "alpha")).toEqual(NONE);
    expect(reparent(ALPHA, "deep")).toMatchObject({
      kind: "invalid",
      key: "deep",
      reason: "deep is below alpha.",
    });
    const every = treeRows(FLEET, { ...OPEN, project: null });
    const away = every.findIndex((row) => row.kind === "thread" && row.thread.id === "away");
    expect(dropOn(FLEET, every, BRAVO, away, "reparent")).toMatchObject({ kind: "invalid" });
    const archived = fleet(LEAD, BRAVO, { ...OTHER, archivedAt: "2026-12-04T11:00:00.000Z" });
    const rows = treeRows(archived, { ...OPEN, project: "regent" });
    expect(dropOn(archived, rows, BRAVO, 2, "reparent")).toMatchObject({
      reason: "other is archived.",
    });
  });
});

describe("the places the keys reach", () => {
  const keyOf = ({ parent, before }: Slot) => `${parent ?? "root"}<${before ?? "end"}`;

  it("are each place the tree shows, once, without the Thread and those below it", () => {
    expect(slotsOf(FLEET, OPEN, ALPHA).map(keyOf)).toEqual([
      "root<lead",
      "lead<bravo",
      "bravo<end",
      "lead<charlie",
      "charlie<end",
      "lead<end",
      "root<other",
      "other<end",
      "root<end",
    ]);
    // A fold gives one place: inside it, last.
    const folded = { collapsed: new Set(["lead"]) };
    expect(slotsOf(FLEET, folded, OTHER).map(keyOf)).toEqual(["root<lead", "lead<end", "root<end"]);
  });

  it("start where it is, and go a level out or in", () => {
    const here = slotOf(FLEET, BRAVO);
    expect(here).toEqual({ parent: "lead", before: "charlie" });
    expect(slotOut(FLEET, BRAVO, here)).toEqual({ parent: null, before: "other" });
    expect(slotIn(FLEET, BRAVO, here)).toEqual({ parent: "alpha", before: null });
    const root = { parent: null, before: "lead" };
    expect(slotOut(FLEET, BRAVO, root)).toEqual(root);
    expect(slotIn(FLEET, BRAVO, root)).toEqual(root);
  });
});

describe("what a move changes", () => {
  it("names whose stop and archive starts, stops, and goes on reaching it", () => {
    expect(planMove(FLEET, "alpha", { parent: "bravo", before: null })).toEqual({
      name: "alpha",
      project: "regent",
      below: 1,
      from: "lead",
      to: "bravo",
      before: null,
      gained: ["bravo"],
      lost: [],
      kept: ["lead"],
    } satisfies MovePlan);
    expect(planMove(FLEET, "deep", { parent: null, before: "other" })).toMatchObject({
      from: "alpha",
      to: null,
      before: "other",
      gained: [],
      lost: ["alpha", "lead"],
      kept: [],
    });
  });

  it("is refused once the tree no longer allows it", () => {
    const refused = (id: string, to: Slot) => planMove(FLEET, id, to);
    expect(refused("lead", { parent: "deep", before: null })).toHaveProperty("problem");
    expect(refused("lead", { parent: "lead", before: null })).toHaveProperty("problem");
    expect(refused("bravo", { parent: "away", before: null })).toHaveProperty("problem");
    expect(refused("bravo", { parent: "gone", before: null })).toHaveProperty("problem");
    expect(refused("bravo", { parent: null, before: "alpha" })).toHaveProperty("problem");
    expect(refused("gone", { parent: null, before: null })).toHaveProperty("problem");
  });

  it("asks the Daemon for a place alone, or a parent too, from the parent it has", () => {
    expect(moveRequest(FLEET, CHARLIE, { parent: "lead", before: "alpha" })).toEqual({
      place: { side: "before", sibling: "alpha" },
      expectedParent: "lead",
    });
    expect(moveRequest(FLEET, ALPHA, { parent: "lead", before: null })).toEqual({
      place: { side: "after", sibling: "charlie" },
      expectedParent: "lead",
    });
    expect(moveRequest(FLEET, ALPHA, { parent: null, before: null })).toEqual({
      parent: null,
      expectedParent: "lead",
    });
  });

  it("reads as facts in the question", () => {
    const plan = planMove(FLEET, "alpha", { parent: "bravo", before: null }) as MovePlan;
    const text = moveLines(plan, 200).map((line) => line.map((part) => part.text).join(""));
    expect(text).toEqual([
      "Move alpha and the Thread below it",
      "From  lead",
      "To    bravo, last",
      "• Stopping or archiving bravo will also stop or archive alpha and those below it.",
      "• lead is still above it, so stopping or archiving it still reaches alpha and those below it.",
      "• Questions alpha asks with regent_ask from now on go to bravo.",
      "• Open Requests keep who gets their Replies. Sessions, conversations, workspaces and open TUIs stay as they are.",
    ]);
    const out = planMove(FLEET, "deep", { parent: null, before: null }) as MovePlan;
    const rootText = moveLines(out, 200).map((line) => line.map((part) => part.text).join(""));
    expect(rootText).toContain("• Stopping or archiving alpha or lead will no longer reach deep.");
    expect(rootText).toContain("• Questions deep asks with regent_ask from now on go to you.");
    for (const line of moveLines(plan, 20)) {
      expect(line.map((part) => part.text).join("").length).toBeLessThanOrEqual(20);
    }
  });

  it("marks the parent, and the line after everything inside the sibling above", () => {
    const marks = (drop: Drop, moved = OTHER) => marksOf(FLEET, ROWS, moved, drop);
    expect(marks(slot("lead", "bravo"))).toMatchObject({
      parent: "lead",
      line: { above: at("bravo") },
    });
    expect(marks(slot("lead", null))).toMatchObject({
      parent: "lead",
      line: { above: at("charlie") + 1 },
    });
    // Nothing inside it to draw a line under.
    expect(marks(slot("bravo", null))).toMatchObject({ parent: "bravo", line: null });
    expect(marks(slot(null, null), BRAVO).line).toEqual({ above: ROWS.length });
    // A reparent marks the row it goes inside, or the project's heading, and draws no line.
    expect(marksOf(FLEET, ROWS, OTHER, slot("lead", null), "reparent")).toMatchObject({
      parent: "lead",
      heading: null,
      line: null,
    });
    const every = treeRows(FLEET, { ...OPEN, project: null });
    expect(marksOf(FLEET, every, BRAVO, slot(null, null), "reparent")).toMatchObject({
      parent: null,
      heading: "project:regent",
      line: null,
    });
    // With no heading in sight, the root keeps its line.
    expect(marksOf(FLEET, ROWS, BRAVO, slot(null, null), "reparent").line).toEqual({
      above: ROWS.length,
    });
    // Its own place has no line.
    expect(marks(slot("lead", "charlie"), BRAVO)).toMatchObject({ parent: null, line: null });
    expect([...marks({ kind: "none" }, ALPHA).moving]).toEqual(["alpha", "deep"]);

    // Last goes after the last live sibling, so the line is above an archived one after it.
    const gone = { ...CHARLIE, archivedAt: "2026-12-04T11:00:00.000Z" };
    const shown = fleet(LEAD, ALPHA, DEEP, BRAVO, gone, OTHER);
    const rows = treeRows(shown, { ...OPEN, project: "regent" });
    const charlie = rows.findIndex((row) => row.kind === "thread" && row.thread.id === "charlie");
    expect(marksOf(shown, rows, ALPHA, slot("lead", null)).line).toEqual({
      above: charlie,
    });
    expect(moveRequest(shown, ALPHA, { parent: "lead", before: null })).toMatchObject({
      place: { side: "after", sibling: "bravo" },
    });
  });

  it("draws the line under the whole row above it, with a mark beside it", () => {
    const options = { firstShown: 0, height: 20, width: 40 };
    const drawn = (drop: Drop, moved = OTHER, view = options) => {
      const plain = rowLines(ROWS, {
        width: 40,
        now: NOW,
        selected: null,
        threads: FLEET.threads,
      });
      const lines = markedLines(plain, ROWS, marksOf(FLEET, ROWS, moved, drop), view);
      return {
        bars: lines.map((line) =>
          line
            .map(({ text }) => text)
            .join("")
            .slice(0, 2),
        ),
        under: lines.flatMap((line, index) => {
          const start = line.findIndex((part) => part.underline);
          return start === -1
            ? []
            : [[index, cells(line.slice(0, start)), cells(line.slice(start))]];
        }),
      };
    };
    expect(drawn(slot("lead", "bravo"))).toEqual({
      bars: ["▸ ", "  ", "  ", "▔▔", "  ", "≡ "],
      under: [[at("deep"), 0, 39]],
    });
    // The row below is the Thread itself, or out of sight, or there is none.
    expect(drawn(slot("lead", null)).bars).toEqual(["▸ ", "  ", "  ", "  ", "▁▁", "≡ "]);
    expect(drawn(slot("lead", "bravo"), OTHER, { ...options, height: 3 }).bars[2]).toBe("▁▁");
    expect(drawn(slot(null, null), BRAVO)).toMatchObject({ under: [[at("other"), 0, 39]] });
    expect(drawn({ kind: "invalid", key: "deep", reason: "" }, LEAD).bars[2]).toBe("✗ ");
  });

  it("is said before it happens", () => {
    const says = (moved: FleetThread, drop: Drop) => describeDrop(FLEET, moved, drop);
    expect(says(BRAVO, slot("lead", "alpha"))).toBe("Place bravo before alpha");
    expect(says(BRAVO, slot("lead", "charlie"))).toBe("Leave bravo where it is");
    expect(says(BRAVO, slot("alpha", null))).toBe("Move bravo inside alpha, last…");
    expect(says(BRAVO, slot(null, "other"))).toBe("Move bravo to the project root, before other…");
  });
});

const ESC = "\u001B";
/** The column of a Thread's name, and one on the edge of its row, right of every name. */
const NAME = 10;
const EDGE = 60;

const setup = (options: RenderOptions & { readonly rows?: number; readonly state?: FleetState }) =>
  Effect.gen(function* () {
    const tui = yield* renderTui(80, options.rows ?? 24, options);
    const state = options.state ?? FLEET;
    yield* tui.emit(state);
    const rowOf = (name: string) =>
      tui.lines().findIndex((line) => new RegExp(`[○●] ${name}( |$)`).test(line)) + 1;
    const says = (text: string) =>
      tui.renders(`"${text}"`, () => tui.lines().some((line) => line.includes(text)));
    const asks = says("Move Thread?");
    const tree = () =>
      tui.lines().flatMap((line) => {
        const name = /[○●] (\S+)/.exec(line)?.[1];
        return name === undefined ? [] : [name];
      });
    return {
      ...tui,
      state,
      rowOf,
      says,
      asks,
      tree,
      /** Picks a Thread up by its name and holds it over another's row. */
      carry: (name: string, to: string, column: number) =>
        Effect.gen(function* () {
          yield* tui.hold(NAME, rowOf(name));
          yield* tui.dragTo(column, rowOf(to));
          yield* tui.renders("the Thread held", () =>
            tui.lines().some((line) => line.startsWith("≡ ")),
          );
        }),
      idle: tui.renders("no move", () => !tui.lines().some((line) => /≡ /.test(line))),
    };
  });

describe("dragging a Thread", () => {
  it.effect("reorders siblings at once, with a line where it will go and no question", () =>
    Effect.gen(function* () {
      const tui = yield* setup({});
      yield* tui.carry("charlie", "alpha", EDGE);
      yield* tui.says("≡ Reorder: Place charlie before alpha  ·  Tab reparent  ·  Esc cancel");
      expect(tui.lines()[tui.rowOf("lead") - 1]).toMatch(/^▸ /);
      expect(tui.lines()[tui.rowOf("alpha") - 1]).toMatch(/^▔▔/);
      yield* tui.release(EDGE, tui.rowOf("alpha"));
      yield* tui.says("✓ Moved charlie.");
      expect(tui.moved).toEqual([
        {
          name: "charlie",
          place: { side: "before", sibling: "alpha" },
          expectedParent: "lead",
        },
      ]);
      expect(tui.frames().some((frame) => frame.includes("Move Thread?"))).toBe(false);
      expect(tui.selectedLine()).toContain("charlie");
      expect(tui.attached).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("reorders from anywhere across a row, its name included (#938)", () =>
    Effect.gen(function* () {
      const tui = yield* setup({});
      yield* tui.carry("charlie", "alpha", NAME);
      for (const column of [1, NAME - 4, NAME, NAME + 2, 40, EDGE, 79]) {
        yield* tui.dragTo(column, tui.rowOf("bravo"));
        yield* tui.says("Reorder: Place charlie before bravo");
        yield* tui.dragTo(column, tui.rowOf("alpha"));
        yield* tui.says("Reorder: Place charlie before alpha");
      }
      // The line is across the whole row above the place.
      expect(tui.lines()[tui.rowOf("lead") - 1]).toMatch(/^▸ /);
      expect(tui.lines()[tui.rowOf("lead") - 2]).toMatch(/^─/);
      yield* tui.release(NAME, tui.rowOf("alpha"));
      yield* tui.says("✓ Moved charlie.");
      expect(tui.moved).toEqual([
        { name: "charlie", place: { side: "before", sibling: "alpha" }, expectedParent: "lead" },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("goes first or last past the siblings, across a subtree in between", () =>
    Effect.gen(function* () {
      const tui = yield* setup({});
      // Above the first sibling, its parent's row included: first.
      yield* tui.carry("bravo", "lead", NAME);
      yield* tui.says("Reorder: Place bravo before alpha");
      // In the first sibling's subtree: before it.
      yield* tui.dragTo(1, tui.rowOf("deep"));
      yield* tui.says("Reorder: Place bravo before alpha");
      // Below the last sibling, past the parent's subtree and under the tree: last.
      for (const row of [tui.rowOf("other"), tui.rowOf("other") + 3]) {
        yield* tui.dragTo(NAME, row);
        yield* tui.says("Reorder: Place bravo last");
      }
      yield* tui.release(NAME, tui.rowOf("other") + 3);
      yield* tui.says("✓ Moved bravo.");
      // From the top across the subtree below: alpha and deep go below charlie.
      yield* tui.carry("other", "deep", EDGE);
      yield* tui.says("Reorder: Place other before lead");
      const above = tui.rowOf("lead") - 1;
      for (const column of [1, NAME, 40, 79]) {
        yield* tui.dragTo(column, above);
        yield* tui.says("≡ Reorder: Place other before lead");
        expect(tui.lines()[tui.rowOf("lead") - 1]).toMatch(/^▔▔/);
        // No row above the top one to underline: the rule above the list is the line.
        expect(tui.lines()[above - 1]).toMatch(/^━{20}/);
      }
      yield* tui.release(40, above);
      yield* tui.says("✓ Moved other.");
      expect(tui.moved).toEqual([
        { name: "bravo", place: { side: "after", sibling: "charlie" }, expectedParent: "lead" },
        { name: "other", place: { side: "before", sibling: "lead" }, expectedParent: null },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("switches to reparent and back with Tab, and starts each drag at reorder", () =>
    Effect.gen(function* () {
      const tui = yield* setup({});
      yield* tui.carry("charlie", "alpha", EDGE);
      yield* tui.says("Reorder: Place charlie before alpha");
      yield* tui.press(KEYS.tab);
      yield* tui.says(
        "≡ Reparent: Move charlie inside alpha, last…  ·  Tab reorder  ·  Esc cancel",
      );
      // The parent row is marked, and no line is drawn.
      expect(tui.lines()[tui.rowOf("alpha") - 1]).toMatch(/^▸ /);
      expect(tui.lines()[tui.rowOf("lead") - 1]).not.toMatch(/^▸ /);
      for (const column of [1, NAME, 79]) {
        yield* tui.dragTo(column, tui.rowOf("bravo"));
        yield* tui.says("Reparent: Move charlie inside bravo, last…");
      }
      yield* tui.press(KEYS.tab);
      yield* tui.says("Reorder: Place charlie before bravo");
      yield* tui.press(KEYS.tab);
      yield* tui.says("Reparent: Move charlie inside bravo");
      // Esc cancels and resets.
      yield* tui.press(ESC);
      yield* tui.idle;
      yield* tui.carry("charlie", "alpha", EDGE);
      yield* tui.says("Reorder: Place charlie before alpha");
      yield* tui.press(KEYS.tab);
      yield* tui.says("Reparent: Move charlie inside alpha");
      // So does a release.
      yield* tui.dragTo(EDGE, tui.rowOf("charlie"));
      yield* tui.says("Reparent: Leave charlie where it is");
      yield* tui.release(EDGE, tui.rowOf("charlie"));
      yield* tui.idle;
      yield* tui.carry("charlie", "alpha", EDGE);
      yield* tui.says("Reorder: Place charlie before alpha");
      expect(tui.moved).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("stays a click until it reaches another row, and leaves a Thread where it was", () =>
    Effect.gen(function* () {
      const tui = yield* setup({ attaches: true });
      const row = tui.rowOf("bravo");
      yield* tui.hold(NAME, row);
      yield* tui.dragTo(NAME + 25, row);
      yield* tui.release(NAME + 25, row);
      yield* tui.says("✓ Opened");
      expect(tui.attached).toEqual(["bravo"]);
      expect(tui.selectedLine()).toContain("bravo");

      // Away and back is no click.
      yield* tui.carry("charlie", "alpha", EDGE);
      yield* tui.dragTo(EDGE, tui.rowOf("charlie"));
      yield* tui.says("Leave charlie where it is");
      yield* tui.release(EDGE, tui.rowOf("charlie"));
      yield* tui.idle;
      expect(tui.attached).toEqual(["bravo"]);
      expect(tui.moved).toEqual([]);
      expect(tui.selectedLine()).toContain("bravo");
    }).pipe(Effect.scoped),
  );

  it.effect("asks before it changes the parent, and moves only on Move", () =>
    Effect.gen(function* () {
      const tui = yield* setup({});
      const dropInside = Effect.gen(function* () {
        yield* tui.carry("alpha", "bravo", NAME);
        yield* tui.press(KEYS.tab);
        yield* tui.says("Reparent: Move alpha inside bravo, last…");
        yield* tui.release(NAME, tui.rowOf("bravo"));
        yield* tui.asks;
      });
      yield* dropInside;
      const text = tui.lines().join("\n");
      expect(text).toContain("Move alpha and the Thread below it");
      expect(text).toMatch(/From {2}lead/);
      expect(text).toMatch(/To {4}bravo, last/);
      // Cancel is chosen, so Enter moves nothing; nor does Esc, or a click outside.
      yield* tui.press(KEYS.enter);
      yield* tui.idle;
      yield* dropInside;
      yield* tui.press(KEYS.tab);
      yield* tui.press(ESC);
      yield* tui.idle;
      yield* dropInside;
      yield* tui.click(1, 1);
      yield* tui.idle;
      expect(tui.moved).toEqual([]);

      yield* dropInside;
      yield* tui.press(KEYS.tab);
      yield* tui.press(KEYS.enter);
      yield* tui.says("✓ Moved alpha.");
      expect(tui.moved).toEqual([{ name: "alpha", parent: "bravo", expectedParent: "lead" }]);

      // The buttons take a click.
      yield* dropInside;
      const button = tui.lines().findIndex((line) => line.includes("[ Move ]"));
      yield* tui.click(tui.lines()[button]!.indexOf("[ Move ]") + 2, button + 1);
      yield* tui.renders("the second move", () => tui.moved.length === 2);
    }).pipe(Effect.scoped),
  );

  it.effect("drops at the project's root under the tree, after the same question", () =>
    Effect.gen(function* () {
      const tui = yield* setup({});
      yield* tui.hold(NAME, tui.rowOf("bravo"));
      const under = tui.rowOf("other") + 2;
      yield* tui.dragTo(NAME, under);
      yield* tui.says("Reorder: Place bravo last");
      yield* tui.press(KEYS.tab);
      yield* tui.says("Reparent: Move bravo to the project root, last…");
      yield* tui.release(NAME, under);
      yield* tui.asks;
      yield* tui.press(`${ESC}[C`);
      yield* tui.press(KEYS.enter);
      yield* tui.says("✓ Moved bravo.");
      expect(tui.moved).toEqual([{ name: "bravo", parent: null, expectedParent: "lead" }]);
    }).pipe(Effect.scoped),
  );

  it.effect("marks a row that can't take it, and a drop there changes nothing", () =>
    Effect.gen(function* () {
      const tui = yield* setup({});
      yield* tui.carry("lead", "deep", NAME);
      yield* tui.says("Reorder: Leave lead where it is");
      yield* tui.press(KEYS.tab);
      yield* tui.says("Can't drop here: deep is below lead.");
      expect(tui.lines()[tui.rowOf("deep") - 1]).toMatch(/^✗ /);
      yield* tui.release(NAME, tui.rowOf("deep"));
      yield* tui.says("✗ Can't drop here");
      expect(tui.moved).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("opens a fold it rests on, and Esc puts the tree and selection back", () =>
    Effect.gen(function* () {
      const tui = yield* setup({ unfoldAfterMs: 1 });
      yield* tui.select("alpha");
      yield* tui.press("h");
      yield* tui.renders("the fold", () => !tui.tree().includes("deep"));
      yield* tui.select("bravo");
      const before = tui.lines();
      yield* tui.carry("charlie", "alpha", NAME);
      yield* tui.says("Reorder: Place charlie before alpha");
      expect(tui.tree()).not.toContain("deep");
      yield* tui.press(KEYS.tab);
      yield* tui.renders("what is inside", () => tui.tree().includes("deep"));
      yield* tui.press(ESC);
      yield* tui.idle;
      yield* tui.renders("the fold again", () => !tui.tree().includes("deep"));
      expect(tui.lines()).toEqual(before);
      // The release after it is nothing either.
      yield* tui.release(NAME, tui.rowOf("alpha"));
      yield* tui.press("j");
      yield* tui.renders("the next row", () => tui.selectedLine()?.includes("charlie") === true);
      expect(tui.attached).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("scrolls at the list's ends, and Esc brings the place back", () =>
    Effect.gen(function* () {
      const many = fleet(...Array.from({ length: 30 }, (_, n) => thread(`t-${n}`)));
      const tui = yield* setup({ rows: 14, state: many, edgeScrollMs: 1 });
      const before = tui.tree();
      yield* tui.carry("t-1", "t-3", EDGE);
      yield* tui.dragTo(EDGE, 14);
      yield* tui.renders("the last row", () => tui.tree().includes("t-29"));
      yield* tui.dragTo(EDGE, 1);
      yield* tui.renders("the first row", () => tui.tree()[0] === "t-0");
      yield* tui.dragTo(EDGE, 14);
      yield* tui.renders("the last row again", () => tui.tree().includes("t-29"));
      yield* tui.press(ESC);
      yield* tui.idle;
      yield* tui.renders("the first rows", () => tui.tree()[0] === "t-0");
      expect(tui.tree()).toEqual(before);
      expect(tui.moved).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("ends when its release is lost, its Thread goes, or Ctrl+P waits for it", () =>
    Effect.gen(function* () {
      const tui = yield* setup({});
      yield* tui.carry("charlie", "alpha", EDGE);
      yield* tui.press("\u0010");
      yield* tui.move(EDGE, tui.rowOf("alpha"));
      yield* tui.idle;
      expect(tui.frames().some((frame) => frame.includes("Find a Thread"))).toBe(false);
      yield* tui.carry("charlie", "alpha", NAME);
      yield* tui.press(KEYS.tab);
      yield* tui.says("Reparent:");
      yield* tui.release(NAME, tui.rowOf("alpha"));
      yield* tui.asks;
      yield* tui.update({ removed: ["charlie"] });
      yield* tui.says("Nothing was moved. The Thread is no longer live.");
      expect(tui.moved).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("asks again when the tree changed under the question, and shows a refusal", () =>
    Effect.gen(function* () {
      const tui = yield* setup({ rows: 44, moves: err("Couldn't move charlie: refused.") });
      yield* tui.carry("charlie", "alpha", NAME);
      yield* tui.press(KEYS.tab);
      yield* tui.says("Reparent:");
      yield* tui.release(NAME, tui.rowOf("alpha"));
      yield* tui.asks;
      yield* tui.update({ threads: [{ ...ALPHA, parent: "other" }] });
      yield* tui.renders("the new tree", () => tui.rowOf("alpha") > tui.rowOf("other"));
      yield* tui.press(KEYS.tab);
      yield* tui.press(KEYS.enter);
      yield* tui.says("The tree changed. Check the move again.");
      expect(tui.moved).toEqual([]);
      yield* tui.press(KEYS.tab);
      yield* tui.press(KEYS.enter);
      yield* tui.says("✗ Couldn't move charlie: refused.");
      expect(tui.moved).toHaveLength(1);
    }).pipe(Effect.scoped),
  );
});

describe("moving a Thread with the keys", () => {
  it.effect("places it from M, the menu, and Ctrl+P, and Esc leaves it", () =>
    Effect.gen(function* () {
      const tui = yield* setup({});
      yield* tui.select("bravo");
      yield* tui.press("M");
      yield* tui.says("Leave bravo where it is");
      expect(tui.lines().at(-1)).toContain("⏎ move here");
      // Up past deep's end and alpha's inside, to before alpha.
      yield* tui.press(KEYS.up);
      yield* tui.says("Move bravo inside alpha, last…");
      for (const _ of [1, 2, 3]) yield* tui.press("k");
      yield* tui.says("Place bravo before alpha");
      yield* tui.press(KEYS.enter);
      yield* tui.says("✓ Moved bravo.");
      expect(tui.moved).toEqual([
        { name: "bravo", place: { side: "before", sibling: "alpha" }, expectedParent: "lead" },
      ]);

      yield* tui.press("m");
      yield* tui.says("│ Move Thread…");
      yield* tui.click(
        tui
          .lines()
          .find((line) => line.includes("Move Thread…"))!
          .indexOf("Move Thread…") + 1,
        tui.lines().findIndex((line) => line.includes("Move Thread…")) + 1,
      );
      yield* tui.says("Leave bravo where it is");
      yield* tui.press(ESC);
      yield* tui.idle;

      yield* tui.press("\u0010");
      yield* tui.says("Find a Thread or command");
      yield* tui.press("move thread");
      yield* tui.says("Move Thread…");
      yield* tui.press(KEYS.enter);
      yield* tui.says("Leave bravo where it is");
      yield* tui.press(ESC);
      yield* tui.idle;
      expect(tui.moved).toHaveLength(1);
      expect(tui.selectedLine()).toContain("bravo");

      // A right click chose charlie for its menu; a cancel chooses bravo again.
      const charlie = tui.lines().findIndex((line) => line.includes("charlie")) + 1;
      yield* tui.click(30, charlie, "right");
      yield* tui.says("│ Move Thread…");
      yield* tui.click(
        tui
          .lines()
          .find((line) => line.includes("Move Thread…"))!
          .indexOf("Move Thread…") + 1,
        tui.lines().findIndex((line) => line.includes("Move Thread…")) + 1,
      );
      yield* tui.says("Leave charlie where it is");
      yield* tui.press(ESC);
      yield* tui.idle;
      expect(tui.selectedLine()).toContain("bravo");
    }).pipe(Effect.scoped),
  );

  it.effect("goes out and in by a level, opens a fold, and asks before another parent", () =>
    Effect.gen(function* () {
      const tui = yield* setup({});
      yield* tui.select("alpha");
      yield* tui.press("h");
      yield* tui.renders("the fold", () => !tui.tree().includes("deep"));
      yield* tui.select("bravo");
      yield* tui.press("M");
      yield* tui.press("h");
      yield* tui.says("Move bravo to the project root, before other…");
      yield* tui.press(KEYS.end);
      yield* tui.says("Move bravo to the project root, last…");
      yield* tui.press("g");
      yield* tui.says("before lead…");
      yield* tui.press(ESC);
      yield* tui.idle;

      yield* tui.press("M");
      yield* tui.press("l");
      yield* tui.says("Move bravo inside alpha, last…");
      yield* tui.press("l");
      yield* tui.renders("what is inside", () => tui.tree().includes("deep"));
      yield* tui.press("k");
      yield* tui.says("inside deep, last…");
      yield* tui.press("k");
      yield* tui.says("inside alpha, before deep…");
      yield* tui.press(KEYS.enter);
      yield* tui.asks;
      expect(tui.moved).toEqual([]);
      // A cancel folds it again.
      yield* tui.press(ESC);
      yield* tui.idle;
      yield* tui.renders("the fold again", () => !tui.tree().includes("deep"));
      expect(tui.selectedLine()).toContain("bravo");
    }).pipe(Effect.scoped),
  );

  it.effect("shows the buttons on a screen too short for the rest, which scrolls", () =>
    Effect.gen(function* () {
      const tui = yield* setup({ rows: 10 });
      yield* tui.select("bravo");
      yield* tui.press("M");
      yield* tui.press(KEYS.up);
      yield* tui.press(KEYS.enter);
      yield* tui.asks;
      expect(tui.lines().join("\n")).toContain("[ Cancel ]  [ Move ]");
      expect(tui.lines().join("\n")).toContain("↑↓ read the rest");
      for (let step = 0; step < 20; step++) yield* tui.press(KEYS.down);
      yield* tui.says("stay as they are.");
      expect(tui.lines().join("\n")).toContain("[ Cancel ]  [ Move ]");
    }).pipe(Effect.scoped),
  );
});
