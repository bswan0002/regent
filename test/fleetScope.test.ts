/**
 * The fleet's scope module (#686), at its interface: live and archived, asked of the Thread
 * row (#612) and of its view with the same cases, and the part of the fleet each scope shows.
 */
import { describe, expect, it } from "@effect/vitest";
import {
  descendantsOf,
  isArchived as viewIsArchived,
  isLive as viewIsLive,
  projectWhere,
  scopeFleet,
  type ScopedThread,
  type Where,
} from "../src/fleet/scope.ts";
import { isArchived, isLive } from "../src/threads/row.ts";

const ARCHIVED = "2026-12-04T12:00:00Z";

describe("live and archived", () => {
  const cases = [
    { thread: "a missing Thread", row: undefined, view: undefined, live: false, archived: false },
    {
      thread: "a live Thread",
      row: { archived_at: null },
      view: { archivedAt: null },
      live: true,
      archived: false,
    },
    {
      thread: "an archived Thread",
      row: { archived_at: 2 },
      view: { archivedAt: ARCHIVED },
      live: false,
      archived: true,
    },
  ];

  it.each(cases)("answers for $thread, as a row and as a view", (c) => {
    const want = { live: c.live, archived: c.archived };
    expect({ live: isLive(c.row), archived: isArchived(c.row) }).toEqual(want);
    expect({ live: viewIsLive(c.view), archived: viewIsArchived(c.view) }).toEqual(want);
  });
});

const thread = (
  id: string,
  fields: {
    readonly project?: string;
    readonly parent?: string;
  } = {},
): ScopedThread => ({
  id,
  project: fields.project ?? "alpha",
  parent: fields.parent ?? null,
});

const item = (id: string, threadId: string | null) => ({ id, threadId });

const threads = [
  thread("lead"),
  thread("worker", { parent: "lead" }),
  thread("reviewer", { parent: "worker" }),
  thread("quiet", { parent: "lead" }),
  thread("old"),
  thread("alphabet-lead", { project: "alphabet" }),
  thread("cross", { project: "beta", parent: "lead" }),
  thread("cross-child", { project: "beta", parent: "cross" }),
  thread("beta-lead", { project: "beta" }),
];

const attention = [
  item("for-worker", "worker"),
  item("for-quiet", "quiet"),
  item("for-old", "old"),
  item("for-alphabet", "alphabet-lead"),
  item("for-cross", "cross"),
  item("no-thread", null),
  // The fleet does not hold its Thread.
  item("for-absent", "absent"),
];

const fleet = { threads, attention };

describe("the scope", () => {
  const ids = (list: ReadonlyArray<{ readonly id: string }>) => list.map((each) => each.id);

  const cases: ReadonlyArray<{
    readonly name: string;
    readonly where: Where;
    readonly threads: ReadonlyArray<string>;
    readonly attention: ReadonlyArray<string>;
  }> = [
    {
      name: "every project",
      where: projectWhere(null),
      threads: ids(threads),
      attention: ids(attention),
    },
    {
      // "alpha" is a prefix of "alphabet": neither its Threads nor its items are borrowed.
      name: "one project whose name is a prefix of another's",
      where: projectWhere("alpha"),
      threads: ["lead", "worker", "reviewer", "quiet", "old"],
      attention: ["for-worker", "for-quiet", "for-old"],
    },
    {
      name: "the other project",
      where: projectWhere("alphabet"),
      threads: ["alphabet-lead"],
      attention: ["for-alphabet"],
    },
    {
      name: "a subtree two levels deep",
      where: { kind: "descendants", of: "lead" },
      threads: ["worker", "reviewer", "quiet", "cross", "cross-child"],
      attention: ["for-worker", "for-quiet", "for-cross"],
    },
    {
      // The subtree of `cross` lies in beta, and its ancestor `lead` in alpha.
      name: "a subtree whose ancestor is in another project",
      where: { kind: "descendants", of: "cross" },
      threads: ["cross-child"],
      attention: [],
    },
  ];

  it.each(cases)("shows $name", (c) => {
    const scoped = scopeFleet(fleet, c.where);
    expect({ threads: ids(scoped.threads), attention: ids(scoped.attention) }).toEqual({
      threads: c.threads,
      attention: c.attention,
    });
  });

  it("walks the descendants in the list's order, the ancestor left out", () => {
    // A child listed before its parent is still found.
    const unordered = [
      thread("grandchild", { parent: "child" }),
      thread("child", { parent: "root" }),
    ];
    expect(ids(descendantsOf([thread("root"), ...unordered], "root"))).toEqual([
      "grandchild",
      "child",
    ]);
  });
});
