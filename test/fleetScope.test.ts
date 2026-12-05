/**
 * The fleet's scope module (#686), at its interface: the four Thread states, asked of the Thread
 * row (#612) and of its view with the same cases, and the part of the fleet each scope shows.
 */
import { describe, expect, it } from "@effect/vitest";
import {
  descendantsOf,
  isArchived as viewIsArchived,
  isInPlay as viewIsInPlay,
  isLive as viewIsLive,
  isSettled as viewIsSettled,
  projectWhere,
  type Scope,
  scopeFleet,
  type ScopedThread,
} from "../src/fleet/scope.ts";
import { isArchived, isInPlay, isLive, isSettled } from "../src/threads/row.ts";

const SETTLED = "2026-12-04T11:00:00Z";
const ARCHIVED = "2026-12-04T12:00:00Z";

describe("the four states", () => {
  const cases = [
    {
      thread: "a missing Thread",
      row: undefined,
      view: undefined,
      live: false,
      archived: false,
      settled: false,
      inPlay: false,
    },
    {
      thread: "a Thread in play",
      row: { archived_at: null, settled_at: null },
      view: { archivedAt: null, settledAt: null },
      live: true,
      archived: false,
      settled: false,
      inPlay: true,
    },
    {
      thread: "a settled Thread",
      row: { archived_at: null, settled_at: 1 },
      view: { archivedAt: null, settledAt: SETTLED },
      live: true,
      archived: false,
      settled: true,
      inPlay: false,
    },
    {
      thread: "an archived Thread",
      row: { archived_at: 2, settled_at: null },
      view: { archivedAt: ARCHIVED, settledAt: null },
      live: false,
      archived: true,
      settled: false,
      inPlay: false,
    },
    {
      thread: "an archived Thread that still has a settled time",
      row: { archived_at: 2, settled_at: 1 },
      view: { archivedAt: ARCHIVED, settledAt: SETTLED },
      live: false,
      archived: true,
      settled: false,
      inPlay: false,
    },
    {
      // Only a view can lack the time: an older Daemon leaves it out (#210).
      thread: "a view from an older Daemon, with no settled time",
      row: { archived_at: null, settled_at: null },
      view: { archivedAt: null },
      live: true,
      archived: false,
      settled: false,
      inPlay: true,
    },
  ];

  it.each(cases)("answers for $thread, as a row and as a view", (c) => {
    const want = { live: c.live, archived: c.archived, settled: c.settled, inPlay: c.inPlay };
    expect({
      live: isLive(c.row),
      archived: isArchived(c.row),
      settled: isSettled(c.row),
      inPlay: isInPlay(c.row),
    }).toEqual(want);
    expect({
      live: viewIsLive(c.view),
      archived: viewIsArchived(c.view),
      settled: viewIsSettled(c.view),
      inPlay: viewIsInPlay(c.view),
    }).toEqual(want);
  });
});

const thread = (
  id: string,
  fields: {
    readonly project?: string;
    readonly parent?: string;
    readonly settled?: boolean;
    readonly archived?: boolean;
  } = {},
): ScopedThread => ({
  id,
  project: fields.project ?? "alpha",
  parent: fields.parent ?? null,
  archivedAt: fields.archived === true ? ARCHIVED : null,
  settledAt: fields.settled === true ? SETTLED : null,
});

const item = (id: string, threadId: string | null) => ({ id, threadId });

const threads = [
  thread("lead"),
  thread("worker", { parent: "lead" }),
  thread("reviewer", { parent: "worker" }),
  thread("quiet", { parent: "lead", settled: true }),
  thread("old", { archived: true }),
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
    readonly scope: Scope;
    readonly threads: ReadonlyArray<string>;
    readonly attention: ReadonlyArray<string>;
    readonly settledHidden: number;
  }> = [
    {
      name: "every project, settled shown",
      scope: { where: projectWhere(null), settled: true },
      threads: ids(threads),
      attention: ids(attention),
      settledHidden: 0,
    },
    {
      name: "every project, settled left out and counted",
      scope: { where: projectWhere(null), settled: false },
      threads: ids(threads).filter((id) => id !== "quiet"),
      attention: ids(attention).filter((id) => id !== "for-quiet"),
      settledHidden: 1,
    },
    {
      // "alpha" is a prefix of "alphabet": neither its Threads nor its items are borrowed.
      name: "one project whose name is a prefix of another's",
      scope: { where: { kind: "project", project: "alpha" }, settled: true },
      threads: ["lead", "worker", "reviewer", "quiet", "old"],
      attention: ["for-worker", "for-quiet", "for-old"],
      settledHidden: 0,
    },
    {
      name: "the other project",
      scope: { where: { kind: "project", project: "alphabet" }, settled: false },
      threads: ["alphabet-lead"],
      attention: ["for-alphabet"],
      settledHidden: 0,
    },
    {
      name: "a subtree two levels deep, settled left out",
      scope: { where: { kind: "descendants", of: "lead" }, settled: false },
      threads: ["worker", "reviewer", "cross", "cross-child"],
      attention: ["for-worker", "for-cross"],
      settledHidden: 1,
    },
    {
      // The subtree of `cross` lies in beta, and its ancestor `lead` in alpha.
      name: "a subtree whose ancestor is in another project",
      scope: { where: { kind: "descendants", of: "cross" }, settled: true },
      threads: ["cross-child"],
      attention: [],
      settledHidden: 0,
    },
    {
      name: "an archived Thread that holds an item, in its project",
      scope: { where: { kind: "project", project: "alpha" }, settled: false },
      threads: ["lead", "worker", "reviewer", "old"],
      attention: ["for-worker", "for-old"],
      settledHidden: 1,
    },
  ];

  it.each(cases)("shows $name", (c) => {
    const scoped = scopeFleet(fleet, c.scope);
    expect({
      threads: ids(scoped.threads),
      attention: ids(scoped.attention),
      settledHidden: scoped.settledHidden,
    }).toEqual({ threads: c.threads, attention: c.attention, settledHidden: c.settledHidden });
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
