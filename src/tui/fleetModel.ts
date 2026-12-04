/**
 * What `regent tui` holds of the fleet, and the tree it shows: pure functions over the `fleet`
 * stream's events, so they are tested without a terminal.
 *
 * The tree follows #44: one tree per project, each child indented under its parent. A child whose
 * parent is not shown (archived and hidden, or in another project) is a root. Deviation from
 * t3code, which hides subagent Threads from its sidebar and badges their parent
 * (`isListedThreadLineage` in `packages/contracts`, commit 73c1866): the tree is the user's only
 * overview of the fleet, so every live Thread gets a row.
 *
 * Settled Threads fold (#514), as t3code's Settled shelf shelves them
 * (`packages/client-runtime/src/state/olderSettledThreads.ts:25-26`), adapted to the tree: a
 * parent's settled children into one `N settled` line under it, and a project's settled roots into
 * one `settled · N` group at its bottom. Both are collapsed until expanded.
 */
import type { AttentionItemView } from "../attention/attention.ts";
import type { FleetEvent } from "../fleet/fleetStream.ts";
import { hiddenAsSettled, type ThreadView } from "../threads/operations.ts";

export type FleetThread = ThreadView;

export interface FleetState {
  /** False until the first snapshot arrives. */
  readonly loaded: boolean;
  /** In fleet order: by project, then by creation. */
  readonly threads: ReadonlyArray<FleetThread>;
  readonly attention: ReadonlyArray<AttentionItemView>;
}

export const emptyFleet: FleetState = { loaded: false, threads: [], attention: [] };

const byFleetOrder = (a: FleetThread, b: FleetThread) =>
  a.project === b.project
    ? a.createdAt < b.createdAt
      ? -1
      : a.createdAt > b.createdAt
        ? 1
        : 0
    : a.project < b.project
      ? -1
      : 1;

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
  /**
   * The Threads its heading counts: those `regent list` shows (#530), so settled ones are left
   * out, though their fold lines count them, and an archived one kept in sight (#53) is counted.
   */
  readonly threads: number;
  readonly collapsed: boolean;
}

/**
 * Settled Threads folded into one line (#514): a live parent's settled children, `▸ N settled`,
 * or, with no parent, the project's settled roots, `settled · N`. Collapsed until expanded.
 */
export interface SettledRow {
  readonly kind: "settled";
  /** Its key in `TreeView.expandedSettled`, from `settledKeyOf`. */
  readonly key: string;
  readonly project: string;
  /** The Thread whose settled children it folds, or null for the project's settled roots. */
  readonly parent: string | null;
  readonly depth: number;
  readonly count: number;
  readonly collapsed: boolean;
}

export type Row = ProjectRow | ThreadRow | SettledRow;

export interface TreeView {
  /** Thread ids whose subtrees are hidden. */
  readonly collapsed: ReadonlySet<string>;
  /** Projects whose Threads are hidden. */
  readonly collapsedProjects: ReadonlySet<string>;
  /** The settled lines expanded, by `settledKeyOf`; every other one is collapsed. */
  readonly expandedSettled: ReadonlySet<string>;
  /** The one project shown, or null for all. */
  readonly project: string | null;
}

/** The key of the line that folds a parent's settled children, or with null a project's roots. */
export const settledKeyOf = (project: string, parent: string | null) =>
  parent === null ? `settled:${project}` : `settled:${project}/${parent}`;

/** What selection follows across renders: a Thread's id, or a settled line's key. */
export const rowKey = (row: ThreadRow | SettledRow) =>
  row.kind === "thread" ? row.thread.id : row.key;

/** The projects the fleet has Threads in, in order. */
const projectsOf = (state: FleetState): ReadonlyArray<string> => [
  ...new Set(state.threads.map((thread) => thread.project)),
];

/**
 * The fleet as one project, or with null every project, shows it. An attention item that concerns
 * no Thread belongs to no project.
 */
export const fleetIn = (state: FleetState, project: string | null): FleetState =>
  project === null
    ? state
    : {
        loaded: state.loaded,
        threads: state.threads.filter((thread) => thread.project === project),
        attention: state.attention.filter(
          (item) => item.thread?.startsWith(`${project}/`) === true,
        ),
      };

/**
 * Its attach's status, or null while headless. An older Daemon that leaves `attach` out (#210)
 * shows only the mode, read as running.
 */
export const attachStatusOf = (thread: FleetThread) =>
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

/**
 * The rows shown: a heading per project, unless one project is shown, then its Threads depth first. Settled Threads fold
 * (#514): a parent's settled children into one line after the rest, and the project's settled
 * roots into one group at its bottom. A settled Thread with a live descendant keeps its row, so
 * the tree holds.
 */
export const treeRows = (state: FleetState, view: TreeView): ReadonlyArray<Row> => {
  const rows: Array<Row> = [];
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
    // Whether a Thread keeps its own row: it is live, or a descendant is.
    const holds = new Map<string, boolean>();
    const holdsRow = (thread: FleetThread): boolean => {
      const known = holds.get(thread.id);
      if (known !== undefined) return known;
      const held =
        !hiddenAsSettled(thread) ||
        (children.get(thread.id) ?? []).some((child) => holdsRow(child));
      holds.set(thread.id, held);
      return held;
    };
    // One project shown has no heading: the header names it.
    const collapsedProject = view.project === null && view.collapsedProjects.has(project);
    if (view.project === null) {
      rows.push({
        kind: "project",
        project,
        threads: threads.filter((thread) => !hiddenAsSettled(thread)).length,
        collapsed: collapsedProject,
      });
    }
    if (collapsedProject) continue;
    /**
     * Siblings under `parent` (null for roots): those that hold a row, then the rest folded into
     * one line. Inside an expanded fold every Thread is settled, so its subtree shows whole
     * rather than folding again at each level.
     */
    const siblings = (
      parent: string | null,
      list: ReadonlyArray<FleetThread>,
      depth: number,
      folding: boolean,
    ) => {
      const folded = folding ? list.filter((thread) => !holdsRow(thread)) : [];
      for (const thread of list) if (!folded.includes(thread)) visit(thread, depth, folding);
      if (folded.length === 0) return;
      const key = settledKeyOf(project, parent);
      const collapsed = !view.expandedSettled.has(key);
      rows.push({ kind: "settled", key, project, parent, depth, count: folded.length, collapsed });
      if (!collapsed) for (const thread of folded) visit(thread, depth + 1, false);
    };
    const visit = (thread: FleetThread, depth: number, folding: boolean) => {
      const own = children.get(thread.id) ?? [];
      const collapsed = view.collapsed.has(thread.id);
      rows.push({ kind: "thread", thread, depth, children: own.length, collapsed });
      if (!collapsed) siblings(thread.id, own, depth + 1, folding);
    };
    siblings(null, roots, 0, true);
  }
  return rows;
};

/** Whether `s` may move the selection to the Thread: it is in play, neither settled nor archived. */
const inPlay = (thread: FleetThread) => thread.archivedAt === null && thread.settledAt == null;

/**
 * Where `s` moves the selection (#514): the next Thread in play after `threadId` in tree order,
 * wrapping around, or null when no other is shown. Planned before the settle, as t3code's
 * `planForwardNavigation` (`apps/web/src/components/Sidebar.tsx:1669-1690`, commit 73c1866), so
 * the Thread's own row leaving the tree cannot change it.
 */
export const nextUnsettled = (rows: ReadonlyArray<Row>, threadId: string): string | null => {
  const threadRows = rows.filter((row): row is ThreadRow => row.kind === "thread");
  const at = threadRows.findIndex((row) => row.thread.id === threadId);
  if (at === -1) return null;
  for (let step = 1; step < threadRows.length; step++) {
    const { thread } = threadRows[(at + step) % threadRows.length]!;
    if (inPlay(thread)) return thread.id;
  }
  return null;
};
