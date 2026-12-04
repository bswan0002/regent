/**
 * What `regent tui` holds of the fleet, and the tree it shows: pure functions over the `fleet`
 * stream's events, so they are tested without a terminal.
 *
 * The tree follows #44: one tree per Project, each Child indented under its Parent. A Child whose
 * Parent is not shown (archived and hidden, or in another Project) is a root. Deviation from
 * t3code, which hides subagent Threads from its sidebar and badges their parent
 * (`isListedThreadLineage` in `packages/contracts`, commit 73c1866): the tree is the user's only
 * overview of the fleet, so every Thread gets a row.
 */
import type { AttentionItemView } from "../attention/attention.ts";
import type { FleetEvent } from "../fleet/fleetStream.ts";
import type { ThreadView } from "../threads/operations.ts";

export type FleetThread = ThreadView;

export interface FleetState {
  /** False until the first snapshot arrives. */
  readonly loaded: boolean;
  /** In fleet order: by Project, then by creation. */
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
        // A stable sort: an added Thread created at the same instant keeps the Daemon's order.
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
  readonly threads: number;
  readonly collapsed: boolean;
}

export type Row = ProjectRow | ThreadRow;

export interface TreeView {
  /** Thread ids whose subtrees are hidden. */
  readonly collapsed: ReadonlySet<string>;
  /** Projects whose Threads are hidden. */
  readonly collapsedProjects: ReadonlySet<string>;
  /** The one Project shown, or null for all. */
  readonly project: string | null;
}

/** The Projects the fleet has Threads in, in order. */
const projectsOf = (state: FleetState): ReadonlyArray<string> => [
  ...new Set(state.threads.map((thread) => thread.project)),
];

/**
 * The fleet as one Project, or with null every Project, shows it. An Attention item that concerns
 * no Thread belongs to no Project.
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

/** The ids of a Thread's open `attach-failed` items: its Layout's failures. */
export const attachFailures = (state: FleetState, threadId: string): ReadonlyArray<string> =>
  state.attention
    .filter((item) => item.kind === "attach-failed" && item.threadId === threadId)
    .map((item) => item.id);

/** The rows shown: a heading per Project, then its Threads depth first. */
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
    const collapsedProject = view.collapsedProjects.has(project);
    rows.push({ kind: "project", project, threads: threads.length, collapsed: collapsedProject });
    if (collapsedProject) continue;
    const visit = (thread: FleetThread, depth: number) => {
      const own = children.get(thread.id) ?? [];
      const collapsed = view.collapsed.has(thread.id);
      rows.push({ kind: "thread", thread, depth, children: own.length, collapsed });
      if (!collapsed) for (const child of own) visit(child, depth + 1);
    };
    for (const root of roots) visit(root, 0);
  }
  return rows;
};
