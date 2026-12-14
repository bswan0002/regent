/**
 * The tree `regent tui` shows (#514), without a terminal: `treeRows` lists it, and `nextNeedingYou`
 * plans where `n` and `N` move the selection.
 */
import { describe, expect, it } from "@effect/vitest";
import {
  type FleetState,
  type FleetThread,
  nextNeedingYou,
  type Row,
  type TreeView,
  treeRows,
} from "../src/tui/fleetModel.ts";

const ARCHIVED_AT = "2026-12-04T11:00:00Z";

let created = 0;

/** A Thread with what the tree reads; the rest of a ThreadView is never looked at. */
const thread = (
  name: string,
  fields: {
    readonly parent?: string;
    readonly project?: string;
    readonly archived?: boolean;
    /** Its open attention items. */
    readonly needs?: number;
  } = {},
): FleetThread =>
  ({
    id: name,
    name,
    project: fields.project ?? "alpha",
    parent: fields.parent ?? null,
    createdAt: `2026-12-04T10:00:${String(created++).padStart(2, "0")}Z`,
    archivedAt: fields.archived === true ? ARCHIVED_AT : null,
    attentionCount: fields.needs ?? 0,
  }) as unknown as FleetThread;

const fleet = (...threads: ReadonlyArray<FleetThread>): FleetState => ({
  loaded: true,
  threads,
  attention: [],
});

const view = (fields: Partial<TreeView> = {}): TreeView => ({
  collapsed: new Set(),
  collapsedProjects: new Set(),
  project: null,
  ...fields,
});

/** The rows as an outline: one line each, indented by depth. */
const outline = (rows: ReadonlyArray<Row>) =>
  rows.map((row) =>
    row.kind === "project" ? `# ${row.project}` : `${"  ".repeat(row.depth)}${row.thread.name}`,
  );

describe("treeRows", () => {
  it("lists every Thread under its parent, an archived one too, and hides a collapsed subtree", () => {
    const state = fleet(
      thread("lead"),
      thread("done", { parent: "lead" }),
      thread("reviewer", { parent: "done" }),
      thread("gone", { parent: "lead", archived: true }),
      thread("other", { project: "beta" }),
    );
    expect(outline(treeRows(state, view()))).toEqual([
      "# alpha",
      "lead",
      "  done",
      "    reviewer",
      "  gone",
      "# beta",
      "other",
    ]);
    expect(outline(treeRows(state, view({ collapsed: new Set(["lead"]) })))).toEqual([
      "# alpha",
      "lead",
      "# beta",
      "other",
    ]);
  });

  it("counts in a project's heading every Thread the fleet holds, folded or not", () => {
    const state = fleet(
      thread("lead"),
      thread("done", { parent: "lead" }),
      thread("kept", { archived: true }),
      thread("other", { project: "beta" }),
    );
    const headings = (tree: TreeView) =>
      treeRows(state, tree).flatMap((row) =>
        row.kind === "project" ? [`${row.project} (${row.threads})`] : [],
      );
    expect(headings(view())).toEqual(["alpha (3)", "beta (1)"]);
    expect(headings(view({ collapsedProjects: new Set(["alpha"]) }))).toEqual([
      "alpha (3)",
      "beta (1)",
    ]);
  });
});

describe("nextNeedingYou", () => {
  // In tree order: lead, a (needs), b (folded under a, needs), c, d (needs), e (a root, needs).
  const state = fleet(
    thread("lead"),
    thread("a", { parent: "lead", needs: 1 }),
    thread("b", { parent: "a", needs: 2 }),
    thread("c", { parent: "lead" }),
    thread("d", { parent: "lead", needs: 1 }),
    thread("e", { needs: 1 }),
  );
  const folded = view({ project: "alpha", collapsed: new Set(["a"]) });
  const step = (from: string | null, by: 1 | -1, shown = folded) =>
    nextNeedingYou(state, shown, from, by)?.key ?? null;

  it("is the next Thread with open attention items in tree order, and N the previous", () => {
    expect(step("lead", 1)).toBe("a");
    expect(step("c", -1)).toBe("b");
  });

  it("wraps around at either end", () => {
    expect(step("e", 1)).toBe("a");
    expect(step("lead", -1)).toBe("e");
  });

  it("starts from the first or last row with nothing selected", () => {
    expect(step(null, 1)).toBe("a");
    expect(step(null, -1)).toBe("e");
  });

  it("goes into a folded parent, and unfolds it", () => {
    const next = nextNeedingYou(state, folded, "a", 1)!;
    expect(next.key).toBe("b");
    expect(next.view.collapsed.has("a")).toBe(false);
    expect(outline(treeRows(state, next.view))).toContain("    b");
  });

  it("opens only the folds that hide it, and a collapsed project", () => {
    const shown = view({
      collapsed: new Set(["c"]),
      collapsedProjects: new Set(["alpha"]),
    });
    const next = nextNeedingYou(state, shown, null, 1)!;
    expect(next.key).toBe("a");
    expect(next.view.collapsedProjects.has("alpha")).toBe(false);
    expect(next.view.collapsed).toEqual(new Set(["c"]));
  });

  it("is null when no Thread shown needs you", () => {
    expect(nextNeedingYou(fleet(thread("calm")), view(), null, 1)).toBeNull();
    expect(nextNeedingYou(state, view({ project: "beta" }), null, 1)).toBeNull();
  });
});
