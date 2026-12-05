/**
 * The fleet's scope (#686): what state a Thread's view is in, and which part of the fleet a client
 * shows. A leaf that imports only types, so the CLI, the TUI, the agent tools and the verbs can all
 * import it.
 *
 * The four predicates have the names and the meaning of the Thread row's (`../threads/row.ts`,
 * #612), read from a view's archived and settled times instead of a row's two columns. One table
 * test runs every case through both, so they cannot drift.
 *
 * Prior art: t3code's clients each select from the shell stream with one shared predicate
 * (`isListedThreadLineage`, `packages/contracts/src/orchestrationV2.ts:247-250`, commit 73c1866).
 * regent follows it: the Daemon's fleet holds what may be shown, and this module picks what is.
 */
import type { AttentionItemView } from "../attention/attention.ts";
import type { ThreadView } from "../threads/operations.ts";

type ArchivedTime = Pick<ThreadView, "archivedAt">;
/** A view from an older Daemon has no settled time (#210), and reads as not settled. */
type Times = Pick<ThreadView, "archivedAt" | "settledAt">;

/** "Unknown or archived" is `!isLive`. */
export const isLive = <T extends ArchivedTime>(
  thread: T | undefined,
): thread is T & { readonly archivedAt: null } =>
  thread !== undefined && thread.archivedAt === null;

export const isArchived = <T extends ArchivedTime>(
  thread: T | undefined,
): thread is T & { readonly archivedAt: string } =>
  thread !== undefined && thread.archivedAt !== null;

/** An archived Thread keeps its settled time, and is not settled. */
export const isSettled = <T extends Times>(
  thread: T | undefined,
): thread is T & { readonly archivedAt: null; readonly settledAt: string } =>
  isLive(thread) && thread.settledAt != null;

export const isInPlay = <T extends Times>(
  thread: T | undefined,
): thread is T & { readonly archivedAt: null; readonly settledAt?: null } =>
  isLive(thread) && thread.settledAt == null;

/** What the walk and the scope read of a Thread's view. */
export type ScopedThread = Pick<ThreadView, "id" | "project" | "parent"> & Times;

/** The Threads of `threads` below `ancestor`, at any depth, in `threads`' order, itself left out. */
export const descendantsOf = <T extends Pick<ThreadView, "id" | "parent">>(
  threads: ReadonlyArray<T>,
  ancestor: string,
): ReadonlyArray<T> => {
  const below = new Set([ancestor]);
  // Each pass takes the children of those found; a fleet is small.
  for (let size = 0; size !== below.size;) {
    size = below.size;
    for (const thread of threads) {
      if (thread.parent !== null && below.has(thread.parent)) below.add(thread.id);
    }
  }
  return threads.filter((thread) => thread.id !== ancestor && below.has(thread.id));
};

/** Where a client looks: every project, one project, or one Thread's descendants at any depth. */
export type Where =
  | { readonly kind: "every-project" }
  | { readonly kind: "project"; readonly project: string }
  | { readonly kind: "descendants"; readonly of: string };

export interface Scope {
  readonly where: Where;
  /** Whether settled Threads are shown. Archived ones are shown as the fleet holds them. */
  readonly settled: boolean;
}

export const everyProject: Where = { kind: "every-project" };

/** One project's Threads, or with null every project's. */
export const projectWhere = (project: string | null): Where =>
  project === null ? everyProject : { kind: "project", project };

export interface Scoped<T, I> {
  /** The Threads in scope, in fleet order. */
  readonly threads: ReadonlyArray<T>;
  /** The open items whose Thread is among `threads`. */
  readonly attention: ReadonlyArray<I>;
  /** How many settled Threads in `where` were left out because `settled` is off. */
  readonly settledHidden: number;
}

/**
 * The part of the fleet a scope shows. An item follows its Thread by id. An item that concerns no
 * Thread of the fleet is in scope only for every project.
 */
export const scopeFleet = <T extends ScopedThread, I extends Pick<AttentionItemView, "threadId">>(
  fleet: { readonly threads: ReadonlyArray<T>; readonly attention: ReadonlyArray<I> },
  scope: Scope,
): Scoped<T, I> => {
  const { where } = scope;
  const there =
    where.kind === "every-project"
      ? fleet.threads
      : where.kind === "project"
        ? fleet.threads.filter((thread) => thread.project === where.project)
        : descendantsOf(fleet.threads, where.of);
  const threads = scope.settled ? there : there.filter((thread) => !isSettled(thread));
  const kept = new Set(threads.map((thread) => thread.id));
  const known = new Set(fleet.threads.map((thread) => thread.id));
  const attention = fleet.attention.filter((item) =>
    item.threadId !== null && known.has(item.threadId)
      ? kept.has(item.threadId)
      : where.kind === "every-project",
  );
  return { threads, attention, settledHidden: there.length - threads.length };
};
