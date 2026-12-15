/**
 * What `regent tui` holds of the fleet, and the tree it shows: pure functions over the `fleet`
 * stream's events, so they are tested without a terminal.
 *
 * The tree follows #44: one tree per project, each child indented under its parent. A child whose
 * parent is not shown (archived and hidden, or in another project) is a root. Deviation from
 * t3code, which hides subagent Threads from its sidebar and badges their parent
 * (`isListedThreadLineage` in `packages/contracts`, commit 73c1866): the tree is the user's only
 * overview of the fleet, so every live Thread gets a row.
 */
import type { AttentionItemView } from "../attention/attention.ts";
import type { FleetEvent } from "../fleet/fleetStream.ts";
import type { ThreadView } from "../threads/operations.ts";

export type FleetThread = ThreadView;

export interface FleetState {
  /** False until the first snapshot arrives. */
  readonly loaded: boolean;
  /** In fleet order: by project, then by position. */
  readonly threads: ReadonlyArray<FleetThread>;
  readonly attention: ReadonlyArray<AttentionItemView>;
}

export const emptyFleet: FleetState = { loaded: false, threads: [], attention: [] };

const compared = <T>(a: T, b: T) => (a < b ? -1 : a > b ? 1 : 0);

const byFleetOrder = (a: FleetThread, b: FleetThread) =>
  compared(a.project, b.project) ||
  (a.position === undefined || b.position === undefined
    ? compared(a.createdAt, b.createdAt)
    : a.position - b.position);

export const applyFleetEvent = (state: FleetState, event: FleetEvent<FleetThread>): FleetState => {
  switch (event.type) {
    case "snapshot":
      return { loaded: true, threads: event.threads, attention: event.attention };
    case "update": {
      const changed = new Map(event.threads.map((thread) => [thread.id, thread]));
      const removed = new Set(event.removed);
      const kept = state.threads
        .filter((thread) => !removed.has(thread.id))
        .map((thread) => changed.get(thread.id) ?? thread);
      const known = new Set(kept.map((thread) => thread.id));
      const added = event.threads.filter((thread) => !known.has(thread.id));
      return {
        loaded: state.loaded,
        // A stable sort: an added Thread created at the same instant keeps the daemon's order.
        threads: [...kept, ...added].sort(byFleetOrder),
        attention: event.attention ?? state.attention,
      };
    }
    case "dropped":
      // A snapshot follows the marker.
      return state;
  }
};

export interface ThreadRow {
  readonly kind: "thread";
  readonly thread: FleetThread;
  readonly depth: number;
  readonly children: number;
  readonly collapsed: boolean;
}

export interface ProjectRow {
  readonly kind: "project";
  readonly project: string;
  /** The Threads its heading counts: those `regent list` shows (#530), an archived one kept in sight (#53) too. */
  readonly threads: number;
  readonly collapsed: boolean;
}

export type Row = ProjectRow | ThreadRow;

export interface TreeView {
  /** Thread ids whose subtrees are hidden. */
  readonly collapsed: ReadonlySet<string>;
  /** Projects whose Threads are hidden. */
  readonly collapsedProjects: ReadonlySet<string>;
  /** The one project shown, or null for all. */
  readonly project: string | null;
}

/** The projects the fleet has Threads in, in order. */
const projectsOf = (state: FleetState): ReadonlyArray<string> => [
  ...new Set(state.threads.map((thread) => thread.project)),
];

/**
 * Its attach's status, or null while headless. An older Daemon that leaves `attach` out (#210)
 * shows only the mode, read as running.
 */
export const attachStatusOf = (
  thread: FleetThread,
): NonNullable<FleetThread["attach"]>["status"] | null =>
  thread.attach === undefined
    ? thread.mode === "attached"
      ? ("running" as const)
      : null
    : (thread.attach?.status ?? null);

/** The ids of a Thread's open `attach-failed` items: its layout's failures. */
export const attachFailures = (state: FleetState, threadId: string): ReadonlyArray<string> =>
  state.attention
    .filter((item) => item.kind === "attach-failed" && item.threadId === threadId)
    .map((item) => item.id);

/** A fold the tree hides rows behind: a collapsed Thread, or a project. */
type Fold =
  | { readonly kind: "thread"; readonly id: string }
  | { readonly kind: "project"; readonly project: string };

/** A row of the tree, with the closed folds it sits behind. */
interface Placed {
  readonly row: Row;
  readonly behind: ReadonlyArray<Fold>;
}

/**
 * The tree's rows, each with the closed folds it sits behind. With `everyRow`, the rows behind a
 * closed fold are placed too, so a Thread's place in tree order holds whether or not it is shown.
 */
const placeRows = (state: FleetState, view: TreeView, everyRow: boolean): ReadonlyArray<Placed> => {
  const placed: Array<Placed> = [];
  for (const project of projectsOf(state)) {
    if (view.project !== null && view.project !== project) continue;
    const threads = state.threads.filter((thread) => thread.project === project);
    const shown = new Set(threads.map((thread) => thread.id));
    const children = new Map<string, Array<FleetThread>>();
    const roots: Array<FleetThread> = [];
    for (const thread of threads) {
      if (thread.parent !== null && shown.has(thread.parent)) {
        children.set(thread.parent, [...(children.get(thread.parent) ?? []), thread]);
      } else {
        roots.push(thread);
      }
    }
    // One project shown has no heading: the header names it.
    const collapsedProject = view.project === null && view.collapsedProjects.has(project);
    if (view.project === null) {
      placed.push({
        row: {
          kind: "project",
          project,
          threads: threads.length,
          collapsed: collapsedProject,
        },
        behind: [],
      });
    }
    if (collapsedProject && !everyRow) continue;
    const visit = (thread: FleetThread, depth: number, behind: ReadonlyArray<Fold>) => {
      const own = children.get(thread.id) ?? [];
      const collapsed = view.collapsed.has(thread.id);
      placed.push({
        row: { kind: "thread", thread, depth, children: own.length, collapsed },
        behind,
      });
      if (collapsed && !everyRow) return;
      const inside = collapsed ? [...behind, { kind: "thread" as const, id: thread.id }] : behind;
      for (const child of own) visit(child, depth + 1, inside);
    };
    const outside: ReadonlyArray<Fold> = collapsedProject ? [{ kind: "project", project }] : [];
    for (const root of roots) visit(root, 0, outside);
  }
  return placed;
};

/**
 * The rows shown: a heading per project, unless one project is shown, then its Threads depth
 * first.
 */
export const treeRows = (state: FleetState, view: TreeView): ReadonlyArray<Row> =>
  placeRows(state, view, false).map((placed) => placed.row);

/**
 * Whether the user has yet to look at an open item (#869). A Message's stays new until it is read,
 * which resolves it. What an older Daemon sends has no `seenAt`, and reads as new.
 */
export const isNew = (item: AttentionItemView): boolean => item.seenAt == null;

/** The Threads with a new item, by id. */
export const withNewItems = (attention: ReadonlyArray<AttentionItemView>): ReadonlySet<string> =>
  new Set(
    attention.flatMap((item) => (item.threadId !== null && isNew(item) ? [item.threadId] : [])),
  );

/** Whether a Thread needs you: it has open attention items. */
export const needsYou = (thread: FleetThread): boolean => thread.attentionCount > 0;

/** The view with every fold open that hides a row behind `behind`. */
const opening = (view: TreeView, behind: ReadonlyArray<Fold>): TreeView => {
  if (behind.length === 0) return view;
  const collapsed = new Set(view.collapsed);
  const collapsedProjects = new Set(view.collapsedProjects);
  for (const fold of behind) {
    if (fold.kind === "thread") collapsed.delete(fold.id);
    else collapsedProjects.delete(fold.project);
  }
  return { ...view, collapsed, collapsedProjects };
};

/**
 * Where `n` (`by` 1) or `N` (-1) moves the selection: the next Thread that needs you after the one
 * with id `from` in tree order, wrapping around, and the view with the folds that hide it opened, as
 * fleet's `n` jumps to the next session that needs input. From no row, `n` starts at the top and
 * `N` at the bottom. Null when no Thread shown needs you.
 */
export const nextNeedingYou = (
  state: FleetState,
  view: TreeView,
  from: string | null,
  by: 1 | -1,
): { readonly key: string; readonly view: TreeView } | null => {
  const placed = placeRows(state, view, true);
  const at = placed.findIndex(({ row }) => row.kind === "thread" && row.thread.id === from);
  const start = at === -1 ? (by === 1 ? -1 : placed.length) : at;
  for (let step = 1; step <= placed.length; step++) {
    const { row, behind } = placed[(start + by * step + placed.length * 2) % placed.length]!;
    if (row.kind === "thread" && needsYou(row.thread)) {
      return { key: row.thread.id, view: opening(view, behind) };
    }
  }
  return null;
};
