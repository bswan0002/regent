/**
 * Where an attach stands, and what that permits (#604). The facts beside its status (shared or
 * not, asked from here or not, closing or not) are independent of it, so this module answers
 * questions about a snapshot instead of naming one value per combination. A leaf: the headless
 * and threads modules import from here, so it imports from neither.
 *
 * The attach row is the attach area's own (#610). Other modules hold a snapshot, ask it questions,
 * and read the plain facts they print or key by from `facts`; the lint rule
 * `regent/attach-table-in-attach-area` refuses SQL on the table, and the row's type, anywhere else.
 */
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type * as Statement from "effect/sql/Statement";
import { newEvent } from "../engine/Event.ts";
import type { HookPrincipal, NewEvent } from "../engine/Module.ts";
import {
  AttachClosing,
  attachEnded,
  attachViewOf,
  encodePrincipal,
  principalOf,
} from "./events.ts";
import { readThread, type ThreadRow } from "../threads/row.ts";
import type { HookAttach, RequestedBy } from "./operations.ts";

/**
 * An attach's row. One per Thread while it is being attached or is attached; detach deletes it.
 * Private to the attach area: other modules read `facts` and the questions below.
 */
export interface AttachmentRow {
  readonly thread_id: string;
  readonly attach_id: string;
  /**
   * `handoff`: the headless process is being stopped. `opening`: the layout is opening the TUI.
   * `running`: the attached-run wrapper started the TUI.
   */
  readonly status: "handoff" | "opening" | "running";
  /** The turn attach cut off, which the adapter continues once it connects. */
  readonly cut_turn_id: string | null;
  readonly continued: number;
  /** The Rex block the TUI runs in, once the wrapper reports it. */
  readonly block: string | null;
  /** The live adapter's connection id, while one is registered. */
  readonly adapter: string | null;
  readonly created_at: number;
  /**
   * 1: the TUI joins the running headless process (Codex, ADR-0012). The Thread stays headless
   * for delivery and its lease, so it has not taken the session from headless
   * (`takenFromHeadless`).
   */
  readonly shared: number;
  /**
   * 1: the attach waits, so no handoff has begun and the Thread stays headless: for its headless
   * start to make the session (#363), or for its workspace (#581). `awaitsStart` and
   * `awaitsWorkspace` tell the two apart. Until then it has not taken the session from headless.
   */
  readonly awaiting_session: number;
  /** A shared attach's endpoint, once the headless process serves it. */
  readonly endpoint: string | null;
  /** A shared attach's wrapper token hash, and its TUI's pid and start time. */
  readonly token_hash: string | null;
  readonly pid: number | null;
  readonly process_start: string | null;
  readonly requested_by: RequestedBy;
  /** The Rex block the attach was asked from. */
  readonly origin: string | null;
  readonly focus: number;
  /** 1: `regent attach --here` runs the TUI, so no layout opens. */
  readonly here: number;
  /** The hook that asked for the attach, as a JSON principal, so its depth carries on. */
  readonly hook: string | null;
  /** The named layout the attach asked for (`--layout`, #782), or null for the Thread's own. */
  readonly layout: string | null;
  /** Who asked `regent detach` to close the TUI, once one has. */
  readonly closing_by: RequestedBy | null;
  /** The hook that asked to close it, as a JSON principal. */
  readonly closing_hook: string | null;
  /**
   * Why the layout failed while the headless process was still being stopped (#501): the
   * handoff's end fails the attach with it.
   */
  readonly layout_failed: string | null;
  /** 1: the layout ran to its end, so its pane is open (#534). */
  readonly layout_opened: number;
  /**
   * 1: a layout command opened the pane of a focused attach, so regent shows the TUI's block in
   * each connected Rex app once the TUI starts (#783).
   */
  readonly show_in_apps: number;
  /**
   * The root the daemon launches the TUI from (#590), recorded when a wrapper claims the attach.
   * Null before then, and where a daemon from before #590 launched it.
   */
  readonly root: string | null;
}

export interface PhaseLease {
  readonly generation: string;
  readonly pid: number;
  readonly process_start: string;
  readonly token_hash: string | null;
}

export interface AttachSnapshot {
  readonly attachRow: AttachmentRow;
  readonly lease: PhaseLease | undefined;
  /** Null for a Thread with no workspace of its own. */
  readonly workspaceState: string | null;
}

export interface WatchedProcess {
  readonly pid: number;
  readonly processStart: string;
}

/**
 * What modules outside the attach area may read of the row: facts they print or key by, which
 * no phase rule depends on. `status` is the row's, which `regent show` prints beside `closingBy`.
 */
export interface AttachFacts {
  readonly threadId: string;
  readonly attachId: string;
  readonly status: AttachmentRow["status"];
  readonly block: string | null;
  readonly requestedBy: RequestedBy;
  readonly origin: string | null;
  readonly createdAt: number;
  readonly closingBy: RequestedBy | null;
}

export const facts = ({ attachRow: attach }: AttachSnapshot): AttachFacts => ({
  threadId: attach.thread_id,
  attachId: attach.attach_id,
  status: attach.status,
  block: attach.block,
  requestedBy: attach.requested_by,
  origin: attach.origin,
  createdAt: attach.created_at,
  closingBy: attach.closing_by,
});

/** The attach as a mode hook is told of it (`attach.running`, `regent hooks test`). */
export const hookView = (s: AttachSnapshot): HookAttach => attachViewOf(s.attachRow);

/** The hook that asked for the attach, so a hook it runs carries on its depth. */
export const askedByHook = (s: AttachSnapshot): HookPrincipal | undefined =>
  principalOf(s.attachRow.hook);

/**
 * Whether a TUI's adapter registered its connection. The row keeps it until the adapter leaves or
 * the attach ends, so after a daemon restart it names a connection that is gone.
 */
export const adapterRegistered = (s: AttachSnapshot): boolean => s.attachRow.adapter !== null;

/** Whether a Thread's workspace is being made, or made again (#581, #566). */
export const workspaceBeingMade = (workspaceState: string | null): boolean =>
  workspaceState === "creating";

/** Whether the attach waits, for its workspace or its headless start: no handoff has begun. */
export const waits = (s: AttachSnapshot): boolean => s.attachRow.awaiting_session === 1;

/** Whether the attach waits for its Thread's workspace to be made, with no pane yet (#581). */
export const awaitsWorkspace = (s: AttachSnapshot): boolean =>
  waits(s) && workspaceBeingMade(s.workspaceState);

/**
 * Whether the attach waits for its Thread's headless start to make the session (#363), or, its
 * workspace made, for the effect that resumes it (#581).
 */
export const awaitsStart = (s: AttachSnapshot): boolean =>
  waits(s) && !workspaceBeingMade(s.workspaceState);

/**
 * Whether the attach has taken the session from headless: from its handoff's start, deliveries
 * and interrupts go to the TUI, and no headless process may start. A shared attach (Codex,
 * ADR-0012) leaves the Thread headless, and so does one that waits (#363, #581).
 */
export const takenFromHeadless = (s: AttachSnapshot): boolean =>
  s.attachRow.shared === 0 && !waits(s);

/**
 * Whether the inbox holds Messages for a TUI with no live adapter yet: the attach took the session,
 * and its TUI has not started or its adapter has not registered. The adapter's registration
 * delivers them.
 */
export const holdsForTui = (s: AttachSnapshot): boolean =>
  takenFromHeadless(s) && (!tuiStarted(s) || !adapterRegistered(s));

/** Whether the attach's TUI has started (`attach.started`), shared or not. */
export const tuiStarted = (s: AttachSnapshot): boolean => s.attachRow.status === "running";

/**
 * Whether a TUI that took the session has started, so the deliveries sent to it are checked
 * against its transcript (#560, #633).
 */
export const attachedTuiRuns = (s: AttachSnapshot): boolean =>
  takenFromHeadless(s) && tuiStarted(s);

/** Whether the TUI has been asked to close: by `regent detach`, or by a closed block (#495). */
export const closing = (s: AttachSnapshot): boolean => s.attachRow.closing_by !== null;

/**
 * Whether a wrapper has claimed the attach with its token (#521). A shared attach's row holds the
 * token; any other's lease does, once the attach holds it. Until the handoff, the lease is the
 * headless process's, which claims nothing.
 */
export const claimed = (s: AttachSnapshot): boolean =>
  s.attachRow.shared === 1 ? s.attachRow.token_hash !== null : leaseClaimed(s);

/** The Thread's lease, while this attach holds it. */
const heldLease = (s: AttachSnapshot): PhaseLease | undefined =>
  s.lease?.generation === s.attachRow.attach_id ? s.lease : undefined;

/** Whether this attach holds the lease, and a wrapper's token is on it. */
const leaseClaimed = (s: AttachSnapshot): boolean => (heldLease(s)?.token_hash ?? null) !== null;

/**
 * Whether a wrapper may claim the attach now: the handoff is over, and a shared attach's process
 * serves it. A claim by a second wrapper is refused when it comes, not here.
 */
export const claimable = (s: AttachSnapshot): boolean =>
  s.attachRow.status !== "handoff" && (s.attachRow.shared === 0 || s.attachRow.endpoint !== null);

/**
 * Whether the attach's pane is open (#534): its layout ran, `--here` runs its TUI, or a wrapper
 * claimed it or started its TUI. A layout failure is the caller's to check first.
 */
export const opened = (s: AttachSnapshot): boolean =>
  s.attachRow.layout_opened === 1 ||
  s.attachRow.here === 1 ||
  s.attachRow.status === "running" ||
  claimed(s);

/**
 * Whether the attach's TUI may run, so `regent upgrade` keeps the build it loads its adapter from
 * (#590): its TUI started, or a wrapper claimed it (#521), whose report of the start can be lost,
 * or the daemon recorded the root it launches the TUI from.
 */
export const mayRunTui = (s: AttachSnapshot): boolean =>
  s.attachRow.root !== null || s.attachRow.status === "running" || claimed(s);

/**
 * The status `regent list` and the fleet's runtime view print. `regent show` prints the row's
 * status and who asked to close it instead.
 */
export type ShownStatus = AttachmentRow["status"] | "closing";

export const shownStatus = (s: AttachSnapshot): ShownStatus =>
  closing(s) ? "closing" : s.attachRow.status;

/**
 * Whether a daemon's recovery starts a watch for the attach: its TUI runs, or a wrapper claimed it
 * (#521) and may still be starting its TUI. A shared attach a wrapper claimed is watched too
 * (#646), though headless recovery ends every shared attach on a restart before the watch starts.
 */
export const watchedAfterRestart = (s: AttachSnapshot): boolean =>
  s.attachRow.status === "running" || (s.attachRow.status === "opening" && claimed(s));

/**
 * The process the attach watch follows: the lease's holder, which is the wrapper until its TUI
 * runs and the TUI after; a shared attach's TUI, which its row records. None during the handoff,
 * when the lease is still the headless process's.
 */
export const watchedProcess = (s: AttachSnapshot): WatchedProcess | undefined => {
  if (s.attachRow.status === "handoff") return undefined;
  if (s.attachRow.shared === 1) {
    return s.attachRow.pid === null || s.attachRow.process_start === null
      ? undefined
      : { pid: s.attachRow.pid, processStart: s.attachRow.process_start };
  }
  const lease = heldLease(s);
  return lease === undefined ? undefined : { pid: lease.pid, processStart: lease.process_start };
};

/**
 * Whether a closed Rex block closes the TUI (#495): one that runs, and has not been asked to
 * close already.
 */
export const closesWithBlock = (s: AttachSnapshot): boolean => tuiStarted(s) && !closing(s);

/**
 * Whether a yield that has not stopped the turn yet stands down when the attach is called off
 * (#501): a handoff under way whose layout's wrapper has joined.
 */
export const standsDown = (s: AttachSnapshot): boolean =>
  s.attachRow.status === "handoff" && !waits(s) && s.attachRow.here === 1;

/** Who asks for an attach to end: `regent detach`'s caller, or an archive's. */
export interface Asker {
  readonly requestedBy: RequestedBy;
  readonly hook?: HookPrincipal | undefined;
}

/** The event that ends the attach now, as closed by `asker` unless someone asked first. */
const endedNow = (attach: AttachmentRow, asker: Asker | undefined, detail: string): NewEvent =>
  attachEnded(
    asker === undefined
      ? attach
      : {
          ...attach,
          closing_by: attach.closing_by ?? asker.requestedBy,
          closing_hook:
            attach.closing_hook ?? (asker.hook === undefined ? null : encodePrincipal(asker.hook)),
        },
    detail,
  );

/**
 * How an attach ends when someone asks (#608), and the events that plan it, for its decider to
 * stage. `closing`: the wrapper is asked to close the TUI, and its exit ends the attach; no events
 * when it was asked already (ADR-0015). `ended`: there is nothing to close, so it ends now.
 */
export type Ending =
  | { readonly ending: "closing"; readonly events: ReadonlyArray<NewEvent> }
  | { readonly ending: "ended"; readonly events: ReadonlyArray<NewEvent> };

/**
 * The one way to end an attach, asked by `asker`: `regent detach`, or an archive (#513). One that
 * waits for its workspace has no pane yet, so it ends now (#581), reading as closed by `asker` as a
 * closed TUI's end does, with `detail` as its end's reason. Any other's wrapper is asked to close
 * the TUI.
 */
export const end = (s: AttachSnapshot, asker: Asker, detail: string): Ending =>
  awaitsWorkspace(s)
    ? { ending: "ended", events: [endedNow(s.attachRow, asker, detail)] }
    : {
        ending: "closing",
        events: closing(s)
          ? []
          : [
              newEvent(AttachClosing, {
                requestedBy: asker.requestedBy,
                ...(asker.hook === undefined ? {} : { hook: asker.hook }),
              }),
            ],
      };

/** Whether the attach's TUI joins the Thread's headless process (Codex, ADR-0012). */
export const sharesHeadless = (s: AttachSnapshot): boolean => s.attachRow.shared === 1;

/**
 * What the headless process's exit ends (#60): a TUI that shared it lost it, so its attach ends
 * now, waiting or not. A later process serves no TUI.
 */
export const headlessExited = (s: AttachSnapshot, detail: string): ReadonlyArray<NewEvent> =>
  sharesHeadless(s)
    ? [endedNow(s.attachRow, undefined, `the headless process the TUI shared exited (${detail})`)]
    : [];

/**
 * Whether the attach holds the lease for its TUI: it took the session from headless and its
 * handoff is over, so the lease's holder is a wrapper that may be starting its TUI (#521), or that
 * TUI. `mayRunTui` is `regent upgrade`'s question, not this one.
 */
export const leaseHeldForTui = (s: AttachSnapshot): boolean =>
  takenFromHeadless(s) && s.attachRow.status !== "handoff";

/**
 * What a daemon restart does to an attach (#13), given whether its lease's holder still runs: it
 * waits on for its workspace (#581), ends now (`events`), stays with its live wrapper or TUI
 * (#521), or detaches as a TUI that is gone does, for the reason `detail` gives.
 */
export type AfterRestart =
  | { readonly outcome: "waits" }
  | { readonly outcome: "ended"; readonly events: ReadonlyArray<NewEvent> }
  | { readonly outcome: "stays" }
  | { readonly outcome: "detaches"; readonly detail: string };

export const afterRestart = (s: AttachSnapshot, holderAlive: boolean): AfterRestart => {
  if (awaitsWorkspace(s)) return { outcome: "waits" };
  // It does not survive: it shared the lost headless process (Codex, #60), it still waited for a
  // headless start (#363), or its handoff had not stopped the headless process.
  const ended = (detail: string): AfterRestart => ({
    outcome: "ended",
    events: [endedNow(s.attachRow, undefined, detail)],
  });
  // A Codex TUI that runs on cannot rejoin: the next app-server listens on a socket of its own.
  // Its wrapper hears the attach is over and closes it (#737).
  if (sharesHeadless(s)) return ended("the daemon ended, and the headless process the TUI shared");
  if (awaitsStart(s)) return ended("the daemon stopped before the headless start made a session");
  if (!leaseHeldForTui(s)) return ended("the daemon stopped first");
  if (holderAlive) return { outcome: "stays" };
  return {
    outcome: "detaches",
    detail:
      s.attachRow.status === "running"
        ? "the TUI exited while the daemon was down"
        : "the daemon stopped before the TUI started",
  };
};

interface SnapshotRow extends AttachmentRow {
  readonly workspace_state: string | null;
  readonly lease_generation: string | null;
  readonly lease_pid: number | null;
  readonly lease_process_start: string | null;
  readonly lease_token_hash: string | null;
}

const snapshotOf = ({
  workspace_state,
  lease_generation,
  lease_pid,
  lease_process_start,
  lease_token_hash,
  ...attachRow
}: SnapshotRow): AttachSnapshot => ({
  attachRow,
  lease:
    lease_generation === null
      ? undefined
      : {
          generation: lease_generation,
          pid: lease_pid!,
          process_start: lease_process_start!,
          token_hash: lease_token_hash,
        },
  workspaceState: workspace_state,
});

/** The loader: an attach's row, its Thread's lease and its workspace state, read together. */
export interface AttachPhases {
  /** The Thread's attach, shared or not, waiting or not. */
  readonly snapshot: (threadId: string) => Effect.Effect<AttachSnapshot | undefined, SqlError>;
  /** The Thread's attach while it is the one `attachId` names. */
  readonly snapshotById: (
    threadId: string,
    attachId: string,
  ) => Effect.Effect<AttachSnapshot | undefined, SqlError>;
  /** Whether the Thread has an attach and `question` holds for it. */
  readonly is: (
    threadId: string,
    question: (s: AttachSnapshot) => boolean,
  ) => Effect.Effect<boolean, SqlError>;
  /** Every attach. A row exists only while an attach is in progress, so these are few. */
  readonly snapshots: Effect.Effect<ReadonlyArray<AttachSnapshot>, SqlError>;
  /** Whether the Thread's workspace is being made, so an attach asked now would wait for it. */
  readonly workspaceMaking: (threadId: string) => Effect.Effect<boolean, SqlError>;
  /** The names of a project's Threads that have an attach, in any phase, by name. */
  readonly attachedIn: (project: string) => Effect.Effect<ReadonlyArray<string>, SqlError>;
}

export const make = (sql: SqlClient.SqlClient): AttachPhases => {
  const select = (where: Statement.Fragment) => sql<SnapshotRow>`
    SELECT a.*, t.workspace_state,
      l.generation AS lease_generation, l.pid AS lease_pid,
      l.process_start AS lease_process_start, l.token_hash AS lease_token_hash
    FROM attachments a
    LEFT JOIN threads t ON t.thread_id = a.thread_id
    LEFT JOIN leases l ON l.thread_id = a.thread_id
    WHERE ${where}
  `;

  const snapshot = (threadId: string) =>
    select(sql`a.thread_id = ${threadId}`).pipe(
      Effect.map((rows) => (rows[0] === undefined ? undefined : snapshotOf(rows[0]))),
    );

  const snapshotById = (threadId: string, attachId: string) =>
    snapshot(threadId).pipe(
      Effect.map((s) => (s?.attachRow.attach_id === attachId ? s : undefined)),
    );

  const is = (threadId: string, question: (s: AttachSnapshot) => boolean) =>
    snapshot(threadId).pipe(Effect.map((s) => s !== undefined && question(s)));

  const snapshots = select(sql`1 = 1`).pipe(Effect.map((rows) => rows.map(snapshotOf)));

  const workspaceMaking = (threadId: string) =>
    readThread(sql, threadId).pipe(
      Effect.map((thread) => workspaceBeingMade(thread?.workspace_state ?? null)),
    );

  const attachedIn = (project: string) =>
    sql<Pick<ThreadRow, "name">>`
      SELECT t.name FROM attachments a JOIN threads t ON t.thread_id = a.thread_id
      WHERE t.project = ${project} ORDER BY t.name
    `.pipe(Effect.map((rows) => rows.map((row) => row.name)));

  return { snapshot, snapshotById, is, snapshots, workspaceMaking, attachedIn };
};
