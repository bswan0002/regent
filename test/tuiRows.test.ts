/**
 * Glyph-first rows (#544), without a frame: `rowLines` draws the spec's sample fleet at each width
 * as the spec's frames show it (`docs/research/tui-redesign.md`, Proposed and Rows), and keeps
 * glyph, name, and badges at every width from 30 to 140.
 */
import { describe, expect, it } from "@effect/vitest";
import {
  type FleetState,
  type FleetThread,
  type Row,
  settledKeyOf,
  type TreeView,
  treeRows,
} from "../src/tui/fleetModel.ts";
import { cells, type Line, TextLine } from "../src/tui/line.ts";
import { rowLines, SETTLED_GLYPH, STATE_GLYPHS } from "../src/tui/rows.ts";
import type { PullRequestView } from "../src/pullRequests/pullRequests.ts";
import type { GlyphStyle } from "../src/tui/pullRequestBadge.ts";
import { defaultTheme } from "../src/tui/theme.ts";
import { renderToString } from "ink";
import { createElement as h } from "react";
import { NOW, SAMPLE, thread } from "./tuiSample.ts";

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

  it("shows a Request's summary in place of its first line, cut like one (#854)", () => {
    const row = (summary: string) => {
      const worker = thread("site", { request: { text: "Ben has asked.", summary, minutes: 2 } });
      const state = { ...SAMPLE, threads: [worker] };
      return draw(treeRows(state, view({ project: null })), 80, null).at(-1);
    };
    expect(row("Build the prototype")).toMatch(/site {2}Build the prototype +2m$/);
    expect(row("word ".repeat(24).trim())).toMatch(/site {2}word .*… +2m$/);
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

  it("draws an archived Thread's turn glyph, though it keeps its settled time (#688)", () => {
    const archived = {
      ...thread("gone", { settled: true, attention: 1 }),
      archivedAt: "2026-12-04T00:00:00Z",
    };
    const state: FleetState = { ...SAMPLE, threads: [thread("boss"), archived] };
    const lines = rowLines(treeRows(state, view()), {
      width: 60,
      now: NOW,
      selected: null,
      threads: state.threads,
    });
    expect(lines.map(text)).toEqual(["  ○ boss", "  ○ gone !1"]);
    expect(lines[1]!.find((part) => part.text === STATE_GLYPHS.idle)).toMatchObject({
      role: "faint",
    });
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

const pr = (
  number: number,
  state: PullRequestView["state"] = "open",
  repo = "acme/widgets",
): PullRequestView => ({
  repo,
  number,
  state,
  url: `https://github.com/${repo}/pull/${number}`,
});

/** One Thread's row, as `rowLines` draws it alone at `width`. */
const rowOf = (owner: FleetThread, width: number, glyphs?: GlyphStyle) => {
  const state: FleetState = { ...SAMPLE, threads: [owner] };
  return rowLines(treeRows(state, view()), {
    width,
    now: NOW,
    selected: null,
    threads: state.threads,
    ...(glyphs === undefined ? {} : { glyphs }),
  })[0]!;
};

describe("pull request badges (#792)", () => {
  it("draws each state's glyph and #N right after the name, in its state's role", () => {
    for (const [state, glyph, role] of [
      ["open", "\uF407", "prOpen"],
      ["draft", "\uF4DD", "prDraft"],
      ["merged", "\uF419", "prMerged"],
      ["closed", "\uF4DC", "prClosed"],
    ] as const) {
      const line = rowOf(thread("worker", { pullRequests: [pr(7, state)], attention: 1 }), 60);
      expect(text(line)).toBe(`  ○ worker ${glyph} #7 !1`);
      expect(line.find((part) => part.text === glyph)?.role).toBe(role);
      expect(line.find((part) => part.text === "#7")?.role).toBe(role);
      expect(defaultTheme[role].color).toBeDefined();
    }
  });

  it("links only #N, to the pull request's URL", () => {
    const line = rowOf(thread("worker", { pullRequests: [pr(7)] }), 60);
    const linked = line.filter((part) => part.link !== undefined);
    expect(linked).toEqual([
      expect.objectContaining({ text: "#7", link: "https://github.com/acme/widgets/pull/7" }),
    ]);
    // Drawn, the link's escapes wrap #7 alone and take no cells.
    const drawn = renderToString(h(TextLine, { line, width: 60 }));
    expect(drawn).toContain(
      "\u001B]8;;https://github.com/acme/widgets/pull/7\u0007#7\u001B]8;;\u0007",
    );
    expect(drawn.match(/\u001B\]8;;https/gu)).toHaveLength(1);
  });

  it("links a pull request on a GitHub Enterprise host, and no URL that is not a pull request's", () => {
    const enterprise = rowOf(
      thread("worker", {
        pullRequests: [{ ...pr(7), url: "https://code.acme.test/acme/widgets/pull/7" }],
      }),
      60,
    );
    expect(enterprise).toContainEqual(
      expect.objectContaining({ text: "#7", link: "https://code.acme.test/acme/widgets/pull/7" }),
    );
    const line = rowOf(
      thread("worker", {
        pullRequests: [{ ...pr(7), url: "https://user@example.com/acme/widgets/issues/7" }],
      }),
      60,
    );
    expect(text(line)).toBe("  ○ worker \uF407 #7");
    expect(line.some((part) => part.link !== undefined)).toBe(false);
  });

  it("draws a letter with --ascii", () => {
    const pulls = [pr(1, "open"), pr(2, "draft"), pr(3, "merged"), pr(4, "closed")];
    expect(text(rowOf(thread("worker", { pullRequests: pulls }), 80, "ascii"))).toBe(
      "  ○ worker O #1 D #2 M #3 C #4",
    );
  });

  it("gives way whole, last first, before the name is cut short, and never overflows", () => {
    const owner = thread("inventory-api-worker", {
      attention: 1,
      pullRequests: [pr(12), pr(345, "draft", "acme/web")],
    });
    expect(text(rowOf(owner, 60))).toBe("  ○ inventory-api-worker \uF407 #12 \uF4DD #345 !1");
    // Cut a little, the name keeps enough to tell it apart, and both still fit.
    expect(text(rowOf(owner, 40))).toBe("  ○ inventory-api-work… \uF407 #12 \uF4DD #345 !1");
    // Room for one: the second gives way, whole.
    expect(text(rowOf(owner, 30))).toBe("  ○ inventory-api-w… \uF407 #12 !1");
    // The name would be cut past use: every badge gives way first.
    expect(text(rowOf(owner, 24))).toBe("  ○ inventory-api-w… !1");
    for (let width = 10; width <= 80; width++) {
      const line = rowOf(owner, width);
      expect(cells(line)).toBeLessThanOrEqual(width - 1);
      // A badge is whole or absent, and shows only beside 12 cells of the name.
      const shown = text(line).match(/#\d+/gu) ?? [];
      expect(shown.every((n) => n === "#12" || n === "#345")).toBe(true);
      if (shown.length > 0) expect(text(line).indexOf(" \uF407")).toBeGreaterThanOrEqual(4 + 12);
    }
  });

  it("puts no badge on a Thread without pull requests", () => {
    expect(text(rowOf(thread("helper"), 60))).toBe("  ○ helper");
  });
});
