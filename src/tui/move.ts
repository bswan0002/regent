/**
 * Where a Thread can move in the Fleet's tree, shared by the drag and the keys. A row is one cell
 * high, so its name stands in for its middle (inside) and the rest of it for its edge (beside), as
 * ADR-0024 records.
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

/** What a drop on a row means: inside it on its name, and beside it on the rest of the row. */
export const dropOn = (
  state: FleetState,
  rows: ReadonlyArray<Row>,
  thread: FleetThread,
  at: number,
  onName: boolean,
): Drop => {
  const row = rows[at];
  // The space under the tree is the root of the Thread's own project.
  if (row === undefined) return { kind: "slot", slot: { parent: null, before: null } };
  const invalid = (key: string, reason: string): Drop => ({ kind: "invalid", key, reason });
  const elsewhere = `${thread.name} can't leave ${projectHeading(thread.project)}.`;
  if (row.kind === "project") {
    return row.project === thread.project
      ? { kind: "slot", slot: { parent: null, before: null } }
      : invalid(`project:${row.project}`, elsewhere);
  }
  const over = row.thread;
  if (over.id === thread.id) return NONE;
  if (over.project !== thread.project) return invalid(over.id, elsewhere);
  if (!isLive(over)) return invalid(over.id, `${over.name} is archived.`);
  if (descendantsOf(state.threads, thread.id).some((each) => each.id === over.id)) {
    return invalid(over.id, `${over.name} is below ${thread.name}.`);
  }
  if (onName) return { kind: "slot", slot: { parent: over.id, before: null } };
  const from = rows.findIndex((each) => each.kind === "thread" && each.thread.id === thread.id);
  return {
    kind: "slot",
    slot:
      at > from
        ? after(state, thread, over.parent, over.id)
        : { parent: over.parent, before: over.id },
  };
};

/**
 * What a drop on the line above the list's first row means: the place above that row, across the
 * whole line, so the top keeps a target as wide as the list beside the first row's name (#925).
 */
export const dropAbove = (
  state: FleetState,
  rows: ReadonlyArray<Row>,
  thread: FleetThread,
): Drop => {
  const row = rows[0];
  if (row?.kind !== "project") return dropOn(state, rows, thread, 0, false);
  // Above a project's heading: first at its root.
  if (row.project !== thread.project) return dropOn(state, rows, thread, 0, false);
  const first = siblingsAt(state, thread, null)[0];
  return { kind: "slot", slot: { parent: null, before: first?.id ?? null } };
};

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
  /** The insertion line is above this row, at this depth. Null: none. */
  readonly line: { readonly above: number; readonly depth: number } | null;
  /** The key of the row that can't take it. */
  readonly invalid: string | null;
}

/** The row after the last one shown below the row at `at`. */
const endOf = (rows: ReadonlyArray<Row>, at: number) => {
  const row = rows[at]!;
  const depth = row.kind === "project" ? -1 : row.depth;
  let end = at + 1;
  for (let next = rows[end]; next?.kind === "thread" && next.depth > depth; next = rows[end]) end++;
  return end;
};

export const marksOf = (
  state: FleetState,
  rows: ReadonlyArray<Row>,
  thread: FleetThread,
  drop: Drop,
): MoveMarks => {
  const marks: MoveMarks = {
    moving: new Set([thread.id, ...descendantsOf(state.threads, thread.id).map(({ id }) => id)]),
    thread: thread.id,
    parent: null,
    line: null,
    invalid: drop.kind === "invalid" ? drop.key : null,
  };
  if (drop.kind !== "slot" || sameSlot(drop.slot, slotOf(state, thread))) return marks;
  const { parent, before } = drop.slot;
  const rowOf = (id: string) =>
    rows.findIndex((row) => row.kind === "thread" && row.thread.id === id);
  if (before !== null) {
    const above = rowOf(before);
    const row = rows[above];
    return {
      ...marks,
      parent,
      line: row?.kind === "thread" ? { above, depth: row.depth } : null,
    };
  }
  // Last means after the last live sibling: an archived one below it keeps its place after it.
  const lastLive = siblingsAt(state, thread, parent).at(-1);
  const lastAt = lastLive === undefined ? -1 : rowOf(lastLive.id);
  const lastRow = rows[lastAt];
  if (lastRow?.kind === "thread") {
    return { ...marks, parent, line: { above: endOf(rows, lastAt), depth: lastRow.depth } };
  }
  if (parent === null) {
    const last = rows.findLastIndex(
      (row) => row.kind === "thread" && row.thread.project === thread.project,
    );
    return { ...marks, line: last === -1 ? null : { above: last + 1, depth: 0 } };
  }
  const at = rowOf(parent);
  const row = rows[at];
  if (row?.kind !== "thread") return { ...marks, parent };
  const end = endOf(rows, at);
  // With no child in sight there is nothing to draw a line under: the parent's mark says it all.
  return { ...marks, parent, line: end === at + 1 ? null : { above: end, depth: row.depth + 1 } };
};
