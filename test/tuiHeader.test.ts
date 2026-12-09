/**
 * The TUI's header (#545, spec `docs/research/tui-redesign.md`, Header): the scope, the view tabs,
 * and the fleet's tallies, fitted to a width as pure functions of a model, with no frame.
 */
import { describe, expect, it } from "@effect/vitest";
import {
  type HeaderModel,
  type HeaderView,
  headerLine,
  tabAt,
  talliesOf,
} from "../src/tui/header.ts";
import { summaryLine } from "../src/tui/inbox.ts";
import type { FleetThread } from "../src/tui/fleetModel.ts";
import { cells, type Line } from "../src/tui/line.ts";

const text = (line: Line) => line.map((part) => part.text).join("");

/** The spec's sample fleet in project `regent`: 3 working, 1 waiting, 1 cut off, 1 on approval. */
const SAMPLE: HeaderModel = {
  project: "regent",
  archived: false,
  view: "fleet",
  inbox: 3,
  tallies: { working: 3, waiting: 1, "cut-off": 1, "blocked-on-approval": 1, idle: 2 },
};

const FULL = "● 3 working  ◐ 1 waiting  ◌ 1 cut off  ■ 1 approval";
const SHORT = "●3 ◐1 ◌1 ■1";

describe("the TUI's header", () => {
  it.each([
    [48, SAMPLE, " Regent · regent   Fleet  Inbox 3   ●3 ◐1 ◌1 ■1"],
    [60, SAMPLE, " Regent · regent   Fleet  Inbox 3               ●3 ◐1 ◌1 ■1"],
    [80, SAMPLE, " Regent · regent   Fleet  Inbox 3                                   ●3 ◐1 ◌1 ■1"],
    // The spec's 100- and 140-column frames end the long form two cells short of the edge, where
    // every other frame keeps one: a prototype artifact, so one cell is kept here too.
    [
      100,
      SAMPLE,
      " Regent · regent   Fleet  Inbox 3               ● 3 working  ◐ 1 waiting  ◌ 1 cut off  ■ 1 approval",
    ],
    [
      140,
      {
        ...SAMPLE,
        project: null,
        inbox: 6,
        tallies: { working: 4, waiting: 2, "cut-off": 1, "blocked-on-approval": 1 },
      },
      " Regent · all projects   Fleet  Inbox 6                                                 ● 4 working  ◐ 2 waiting  ◌ 1 cut off  ■ 1 approval",
    ],
  ] as const)("matches the spec's frame at %i columns", (width, model, frame) => {
    expect(text(headerLine(model, width))).toBe(frame);
  });

  it("finds the tab at a column, the Inbox's count included, and nothing on a project named Fleet", () => {
    const model = { ...SAMPLE, project: "Fleet" };
    const line = text(headerLine(model, 60));
    const column = (from: number, label: string) => line.indexOf(label, from) + 1;
    const tabs = line.indexOf("   Fleet");
    expect(tabAt(model, 60, column(0, "Fleet"))).toBeNull();
    expect(tabAt(model, 60, column(tabs, "Fleet"))).toBe("fleet");
    expect(tabAt(model, 60, column(tabs, "Inbox") + 4)).toBe("inbox");
    expect(tabAt(model, 60, column(tabs, "3"))).toBe("inbox");
  });

  describe("each tab is a button (#822)", () => {
    // At 60 columns: ` Regent · regent   Fleet  Inbox 3               ●3 ◐1 ◌1 ■1`. Fleet is
    // columns 20–24, Inbox 3 is 27–33, and the tallies start at 49.
    const tabAtColumn = (model: HeaderModel, width: number, row: number) => (column: number) =>
      tabAt(model, width, column, row);
    /** The 1-based cells a hovered tab tints. */
    const tintedCells = (model: HeaderModel, width: number, view: HeaderView) =>
      headerLine(model, width, view)
        .flatMap((part) => Array<boolean>(cells(part.text)).fill(part.tint === "hover"))
        .flatMap((tint, cell) => (tint ? [cell + 1] : []));
    /** The 1-based cells of the tab row that click to `view`. */
    const clickableCells = (model: HeaderModel, width: number, view: HeaderView) =>
      Array.from({ length: width }, (_, i) => i + 1).filter(
        (column) => tabAt(model, width, column) === view,
      );
    const range = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, i) => from + i);

    it("is the label and one blank cell on each side, clicked and tinted alike", () => {
      const header = tabAtColumn(SAMPLE, 60, 1);
      expect(header(18)).toBeNull();
      expect(header(19)).toBe("fleet");
      expect(header(25)).toBe("fleet");
      expect(header(26)).toBe("inbox");
      expect(header(34)).toBe("inbox");
      expect(header(35)).toBeNull();
      expect(clickableCells(SAMPLE, 60, "fleet")).toEqual(range(19, 25));
      expect(tintedCells(SAMPLE, 60, "fleet")).toEqual(range(19, 25));
      expect(clickableCells(SAMPLE, 60, "inbox")).toEqual(range(26, 34));
      expect(tintedCells(SAMPLE, 60, "inbox")).toEqual(range(26, 34));
      // The hover draws no other text: only the tint changes.
      expect(text(headerLine(SAMPLE, 60, "inbox"))).toBe(text(headerLine(SAMPLE, 60)));
    });

    it("pads past a tab that ends the line, within the width only", () => {
      // No tallies and no count: the line ends with Inbox, at column 31.
      const model = { ...SAMPLE, inbox: 0, tallies: {} };
      expect(clickableCells(model, 40, "inbox")).toEqual(range(26, 32));
      expect(tintedCells(model, 40, "inbox")).toEqual(range(26, 32));
      expect(clickableCells(model, 31, "inbox")).toEqual(range(26, 31));
      expect(tintedCells(model, 31, "inbox")).toEqual(range(26, 31));
    });

    it("has no cell on the rule row or below", () => {
      for (const row of [0, 2, 3]) {
        for (let column = 1; column <= 60; column++) {
          expect(tabAtColumn(SAMPLE, 60, row)(column)).toBeNull();
        }
      }
    });

    // Each layout step of the sample: tabs dropped, the short tallies, the long ones, and wider.
    const WIDTHS = [30, 33, 34, 40, 44, 45, 46, 47, 48, 50, 56, 60, 80, 95, 100, 110, 120, 140];

    it("tints exactly the cells it clicks, which are exactly its button, at every layout", () => {
      const models: ReadonlyArray<HeaderModel> = [
        SAMPLE,
        { ...SAMPLE, archived: true },
        { ...SAMPLE, project: null, inbox: 0 },
        { ...SAMPLE, project: "Fleet" },
        { ...SAMPLE, project: "日本語" },
        {
          ...SAMPLE,
          view: "inbox",
          summary: summaryLine({ messages: 2, toAnswer: 2, problems: 0 }),
        },
        { ...SAMPLE, tallies: {} },
      ];
      for (const model of models) {
        for (const width of WIDTHS) {
          const line = text(headerLine(model, width));
          const tabs = line.match(/ {3}(Fleet) {2}(Inbox(?: \d+)?)/);
          // The button: one blank cell before the label, the label, and one after within the width.
          const button = (label: string | undefined, from: number) =>
            label === undefined ? [] : range(from, Math.min(width, from + cells(label) + 1));
          const fleetAt = tabs === null ? 0 : cells(line.slice(0, tabs.index! + 3));
          const buttons = {
            fleet: button(tabs?.[1], fleetAt),
            inbox: button(tabs?.[2], fleetAt + 7),
          };
          for (const view of ["fleet", "inbox"] as const) {
            const where = `${line} at ${width}, ${view}`;
            expect(clickableCells(model, width, view), where).toEqual(buttons[view]);
            expect(tintedCells(model, width, view), where).toEqual(buttons[view]);
            expect(text(headerLine(model, width, view)).trimEnd(), where).toBe(line);
          }
        }
      }
    });
  });

  it("keeps to every width from 30 to 140 columns, with each group whole", () => {
    const models: ReadonlyArray<HeaderModel> = [
      SAMPLE,
      { ...SAMPLE, archived: true },
      { ...SAMPLE, project: null, inbox: 0 },
      { ...SAMPLE, project: "a-project-with-a-rather-long-name" },
      { ...SAMPLE, tallies: {} },
    ];
    for (const model of models) {
      for (let width = 30; width <= 140; width++) {
        const line = text(headerLine(model, width));
        expect(cells(line), `${line} at ${width}`).toBeLessThanOrEqual(width);
        // The tallies, when shown, end the line in one form, never cut.
        const right = line.match(/ {3}([●◐◌■].*)$/)?.[1];
        if (right !== undefined) expect([FULL, SHORT]).toContain(right);
        // The tabs show whole or not at all.
        if (line.includes("Fleet")) expect(line).toMatch(/Fleet {2}Inbox/);
      }
    }
  });

  it("tries the short tallies, then drops them, the archived mark, and the tabs, in that order", () => {
    const model = { ...SAMPLE, archived: true };
    const at = (width: number) => text(headerLine(model, width));
    expect(at(140)).toMatch(/^ Regent · regent \+archived {3}Fleet {2}Inbox 3 +● 3 working/);
    expect(at(80)).toMatch(/^ Regent · regent \+archived {3}Fleet {2}Inbox 3 +●3 ◐1 ◌1 ■1$/);
    expect(at(50)).toBe(" Regent · regent +archived   Fleet  Inbox 3");
    expect(at(40)).toBe(" Regent · regent   Fleet  Inbox 3");
    expect(at(30)).toBe(" Regent · regent +archived");
    expect(at(20)).toBe(" Regent · regent");
    // Only the scope itself is ever cut, once nothing else is left.
    expect(at(12)).toBe(" Regent · r…");
  });

  it("leaves the right side empty while there are no tallies, and the Inbox count off at 0", () => {
    expect(text(headerLine({ ...SAMPLE, inbox: 0, tallies: {} }, 80))).toBe(
      " Regent · regent   Fleet  Inbox",
    );
    expect(text(headerLine({ ...SAMPLE, tallies: { idle: 4 } }, 80))).toBe(
      " Regent · regent   Fleet  Inbox 3",
    );
    expect(text(headerLine({ ...SAMPLE, project: "~", tallies: {} }, 80))).toMatch(
      /^ Regent · No project {3}Fleet/,
    );
  });

  it("styles Regent and the active tab in bold accent, and the Inbox count in bold amber", () => {
    const line = headerLine(SAMPLE, 100);
    expect(line.find((part) => part.text === "Regent")).toMatchObject({
      role: "accent",
      bold: true,
    });
    expect(line.find((part) => part.text === "Fleet")).toMatchObject({
      role: "accent",
      bold: true,
      underline: true,
    });
    expect(line.find((part) => part.text === "Inbox")).toMatchObject({ role: "muted" });
    expect(line.find((part) => part.text === " 3")).toMatchObject({ role: "warn", bold: true });
    expect(line.find((part) => part.text === "■")).toMatchObject({ role: "err" });
  });

  it("tallies Threads in play by state, leaving out settled and archived ones", () => {
    const thread = (turnState: string, fields: Partial<FleetThread> = {}) =>
      ({ turnState, archivedAt: null, settledAt: null, ...fields }) as unknown as FleetThread;
    expect(
      talliesOf([
        thread("working"),
        thread("working"),
        thread("waiting"),
        thread("working", { settledAt: "2026-12-04T00:00:00Z" }),
        thread("cut-off", { archivedAt: "2026-12-04T00:00:00Z" }),
      ]),
    ).toEqual({ working: 2, waiting: 1 });
  });

  it("shows the Inbox's counts in its view, in place of the tallies, or nothing", () => {
    const inbox: HeaderModel = {
      ...SAMPLE,
      project: null,
      view: "inbox",
      inbox: 6,
      summary: summaryLine({ messages: 2, toAnswer: 2, problems: 2 }),
    };
    const at = (width: number) => text(headerLine(inbox, width));
    expect(at(140)).toMatch(
      /^ Regent · all projects {3}Fleet {2}Inbox 6 {3,}2 Messages · 2 to answer · 2 problems$/,
    );
    expect(cells(at(140))).toBe(139);
    expect(at(80)).toBe(
      " Regent · all projects   Fleet  Inbox 6   2 Messages · 2 to answer · 2 problems",
    );
    expect(at(79)).toBe(" Regent · all projects   Fleet  Inbox 6");
    const line = headerLine(inbox, 80);
    expect(line.find((part) => part.text === "Inbox")).toMatchObject({
      role: "accent",
      bold: true,
      underline: true,
    });
    expect(line.find((part) => part.text === "Fleet")).toMatchObject({ role: "muted" });
    expect(at(140)).not.toContain("working");
  });
});
