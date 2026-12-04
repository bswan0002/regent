/**
 * The tree `regent tui` shows (#514), without a terminal: `treeRows` folds settled Threads, and
 * `nextUnsettled` plans where `s` moves the selection.
 */
import { describe, expect, it } from "@effect/vitest";
import {
  type FleetState,
  type FleetThread,
  nextUnsettled,
  type Row,
  settledKeyOf,
  type TreeView,
  treeRows,
} from "../src/tui/fleetModel.ts";

const SETTLED_AT = "2026-12-04T11:00:00Z";

let created = 0;

/** A Thread with what the tree reads; the rest of a ThreadView is never looked at. */
const thread = (
  name: string,
  fields: {
    readonly parent?: string;
    readonly project?: string;
    readonly settled?: boolean;
    readonly archived?: boolean;
  } = {},
): FleetThread =>
  ({
    id: name,
    name,
    project: fields.project ?? "alpha",
    parent: fields.parent ?? null,
    createdAt: `2026-12-04T10:00:${String(created++).padStart(2, "0")}Z`,
    archivedAt: fields.archived === true ? SETTLED_AT : null,
    settledAt: fields.settled === true ? SETTLED_AT : null,
  }) as unknown as FleetThread;

const fleet = (...threads: ReadonlyArray<FleetThread>): FleetState => ({
  loaded: true,
  threads,
  attention: [],
});

const view = (fields: Partial<TreeView> = {}): TreeView => ({
  collapsed: new Set(),
  collapsedProjects: new Set(),
  expandedSettled: new Set(),
  project: null,
  ...fields,
});

/** The rows as an outline: one line each, indented by depth. */
const outline = (rows: ReadonlyArray<Row>) =>
  rows.map((row) => {
    switch (row.kind) {
      case "project":
        return `# ${row.project}`;
      case "thread":
        return `${"  ".repeat(row.depth)}${row.thread.name}${row.thread.settledAt == null ? "" : " (settled)"}`;
      case "settled":
        return `${"  ".repeat(row.depth)}${row.collapsed ? "▸" : "▾"} ${row.parent === null ? `settled (${row.count})` : `${row.count} settled`}`;
    }
  });

describe("treeRows", () => {
  it("folds a parent's settled children into one line, which expands", () => {
    const state = fleet(
      thread("lead"),
      thread("done-1", { parent: "lead", settled: true }),
      thread("busy", { parent: "lead" }),
      thread("done-2", { parent: "lead", settled: true }),
      thread("done-3", { parent: "lead", settled: true }),
    );
    expect(outline(treeRows(state, view()))).toEqual([
      "# alpha",
      "lead",
      "  busy",
      "  ▸ 3 settled",
    ]);
    const expanded = view({ expandedSettled: new Set([settledKeyOf("alpha", "lead")]) });
    expect(outline(treeRows(state, expanded))).toEqual([
      "# alpha",
      "lead",
      "  busy",
      "  ▾ 3 settled",
      "    done-1 (settled)",
      "    done-2 (settled)",
      "    done-3 (settled)",
    ]);
  });

  it("groups each project's settled roots at its bottom, collapsed until expanded", () => {
    const state = fleet(
      thread("old", { settled: true }),
      thread("lead"),
      thread("older", { settled: true }),
      thread("other", { project: "beta" }),
      thread("beta-old", { project: "beta", settled: true }),
    );
    expect(outline(treeRows(state, view()))).toEqual([
      "# alpha",
      "lead",
      "▸ settled (2)",
      "# beta",
      "other",
      "▸ settled (1)",
    ]);
    const expanded = view({ expandedSettled: new Set([settledKeyOf("alpha", null)]) });
    expect(outline(treeRows(state, expanded))).toEqual([
      "# alpha",
      "lead",
      "▾ settled (2)",
      "  old (settled)",
      "  older (settled)",
      "# beta",
      "other",
      "▸ settled (1)",
    ]);
  });

  it("keeps a settled parent's row while it has a live descendant, so the tree holds", () => {
    const state = fleet(
      thread("lead", { settled: true }),
      thread("worker", { parent: "lead", settled: true }),
      thread("fixer", { parent: "worker" }),
      thread("idle", { parent: "lead", settled: true }),
    );
    expect(outline(treeRows(state, view()))).toEqual([
      "# alpha",
      "lead (settled)",
      "  worker (settled)",
      "    fixer",
      "  ▸ 1 settled",
    ]);
  });

  it("shows an expanded settled Thread's subtree whole, without folding it again", () => {
    const state = fleet(
      thread("lead"),
      thread("worker", { parent: "lead", settled: true }),
      thread("reviewer", { parent: "worker", settled: true }),
    );
    const rows = treeRows(
      state,
      view({ expandedSettled: new Set([settledKeyOf("alpha", "lead")]) }),
    );
    expect(outline(rows)).toEqual([
      "# alpha",
      "lead",
      "  ▾ 1 settled",
      "    worker (settled)",
      "      reviewer (settled)",
    ]);
  });

  it("hides the folded line with its parent's subtree, and shows archived Threads unfolded", () => {
    const state = fleet(
      thread("lead"),
      thread("done", { parent: "lead", settled: true }),
      thread("gone", { parent: "lead", archived: true }),
    );
    expect(outline(treeRows(state, view({ collapsed: new Set(["lead"]) })))).toEqual([
      "# alpha",
      "lead",
    ]);
    expect(outline(treeRows(state, view()))).toEqual([
      "# alpha",
      "lead",
      "  gone",
      "  ▸ 1 settled",
    ]);
  });

  it("counts in a project's heading the Threads `regent list` shows: not settled, but archived and kept in sight", () => {
    const state = fleet(
      thread("lead"),
      thread("done-1", { parent: "lead", settled: true }),
      thread("done-2", { settled: true }),
      thread("kept", { archived: true }),
      thread("kept-settled", { archived: true, settled: true }),
      thread("other", { project: "beta", settled: true }),
    );
    const headings = (tree: TreeView) =>
      treeRows(state, tree).flatMap((row) =>
        row.kind === "project" ? [`${row.project} (${row.threads})`] : [],
      );
    expect(headings(view())).toEqual(["alpha (3)", "beta (0)"]);
    // Neither folding nor expanding changes what the heading counts.
    expect(headings(view({ collapsedProjects: new Set(["alpha"]) }))).toEqual([
      "alpha (3)",
      "beta (0)",
    ]);
    expect(headings(view({ expandedSettled: new Set([settledKeyOf("alpha", null)]) }))).toEqual([
      "alpha (3)",
      "beta (0)",
    ]);
  });
});

describe("nextUnsettled", () => {
  const state = fleet(
    thread("lead"),
    thread("a", { parent: "lead" }),
    thread("b", { parent: "lead", settled: true }),
    thread("c", { parent: "lead" }),
  );
  const rows = treeRows(state, view({ expandedSettled: new Set([settledKeyOf("alpha", "lead")]) }));

  it("is the next Thread in play in tree order, past settled rows", () => {
    expect(nextUnsettled(rows, "a")).toBe("c");
  });

  it("wraps around at the end", () => {
    expect(nextUnsettled(rows, "c")).toBe("lead");
  });

  it("starts after a settled row too", () => {
    expect(nextUnsettled(rows, "b")).toBe("lead");
  });

  it("passes over an archived Thread, settled or not", () => {
    const shown = treeRows(
      fleet(
        thread("first"),
        thread("gone", { archived: true }),
        thread("gone-settled", { archived: true, settled: true }),
        thread("next"),
      ),
      view(),
    );
    expect(nextUnsettled(shown, "first")).toBe("next");
  });

  it("is null when no other live Thread is shown", () => {
    const alone = treeRows(fleet(thread("only"), thread("x", { settled: true })), view());
    expect(nextUnsettled(alone, "only")).toBeNull();
    expect(nextUnsettled(alone, "missing")).toBeNull();
  });
});
