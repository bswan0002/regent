/**
 * Glyph-first rows (#544), without a frame: `rowLines` draws the spec's sample fleet at each width
 * as the spec's frames show it (`docs/research/tui-redesign.md`, Proposed and Rows), and keeps
 * glyph, name, and badges at every width from 30 to 140.
 */
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import type { TurnState } from "../src/headless/readModel.ts";
import {
  type FleetState,
  type FleetThread,
  type Row,
  settledKeyOf,
  type TreeView,
  treeRows,
} from "../src/tui/fleetModel.ts";
import { cells, type Line } from "../src/tui/line.ts";
import { rowLines, SETTLED_GLYPH, STATE_GLYPHS } from "../src/tui/rows.ts";

const NOW = Date.parse("2026-12-04T12:00:00Z");
const ago = (minutes: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW - minutes * 60_000));

let created = 0;

interface Fields {
  readonly project?: string;
  readonly parent?: string;
  readonly role?: string;
  readonly harness?: string;
  readonly state?: TurnState;
  readonly attach?: "running" | "opening";
  readonly attention?: number;
  readonly approval?: boolean;
  readonly held?: number;
  readonly request?: { readonly text: string; readonly minutes: number };
  readonly settled?: boolean;
}

const thread = (name: string, fields: Fields = {}): FleetThread =>
  ({
    id: name,
    name,
    project: fields.project ?? "regent",
    parent: fields.parent ?? null,
    role: fields.role ?? "worker",
    harness: fields.harness ?? "claude",
    mode: fields.attach === undefined ? "headless" : "attached",
    attach: fields.attach === undefined ? null : { status: fields.attach, block: null },
    turnState: fields.state ?? "idle",
    blockedOnApproval: fields.approval === true,
    heldCount: fields.held ?? 0,
    inboxCount: fields.held ?? 0,
    attentionCount: fields.attention ?? 0,
    attentionKinds: fields.approval === true ? ["approval-pending"] : [],
    servedRequest:
      fields.request === undefined
        ? null
        : {
            id: `request-${name}`,
            requester: "lead",
            firstLine: fields.request.text,
            openedAt: ago(fields.request.minutes),
          },
    createdAt: `2026-12-04T10:00:${String(created++).padStart(2, "0")}Z`,
    archivedAt: null,
    settledAt: fields.settled === true ? ago(1) : null,
  }) as unknown as FleetThread;

/** The spec's sample fleet: 13 Threads in 2 projects. */
const SAMPLE: FleetState = {
  loaded: true,
  attention: [],
  threads: [
    thread("lead", { role: "lead", state: "working", attach: "running", attention: 1 }),
    thread("tui-design", {
      parent: "lead",
      state: "working",
      request: {
        text: "Design task, not a ticket: Ben finds regent tui hideous and wants it redesigned.",
        minutes: 12,
      },
    }),
    thread("tui-research-agents", {
      parent: "tui-design",
      role: "explorer",
      harness: "pi",
      state: "working",
      request: {
        text: "Research for a redesign of a terminal UI (TUI) called regent tui.",
        minutes: 9,
      },
    }),
    thread("tui-research-narrow", {
      parent: "tui-design",
      role: "explorer",
      harness: "pi",
      state: "waiting",
      request: { text: "Research how good TUIs handle narrow terminals", minutes: 9 },
    }),
    thread("fix-peek-scroll", {
      parent: "lead",
      state: "blocked-on-approval",
      attention: 1,
      approval: true,
      request: { text: "Fix #540: peek loses its scroll position on resize", minutes: 31 },
    }),
    thread("reviewer-1", { parent: "fix-peek-scroll", role: "reviewer", harness: "pi" }),
    thread("band-dots", {
      parent: "lead",
      state: "cut-off",
      attention: 1,
      request: { text: "Show attach state in the Claude band", minutes: 60 },
    }),
    thread("settle-key", { parent: "lead", settled: true }),
    thread("project-count", { parent: "lead", settled: true }),
    thread("old-1", { settled: true }),
    thread("old-2", { settled: true }),
    thread("style-pass", {
      project: "pi-package",
      role: "general",
      harness: "pi",
      state: "waiting",
      attention: 2,
      held: 1,
    }),
    thread("footer-fit", {
      project: "pi-package",
      parent: "style-pass",
      role: "general",
      harness: "pi",
      state: "working",
      attach: "opening",
      attention: 1,
      request: { text: "Make the footer fit at 50 columns", minutes: 3 },
    }),
  ],
};

const view = (fields: Partial<TreeView> = {}): TreeView => ({
  collapsed: new Set(),
  collapsedProjects: new Set(),
  expandedSettled: new Set(),
  project: "regent",
  ...fields,
});

const text = (line: Line) =>
  line
    .map((part) => part.text)
    .join("")
    .trimEnd();

const draw = (rows: ReadonlyArray<Row>, width: number, selected: string | null) =>
  rowLines(rows, { width, now: NOW, selected, threads: SAMPLE.threads }).map(text);

const frame = (width: number, selected: string | null, fields: Partial<TreeView> = {}) =>
  draw(treeRows(SAMPLE, view(fields)), width, selected);

describe("rowLines", () => {
  it("draws the spec's 48-column frame: name, badges, and age", () => {
    expect(frame(48, "tui-design")).toEqual([
      "  ● lead ◆ !1",
      "▌ ├ ● tui-design                            12m",
      "  │ ├ ● tui-research-agents                  9m",
      "  │ └ ◐ tui-research-narrow                  9m",
      "  ├ ■ fix-peek-scroll !1                    31m",
      "  │ └ ○ reviewer-1",
      "  ├ ◌ band-dots !1                           1h",
      "  └ ▸ 2 settled",
      "  ▸ settled · 2",
    ]);
  });

  it("draws the spec's 60-column frame, still without the Request", () => {
    expect(frame(60, "tui-design")).toEqual([
      "  ● lead ◆ !1",
      "▌ ├ ● tui-design                                        12m",
      "  │ ├ ● tui-research-agents                              9m",
      "  │ └ ◐ tui-research-narrow                              9m",
      "  ├ ■ fix-peek-scroll !1                                31m",
      "  │ └ ○ reviewer-1",
      "  ├ ◌ band-dots !1                                       1h",
      "  └ ▸ 2 settled",
      "  ▸ settled · 2",
    ]);
  });

  it("draws the spec's 80-column frame, the Request cut with …", () => {
    expect(frame(80, "tui-design")).toEqual([
      "  ● lead ◆ !1",
      "▌ ├ ● tui-design  Design task, not a ticket: Ben finds regent tui hideou…   12m",
      "  │ ├ ● tui-research-agents  Research for a redesign of a terminal UI (T…    9m",
      "  │ └ ◐ tui-research-narrow  Research how good TUIs handle narrow termin…    9m",
      "  ├ ■ fix-peek-scroll !1  Fix #540: peek loses its scroll position on re…   31m",
      "  │ └ ○ reviewer-1",
      "  ├ ◌ band-dots !1  Show attach state in the Claude band                     1h",
      "  └ ▸ 2 settled",
      "  ▸ settled · 2",
    ]);
  });

  it("draws the spec's 100-column frame, with the harness aligned", () => {
    expect(frame(100, "fix-peek-scroll")).toEqual([
      "  ● lead ◆ !1                                                                          claude",
      "  ├ ● tui-design  Design task, not a ticket: Ben finds regent tui hideous and wants …  claude   12m",
      "  │ ├ ● tui-research-agents  Research for a redesign of a terminal UI (TUI) called r…  pi        9m",
      "  │ └ ◐ tui-research-narrow  Research how good TUIs handle narrow terminals            pi        9m",
      "▌ ├ ■ fix-peek-scroll !1  Fix #540: peek loses its scroll position on resize           claude   31m",
      "  │ └ ○ reviewer-1                                                                     pi",
      "  ├ ◌ band-dots !1  Show attach state in the Claude band                               claude    1h",
      "  └ ▸ 2 settled",
      "  ▸ settled · 2",
    ]);
  });

  it("draws the spec's 140-column list, every project under a heading that rolls up", () => {
    // At 140 columns the detail pane takes the right; the list is 91 columns wide.
    expect(frame(91, "fix-peek-scroll", { project: null })).toEqual([
      " ▾ regent  7  ●3 !3",
      "  ● lead ◆ !1                                                                 claude",
      "  ├ ● tui-design  Design task, not a ticket: Ben finds regent tui hideous a…  claude   12m",
      "  │ ├ ● tui-research-agents  Research for a redesign of a terminal UI (TUI)…  pi        9m",
      "  │ └ ◐ tui-research-narrow  Research how good TUIs handle narrow terminals   pi        9m",
      "▌ ├ ■ fix-peek-scroll !1  Fix #540: peek loses its scroll position on resize  claude   31m",
      "  │ └ ○ reviewer-1                                                            pi",
      "  ├ ◌ band-dots !1  Show attach state in the Claude band                      claude    1h",
      "  └ ▸ 2 settled",
      "  ▸ settled · 2",
      " ▾ pi-package  2  ●1 !3",
      "  ◐ style-pass !2 ⏸1                                                          pi",
      "  └ ● footer-fit ◇ !1  Make the footer fit at 50 columns                      pi        3m",
    ]);
  });

  it("adds the role from 110 list columns, left of the harness", () => {
    const lines = frame(140, null);
    expect(lines[1]).toMatch(
      /^ {2}├ ● tui-design {2}Design task.*redesigned\. +worker {4}claude {3}12m$/,
    );
    expect(lines[0]).toMatch(/^ {2}● lead ◆ !1 +lead {6}claude$/);
    expect(Math.max(...lines.map(cells))).toBe(139);
  });

  it("draws the spec's open settled fold, its Threads with ✓", () => {
    const key = settledKeyOf("regent", "lead");
    expect(frame(80, key, { expandedSettled: new Set([key]) })).toEqual([
      "  ● lead ◆ !1",
      "  ├ ● tui-design  Design task, not a ticket: Ben finds regent tui hideou…   12m",
      "  │ ├ ● tui-research-agents  Research for a redesign of a terminal UI (T…    9m",
      "  │ └ ◐ tui-research-narrow  Research how good TUIs handle narrow termin…    9m",
      "  ├ ■ fix-peek-scroll !1  Fix #540: peek loses its scroll position on re…   31m",
      "  │ └ ○ reviewer-1",
      "  ├ ◌ band-dots !1  Show attach state in the Claude band                     1h",
      "▌ └ ▾ 2 settled",
      "    ├ ✓ settle-key",
      "    └ ✓ project-count",
      "  ▸ settled · 2",
    ]);
  });

  it("draws the spec's two folded parents, +N and the subtree's attention", () => {
    expect(
      frame(80, "tui-design", { collapsed: new Set(["tui-design", "fix-peek-scroll"]) }),
    ).toEqual([
      "  ● lead ◆ !1",
      "▌ ├ ● tui-design +2  Design task, not a ticket: Ben finds regent tui hid…   12m",
      "  ├ ■ fix-peek-scroll +1 !1  Fix #540: peek loses its scroll position on…   31m",
      "  ├ ◌ band-dots !1  Show attach state in the Claude band                     1h",
      "  └ ▸ 2 settled",
      "  ▸ settled · 2",
    ]);
  });

  it("counts a hidden subtree's attention on the folded parent, the fold, and the heading", () => {
    const state: FleetState = {
      ...SAMPLE,
      threads: [
        thread("boss"),
        thread("mid", { parent: "boss" }),
        thread("deep", { parent: "mid", attention: 2, approval: true }),
        thread("done", { parent: "boss", settled: true, attention: 1 }),
        thread("gone", { settled: true, attention: 3 }),
      ],
    };
    const draw = (fields: Partial<TreeView>) => {
      const rows = treeRows(state, view({ project: null, ...fields }));
      return rowLines(rows, { width: 60, now: NOW, selected: null, threads: state.threads });
    };
    expect(draw({ collapsed: new Set(["boss"]) }).map(text)).toEqual([
      " ▾ regent  3  !6",
      "  ○ boss +2 !3",
      "  ▸ settled · 1 !3",
    ]);
    // An approval among them makes the badge red.
    const folded = draw({ collapsed: new Set(["mid"]) });
    expect(folded.map(text)).toEqual([
      " ▾ regent  3  !6",
      "  ○ boss",
      "  ├ ○ mid +1 !2",
      "  └ ▸ 1 settled !1",
      "  ▸ settled · 1 !3",
    ]);
    expect(folded[2]!.find((part) => part.text === "!2")).toMatchObject({ role: "err" });
    expect(folded[3]!.find((part) => part.text === "!1")).toMatchObject({ role: "warn" });
  });

  it("keeps glyph, name, and badges at every width from 30 to 140, and never overflows", () => {
    const badges = /(?: \+\d+| [◆◇]| !\d+| ⏸\d+)+/;
    for (const project of ["regent", null]) {
      const rows = treeRows(SAMPLE, view({ project }));
      // The glyph, name, and badges as the widest frame shows them.
      const heads = frame(140, null, { project }).map(
        (line) => /^[▌ ] (?:[├└│] | {2})*[●◐○◌■✓] \S+/.exec(line)?.[0].slice(2) ?? "",
      );
      const marks = frame(140, null, { project }).map((line) => badges.exec(line)?.[0] ?? "");
      for (let width = 30; width <= 140; width++) {
        const lines = rowLines(rows, { width, now: NOW, selected: null, threads: SAMPLE.threads });
        for (const [at, line] of lines.entries()) {
          expect(cells(line)).toBeLessThan(width);
          if (rows[at]!.kind !== "thread") continue;
          expect(text(line)).toContain(`${heads[at]}${marks[at]}`);
          // Only the Request ends in `…`.
          for (const part of line) if (part.text.endsWith("…")) expect(part.role).toBe("muted");
        }
      }
    }
  });

  it("gives each state its own glyph, so shape alone tells them apart under NO_COLOR", () => {
    const glyphs = [...Object.values(STATE_GLYPHS), SETTLED_GLYPH];
    expect(new Set(glyphs).size).toBe(glyphs.length);
    expect(glyphs.every((glyph) => cells(glyph) === 1)).toBe(true);
  });

  it("widens the age column for an age longer than 4 cells", () => {
    const state: FleetState = {
      ...SAMPLE,
      threads: [
        thread("old", { request: { text: "Long ago.", minutes: 60 * 24 * 10_000 } }),
        thread("new", { request: { text: "Just now.", minutes: 3 } }),
      ],
    };
    const lines = rowLines(treeRows(state, view()), {
      width: 40,
      now: NOW,
      selected: null,
      threads: state.threads,
    }).map(text);
    expect(lines).toEqual([
      "  ○ old                          10000d",
      "  ○ new                              3m",
    ]);
  });

  it("cuts a project's long name before its tallies", () => {
    const state: FleetState = {
      ...SAMPLE,
      threads: [thread("lone", { project: "a-very-long-project-name", attention: 1 })],
    };
    const lines = rowLines(treeRows(state, view({ project: null })), {
      width: 24,
      now: NOW,
      selected: null,
      threads: state.threads,
    }).map(text);
    expect(lines[0]).toBe(" ▾ a-very-long-…  1  !1");
  });

  it("cuts a name too long for the row, keeping its glyph and badges", () => {
    const state: FleetState = {
      ...SAMPLE,
      threads: [thread("a-very-long-thread-name-indeed", { attention: 1, held: 2 })],
    };
    const lines = rowLines(treeRows(state, view()), {
      width: 20,
      now: NOW,
      selected: null,
      threads: state.threads,
    }).map(text);
    expect(lines).toEqual(["  ○ a-very-l… !1 ⏸2"]);
  });
});
