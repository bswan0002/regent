/**
 * Where a Thread can move in the Fleet's tree, shared by the drag and the keys. A row is one cell
 * high, so a drag has two modes rather than two parts of a row: reorder among siblings, and, with
 * Tab, reparent into a row, as ADR-0024 records.
 */
import { descendantsOf, isLive } from "../fleet/scope.ts";
import type { ThreadPlace } from "../threads/operations.ts";
import { projectHeading } from "../threads/vocabulary.ts";
import type { FleetState, FleetThread, Row, TreeView } from "./fleetModel.ts";

/** A place in the tree: before a child of `parent`, or with null after its last one. */
export interface Slot {
  /** Null: no parent, at the project's root. */
  readonly parent: string | null;
  readonly before: string | null;
}

/** What letting go would do. */
export type Drop =
  | { readonly kind: "slot"; readonly slot: Slot }
  /** Nothing: it is its own place, or no place at all. */
  | { readonly kind: "none" }
  /** `key` is the row that can't take it. */
  | { readonly kind: "invalid"; readonly key: string; readonly reason: string };

/** What `thread.set` is sent for a move. */
export interface MoveRequest {
  /** Absent: it keeps its parent. */
  readonly parent?: string | null;
  readonly place?: ThreadPlace;
  readonly expectedParent: string | null;
}

/** What a change of parent does, as the question before it says. */
export interface MovePlan {
  readonly name: string;
  readonly project: string;
  /** The live Threads below it, which move too. */
  readonly below: number;
  readonly from: string | null;
  readonly to: string | null;
  /** The sibling it goes before; null when it goes last. */
  readonly before: string | null;
  /** Whose stop or archive starts to reach it, stops reaching it, and still does, nearest first. */
  readonly gained: ReadonlyArray<string>;
  readonly lost: ReadonlyArray<string>;
  readonly kept: ReadonlyArray<string>;
}

const find = (state: FleetState, id: string | null) =>
  id === null ? undefined : state.threads.find((thread) => thread.id === id);

/** The live children a Thread can be placed among, itself left out, in order. */
const siblingsAt = (state: FleetState, thread: FleetThread, parent: string | null) =>
  state.threads.filter(
    (each) =>
      each.project === thread.project &&
      each.parent === parent &&
      each.id !== thread.id &&
      isLive(each),
  );

/** The slot just after the sibling `id`. */
const after = (state: FleetState, thread: FleetThread, parent: string | null, id: string): Slot => {
  const siblings = siblingsAt(state, thread, parent);
  const at = siblings.findIndex((each) => each.id === id);
  return { parent, before: siblings[at + 1]?.id ?? null };
};

/** Where the Thread is now. */
export const slotOf = (state: FleetState, thread: FleetThread): Slot => {
  const order = state.threads.filter(
    (each) =>
      each.project === thread.project &&
      each.parent === thread.parent &&
      (isLive(each) || each.id === thread.id),
  );
  const at = order.findIndex((each) => each.id === thread.id);
  return { parent: thread.parent, before: order[at + 1]?.id ?? null };
};

export const sameSlot = (a: Slot, b: Slot): boolean =>
  a.parent === b.parent && a.before === b.before;

/**
 * Every place the Thread can go that the tree shows, each once, from the top: before a Thread, then
 * inside it, and after a parent's last child.
 */
export const slotsOf = (
  state: FleetState,
  view: Pick<TreeView, "collapsed">,
  thread: FleetThread,
): ReadonlyArray<Slot> => {
  const slots: Array<Slot> = [];
  const visit = (parent: string | null) => {
    for (const { id } of siblingsAt(state, thread, parent)) {
      slots.push({ parent, before: id });
      if (view.collapsed.has(id)) slots.push({ parent: id, before: null });
      else visit(id);
    }
    slots.push({ parent, before: null });
  };
  visit(null);
  return slots;
};

/** One level out: after the Thread it is inside. */
export const slotOut = (state: FleetState, thread: FleetThread, slot: Slot): Slot => {
  const parent = find(state, slot.parent);
  return parent === undefined ? slot : after(state, thread, parent.parent, parent.id);
};

/** One level in: inside the sibling above it. */
export const slotIn = (state: FleetState, thread: FleetThread, slot: Slot): Slot => {
  const siblings = siblingsAt(state, thread, slot.parent);
  const at =
    slot.before === null ? siblings.length : siblings.findIndex((each) => each.id === slot.before);
  const above = siblings[at - 1];
  return above === undefined ? slot : { parent: above.id, before: null };
};

const NONE: Drop = { kind: "none" };

/**
 * What a drag does (#938). Reorder, the default, places the Thread among its siblings; Tab switches
 * to reparent, which puts it inside the row it is over.
 */
export type DragMode = "reorder" | "reparent";

/** The row after the last one shown below the row at `at`. */
const endOf = (rows: ReadonlyArray<Row>, at: number) => {
  const row = rows[at]!;
  const depth = row.kind === "project" ? -1 : row.depth;
  let end = at + 1;
  for (let next = rows[end]; next?.kind === "thread" && next.depth > depth; next = rows[end]) end++;
  return end;
};

const elsewhere = (thread: FleetThread) =>
  `${thread.name} can't leave ${projectHeading(thread.project)}.`;

/** The other mode: what Tab switches a drag to. */
export const otherMode = (mode: DragMode): DragMode =>
  mode === "reorder" ? "reparent" : "reorder";

const rowOf = (rows: ReadonlyArray<Row>, id: string) =>
  rows.findIndex((row) => row.kind === "thread" && row.thread.id === id);

/**
 * Where a reorder lets go over the row at `at`, anywhere across it: before the sibling that row is
 * in or below going up, and after it going down. Every row above the first sibling means first, and
 * every row below the last one's subtree, the space under the tree included, means last. Another
 * project's rows can't take it.
 */
const reorderAt = (
  state: FleetState,
  rows: ReadonlyArray<Row>,
  thread: FleetThread,
  at: number,
): Drop => {
  const row = rows[at];
  const project = row?.kind === "project" ? row.project : row?.thread.project;
  if (project !== undefined && project !== thread.project) {
    const key = row!.kind === "project" ? `project:${project}` : row!.thread.id;
    return { kind: "invalid", key, reason: elsewhere(thread) };
  }
  const from = rowOf(rows, thread.id);
  if (from === -1) return NONE;
  if (at >= from && at < endOf(rows, from)) return NONE;
  const spans = siblingsAt(state, thread, thread.parent).flatMap(({ id }) => {
    const start = rowOf(rows, id);
    return start === -1 ? [] : [{ id, start, end: endOf(rows, start) }];
  });
  if (at < from) {
    const target = spans.find((span) => span.start < from && span.end > at);
    return target === undefined
      ? NONE
      : { kind: "slot", slot: { parent: thread.parent, before: target.id } };
  }
  const target = spans.findLast((span) => span.start > from && span.start <= at);
  return target === undefined
    ? NONE
    : { kind: "slot", slot: after(state, thread, thread.parent, target.id) };
};

/** Where a reparent lets go over the row at `at`: inside it, last, or at the root on its project. */
const reparentAt = (
  state: FleetState,
  rows: ReadonlyArray<Row>,
  thread: FleetThread,
  at: number,
): Drop => {
  const row = rows[Math.max(0, at)];
  // The space under the tree is the root of the Thread's own project.
  if (row === undefined) return { kind: "slot", slot: { parent: null, before: null } };
  const invalid = (key: string, reason: string): Drop => ({ kind: "invalid", key, reason });
  if (row.kind === "project") {
    return row.project === thread.project
      ? { kind: "slot", slot: { parent: null, before: null } }
      : invalid(`project:${row.project}`, elsewhere(thread));
  }
  const over = row.thread;
  if (over.id === thread.id) return NONE;
  if (over.project !== thread.project) return invalid(over.id, elsewhere(thread));
  if (!isLive(over)) return invalid(over.id, `${over.name} is archived.`);
  if (descendantsOf(state.threads, thread.id).some((each) => each.id === over.id)) {
    return invalid(over.id, `${over.name} is below ${thread.name}.`);
  }
  return { kind: "slot", slot: { parent: over.id, before: null } };
};

/**
 * What letting go over the row at `at` means, anywhere across the row: -1 is the line above the
 * list, and `rows.length` or more the space under the tree.
 */
export const dropOn = (
  state: FleetState,
  rows: ReadonlyArray<Row>,
  thread: FleetThread,
  at: number,
  mode: DragMode,
): Drop =>
  mode === "reorder" ? reorderAt(state, rows, thread, at) : reparentAt(state, rows, thread, at);

/** The Threads above one, nearest first, `id` itself included. */
const chainFrom = (state: FleetState, id: string | null): ReadonlyArray<FleetThread> => {
  const chain: Array<FleetThread> = [];
  for (let at = find(state, id); at && !chain.includes(at); at = find(state, at.parent)) {
    chain.push(at);
  }
  return chain;
};

/**
 * What moving the Thread into the slot does, or why it can't, read from the fleet as it is now: the
 * slot may have been found in an older one.
 */
export const planMove = (
  state: FleetState,
  threadId: string,
  slot: Slot,
): MovePlan | { readonly problem: string } => {
  const thread = find(state, threadId);
  if (!isLive(thread)) return { problem: "The Thread is no longer live." };
  const parent = find(state, slot.parent);
  if (slot.parent !== null) {
    if (!isLive(parent)) return { problem: "Its new parent is no longer live." };
    if (parent.project !== thread.project)
      return { problem: `${thread.name} can't leave ${projectHeading(thread.project)}.` };
    if (chainFrom(state, parent.id).some((each) => each.id === thread.id))
      return { problem: `${parent.name} is at or below ${thread.name}.` };
  }
  const before = find(state, slot.before);
  if (slot.before !== null) {
    if (!isLive(before) || before.parent !== slot.parent || before.project !== thread.project)
      return { problem: "The place it was to go is no longer there." };
  }
  const was = chainFrom(state, thread.parent);
  const next = chainFrom(state, slot.parent);
  const names = (threads: ReadonlyArray<FleetThread>) => threads.map((each) => each.name);
  return {
    name: thread.name,
    project: thread.project,
    below: descendantsOf(state.threads, thread.id).filter(isLive).length,
    from: thread.parent === null ? null : (find(state, thread.parent)?.name ?? thread.parent),
    to: parent?.name ?? null,
    before: before?.name ?? null,
    gained: names(next.filter((each) => !was.includes(each))),
    lost: names(was.filter((each) => !next.includes(each))),
    kept: names(was.filter((each) => next.includes(each))),
  };
};

/** What the Daemon is asked for, against the tree as it is now. */
export const moveRequest = (state: FleetState, thread: FleetThread, slot: Slot): MoveRequest => {
  const moves = slot.parent !== thread.parent;
  const last = siblingsAt(state, thread, slot.parent).at(-1);
  const place: ThreadPlace | undefined =
    slot.before !== null
      ? { side: "before", sibling: slot.before }
      : // A move with no place goes last.
        moves || last === undefined
        ? undefined
        : { side: "after", sibling: last.id };
  return {
    ...(moves ? { parent: slot.parent } : {}),
    ...(place === undefined ? {} : { place }),
    expectedParent: thread.parent,
  };
};

/** What the status line says a drop would do. */
export const describeDrop = (state: FleetState, thread: FleetThread, drop: Drop): string => {
  const leave = `Leave ${thread.name} where it is`;
  if (drop.kind === "none") return leave;
  if (drop.kind === "invalid") return `Can't drop here: ${drop.reason}`;
  const { slot } = drop;
  if (sameSlot(slot, slotOf(state, thread))) return leave;
  const before = find(state, slot.before);
  const where = before === undefined ? "last" : `before ${before.name}`;
  if (slot.parent === thread.parent) return `Place ${thread.name} ${where}`;
  const parent = find(state, slot.parent);
  return parent === undefined
    ? `Move ${thread.name} to the project root, ${where}…`
    : `Move ${thread.name} inside ${parent.name}, ${where}…`;
};

/** What the tree marks while a Thread moves. */
export interface MoveMarks {
  /** The Thread and those below it, which go along. */
  readonly moving: ReadonlySet<string>;
  readonly thread: string;
  /** The parent it would have. */
  readonly parent: string | null;
  /** The key of the project heading a reparent to the root highlights. */
  readonly heading: string | null;
  /** The insertion line is above this row, across the list. Null: none. */
  readonly line: { readonly above: number } | null;
  /** The key of the row that can't take it. */
  readonly invalid: string | null;
}

/**
 * The marks of a drop. A reparent highlights the row it goes inside, or its project's heading,
 * instead of a line: inside it, last, is the one place it means.
 */
export const marksOf = (
  state: FleetState,
  rows: ReadonlyArray<Row>,
  thread: FleetThread,
  drop: Drop,
  mode: DragMode = "reorder",
): MoveMarks => {
  const marks = placeMarks(state, rows, thread, drop);
  if (mode !== "reparent" || drop.kind !== "slot") return marks;
  const { parent } = drop.slot;
  if (parent !== null) return rowOf(rows, parent) === -1 ? marks : { ...marks, parent, line: null };
  const heading = `project:${thread.project}`;
  return rows.some((row) => row.kind === "project" && row.project === thread.project)
    ? { ...marks, heading, line: null }
    : marks;
};

const placeMarks = (
  state: FleetState,
  rows: ReadonlyArray<Row>,
  thread: FleetThread,
  drop: Drop,
): MoveMarks => {
  const marks: MoveMarks = {
    moving: new Set([thread.id, ...descendantsOf(state.threads, thread.id).map(({ id }) => id)]),
    thread: thread.id,
    parent: null,
    heading: null,
    line: null,
    invalid: drop.kind === "invalid" ? drop.key : null,
  };
  if (drop.kind !== "slot" || sameSlot(drop.slot, slotOf(state, thread))) return marks;
  const { parent, before } = drop.slot;
  if (before !== null) {
    const above = rowOf(rows, before);
    const row = rows[above];
    return {
      ...marks,
      parent,
      line: row?.kind === "thread" ? { above } : null,
    };
  }
  // Last means after the last live sibling: an archived one below it keeps its place after it.
  const lastLive = siblingsAt(state, thread, parent).at(-1);
  const lastAt = lastLive === undefined ? -1 : rowOf(rows, lastLive.id);
  const lastRow = rows[lastAt];
  if (lastRow?.kind === "thread") {
    return { ...marks, parent, line: { above: endOf(rows, lastAt) } };
  }
  if (parent === null) {
    const last = rows.findLastIndex(
      (row) => row.kind === "thread" && row.thread.project === thread.project,
    );
    return { ...marks, line: last === -1 ? null : { above: last + 1 } };
  }
  const at = rowOf(rows, parent);
  const row = rows[at];
  if (row?.kind !== "thread") return { ...marks, parent };
  const end = endOf(rows, at);
  // With no child in sight there is nothing to draw a line under: the parent's mark says it all.
  return { ...marks, parent, line: end === at + 1 ? null : { above: end } };
};
