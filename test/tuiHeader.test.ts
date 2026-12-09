/**
 * The TUI's header (#545, spec `docs/research/tui-redesign.md`, Header): the scope, the view tabs,
 * and the fleet's tallies, fitted to a width as pure functions of a model, with no frame.
 */
import { describe, expect, it } from "@effect/vitest";
import { type HeaderModel, headerLine, tabArea, tabAt, talliesOf } from "../src/tui/header.ts";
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

  describe("each tab's hit area (#800)", () => {
    // At 60 columns: ` Regent · regent   Fleet  Inbox 3               ●3 ◐1 ◌1 ■1`. Fleet is
    // columns 20–24, Inbox 3 is 27–33, and the tallies start at 49.
    const tabAtColumn = (model: HeaderModel, width: number, row: number) => (column: number) =>
      tabAt(model, width, column, row);

    it("reaches past the text into the blank cells, halving each gap to a neighbour", () => {
      const header = tabAtColumn(SAMPLE, 60, 1);
      // Three blanks after `regent`: Fleet takes one, short of the midpoint.
      expect(header(18)).toBeNull();
      expect(header(19)).toBe("fleet");
      expect(header(24)).toBe("fleet");
      // Two blanks between the tabs: one each, so the areas meet but never overlap.
      expect(header(25)).toBe("fleet");
      expect(header(26)).toBe("inbox");
      // Fifteen blanks before the tallies: Inbox takes its two.
      expect(header(35)).toBe("inbox");
      expect(header(36)).toBeNull();
    });

    it("stops at the midpoint of a narrow gap before the tallies", () => {
      // At 48 columns the tallies follow Inbox 3 after three blanks, 34–36.
      const header = tabAtColumn(SAMPLE, 48, 1);
      expect(header(34)).toBe("inbox");
      expect(header(35)).toBeNull();
      expect(header(37)).toBeNull();
    });

    it("takes its two cells after a tab that ends the line, within the width", () => {
      // No tallies and no count: the line ends with Inbox, at column 31.
      const model = { ...SAMPLE, inbox: 0, tallies: {} };
      expect(tabAtColumn(model, 40, 1)(33)).toBe("inbox");
      expect(tabAtColumn(model, 40, 1)(34)).toBeNull();
      expect(tabAtColumn(model, 32, 1)(32)).toBe("inbox");
      expect(tabAtColumn(model, 32, 1)(33)).toBeNull();
    });

    it("covers the rule row below, with the same edges, and no row further down", () => {
      const rule = tabAtColumn(SAMPLE, 60, 2);
      expect(rule(18)).toBeNull();
      expect(rule(19)).toBe("fleet");
      expect(rule(25)).toBe("fleet");
      expect(rule(26)).toBe("inbox");
      expect(rule(35)).toBe("inbox");
      expect(rule(36)).toBeNull();
      expect(tabAtColumn(SAMPLE, 60, 3)(22)).toBeNull();
    });

    // Each layout step of the sample: tabs dropped, the short tallies, the long ones, and wider.
    const WIDTHS = [30, 33, 34, 40, 44, 45, 46, 47, 48, 50, 56, 60, 80, 95, 100, 110, 140];

    it("makes no other part of the header clickable", () => {
      const models: ReadonlyArray<HeaderModel> = [
        SAMPLE,
        { ...SAMPLE, archived: true },
        { ...SAMPLE, project: null, inbox: 0 },
        { ...SAMPLE, project: "Fleet" },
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
          // The character drawn in each cell, 1-based; a wide one fills two.
          const drawn = [" ", ...[...line].flatMap((char) => Array(cells(char)).fill(char))];
          const tabs = line.match(/ {3}(Fleet) {2}(Inbox(?: \d+)?)/);
          const extent = (label: string | undefined, from: number) =>
            label === undefined ? [] : Array.from({ length: cells(label) }, (_, i) => from + i + 1);
          const fleetAt = tabs === null ? 0 : cells(line.slice(0, tabs.index! + 3));
          const texts = {
            fleet: extent(tabs?.[1], fleetAt),
            inbox: extent(tabs?.[2], fleetAt + 7),
          };
          for (let column = 1; column <= width; column++) {
            for (const row of [1, 2]) {
              const view = tabAt(model, width, column, row);
              const where = `${line} at ${width}, row ${row}, column ${column}`;
              if (view === null) {
                if (row === 1) expect(texts.fleet.concat(texts.inbox), where).not.toContain(column);
                continue;
              }
              // Within two cells of its own text, and on a blank cell when off it.
              const near = texts[view].some((cell) => Math.abs(cell - column) <= 2);
              expect(near, where).toBe(true);
              if (!texts[view].includes(column)) expect(drawn[column] ?? " ", where).toBe(" ");
            }
          }
          // A hovered tab's tint covers exactly its area (#817): every cell a click hits, no other.
          for (const view of ["fleet", "inbox"] as const) {
            const tinted = headerLine(model, width, view).flatMap((part) =>
              Array<boolean>(cells(part.text)).fill(part.tint === "hover"),
            );
            const hits = Array.from(
              { length: width },
              (_, cell) => tabAt(model, width, cell + 1) === view,
            );
            expect(
              tinted.concat(Array(width - tinted.length).fill(false)),
              `${line} at ${width}, ${view}`,
            ).toEqual(hits);
            const area = tabArea(model, width, view);
            expect(
              area === null
                ? []
                : Array.from({ length: area.end - area.start }, (_, i) => area.start + i),
            ).toEqual(hits.flatMap((hit, cell) => (hit ? [cell + 1] : [])));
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
