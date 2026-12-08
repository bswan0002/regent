/**
 * The attach phase (`src/attach/phase.ts`, #604). Each row is a snapshot, the questions it answers
 * yes to (every other answers no), and the process the watch follows; it names its rule's ticket.
 * Two more tables pin the one way to end an attach (#608) and what a daemon restart does to one.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Phase from "../src/attach/phase.ts";
import type { HookPrincipal, NewEvent } from "../src/engine/Module.ts";

const QUESTIONS = {
  waits: Phase.waits,
  awaitsStart: Phase.awaitsStart,
  awaitsWorkspace: Phase.awaitsWorkspace,
  closing: Phase.closing,
  claimed: Phase.claimed,
  claimable: Phase.claimable,
  opened: Phase.opened,
  watchedAfterRestart: Phase.watchedAfterRestart,
  closesWithBlock: Phase.closesWithBlock,
  standsDown: Phase.standsDown,
  mayRunTui: Phase.mayRunTui,
  takenFromHeadless: Phase.takenFromHeadless,
  holdsForTui: Phase.holdsForTui,
  tuiStarted: Phase.tuiStarted,
  attachedTuiRuns: Phase.attachedTuiRuns,
  leaseHeldForTui: Phase.leaseHeldForTui,
  sharesHeadless: Phase.sharesHeadless,
  adapterRegistered: Phase.adapterRegistered,
} satisfies Record<string, (s: Phase.AttachSnapshot) => boolean>;
type Question = keyof typeof QUESTIONS;

const ATTACH = "attach-1";

const row = (fields: Partial<Phase.AttachmentRow>): Phase.AttachmentRow => ({
  thread_id: "thread-1",
  attach_id: ATTACH,
  status: "handoff",
  cut_turn_id: null,
  continued: 0,
  block: null,
  adapter: null,
  created_at: 0,
  shared: 0,
  awaiting_session: 0,
  endpoint: null,
  token_hash: null,
  pid: null,
  process_start: null,
  requested_by: "human",
  origin: null,
  focus: 1,
  here: 0,
  hook: null,
  layout: null,
  closing_by: null,
  closing_hook: null,
  layout_failed: null,
  layout_opened: 0,
  show_in_apps: 0,
  root: null,
  ...fields,
});

/** The headless process's lease, with its launch token, as before a handoff. */
const headlessLease: Phase.PhaseLease = {
  generation: "headless-1",
  pid: 10,
  process_start: "headless-start",
  token_hash: "headless-token",
};
/** The lease an attach takes at its handoff's end: no process yet (pid 0). */
const handedOffLease: Phase.PhaseLease = {
  generation: ATTACH,
  pid: 0,
  process_start: "",
  token_hash: null,
};
/** The lease once a wrapper claims the attach (`attach.wrapper-ready`). */
const wrapperLease: Phase.PhaseLease = {
  generation: ATTACH,
  pid: 42,
  process_start: "wrapper-start",
  token_hash: "wrapper-token",
};
/** The lease once the TUI runs (`attach.started`). */
const tuiLease: Phase.PhaseLease = { ...wrapperLease, pid: 43, process_start: "tui-start" };

interface Row {
  readonly name: string;
  readonly snapshot: Phase.AttachSnapshot;
  readonly yes: ReadonlyArray<Question>;
  readonly watches?: Phase.WatchedProcess;
}

const snap = (
  attach: Partial<Phase.AttachmentRow>,
  lease: Phase.PhaseLease | undefined,
  workspaceState: string | null = "ready",
): Phase.AttachSnapshot => ({ attachRow: row(attach), lease, workspaceState });

const ROWS: ReadonlyArray<Row> = [
  {
    name: "#363: asked while the headless start was pending, it waits for that start's session",
    snapshot: snap({ awaiting_session: 1 }, headlessLease),
    yes: ["waits", "awaitsStart"],
  },
  {
    name: "#363: a waiting attach's layout ran, and its pane waits too",
    snapshot: snap({ awaiting_session: 1, layout_opened: 1 }, headlessLease),
    yes: ["waits", "awaitsStart", "opened"],
  },
  {
    name: "#581: asked while its workspace is being made, it waits for the workspace",
    snapshot: snap({ awaiting_session: 1 }, undefined, "creating"),
    yes: ["waits", "awaitsWorkspace"],
  },
  {
    name: "#581: its workspace made, it waits for the effect that resumes it, as for a start",
    snapshot: snap({ awaiting_session: 1 }, undefined, "ready"),
    yes: ["waits", "awaitsStart"],
  },
  {
    name: "#581: a shared attach waits for its workspace too, before its process serves",
    snapshot: snap({ status: "opening", shared: 1, awaiting_session: 1 }, undefined, "creating"),
    yes: ["waits", "awaitsWorkspace", "sharesHeadless"],
  },
  {
    name: "#581: closed while it waited for its workspace",
    snapshot: snap({ awaiting_session: 1, closing_by: "human" }, undefined, "creating"),
    yes: ["waits", "awaitsWorkspace", "closing"],
  },
  {
    name: "#521: the headless process's launch token claims nothing before the handoff ends",
    snapshot: snap({}, headlessLease),
    yes: ["takenFromHeadless", "holdsForTui"],
  },
  {
    name: "#501: a handoff whose layout's wrapper joined stands down when called off",
    snapshot: snap({ here: 1 }, headlessLease),
    yes: ["opened", "standsDown", "takenFromHeadless", "holdsForTui"],
  },
  {
    name: "#501: closed during the handoff, it stands down still",
    snapshot: snap({ here: 1, closing_by: "agent" }, headlessLease),
    yes: ["opened", "standsDown", "closing", "takenFromHeadless", "holdsForTui"],
  },
  {
    name: "#534: a handoff whose layout ran has its pane open",
    snapshot: snap({ layout_opened: 1 }, headlessLease),
    yes: ["opened", "takenFromHeadless", "holdsForTui"],
  },
  {
    name: "#521: handed off and unclaimed, a wrapper may claim it, and the lease holds no process",
    snapshot: snap({ status: "opening" }, handedOffLease),
    yes: ["claimable", "takenFromHeadless", "holdsForTui", "leaseHeldForTui"],
    watches: { pid: 0, processStart: "" },
  },
  {
    name: "#521: a wrapper claimed it, so the watch follows the wrapper until the TUI runs",
    snapshot: snap({ status: "opening" }, wrapperLease),
    yes: [
      "claimable",
      "claimed",
      "opened",
      "watchedAfterRestart",
      "mayRunTui",
      "takenFromHeadless",
      "holdsForTui",
      "leaseHeldForTui",
    ],
    watches: { pid: 42, processStart: "wrapper-start" },
  },
  {
    name: "#495: a running TUI closes with its block, and the watch follows the TUI",
    snapshot: snap({ status: "running", block: "b1" }, tuiLease),
    yes: [
      "claimable",
      "claimed",
      "opened",
      "watchedAfterRestart",
      "closesWithBlock",
      "mayRunTui",
      "takenFromHeadless",
      "holdsForTui",
      "tuiStarted",
      "attachedTuiRuns",
      "leaseHeldForTui",
    ],
    watches: { pid: 43, processStart: "tui-start" },
  },
  {
    name: "#495: a TUI already closing does not close again with its block",
    snapshot: snap({ status: "running", block: "b1", closing_by: "human" }, tuiLease),
    yes: [
      "claimable",
      "claimed",
      "opened",
      "watchedAfterRestart",
      "closing",
      "mayRunTui",
      "takenFromHeadless",
      "holdsForTui",
      "tuiStarted",
      "attachedTuiRuns",
      "leaseHeldForTui",
    ],
    watches: { pid: 43, processStart: "tui-start" },
  },
  {
    name: "#590: a running TUI from a daemon before #590 recorded no root, yet keeps its build",
    snapshot: snap({ status: "running" }, handedOffLease),
    yes: [
      "claimable",
      "opened",
      "watchedAfterRestart",
      "closesWithBlock",
      "mayRunTui",
      "takenFromHeadless",
      "holdsForTui",
      "tuiStarted",
      "attachedTuiRuns",
      "leaseHeldForTui",
    ],
    watches: { pid: 0, processStart: "" },
  },
  {
    name: "#590: a recorded root keeps its build even where nothing on the lease claims it",
    snapshot: snap({ status: "opening", root: "/builds/a" }, handedOffLease),
    yes: ["claimable", "mayRunTui", "takenFromHeadless", "holdsForTui", "leaseHeldForTui"],
    watches: { pid: 0, processStart: "" },
  },
  {
    name: "ADR-0012: a shared attach no process serves yet is not claimable",
    snapshot: snap({ status: "opening", shared: 1 }, headlessLease),
    yes: ["sharesHeadless"],
  },
  {
    name: "ADR-0012: a shared attach its process serves is claimable",
    snapshot: snap({ status: "opening", shared: 1, endpoint: "ws://e" }, headlessLease),
    yes: ["claimable", "sharesHeadless"],
  },
  {
    name: "#521, #646: a shared attach a wrapper claimed is claimed, and watched after a restart",
    snapshot: snap(
      {
        status: "opening",
        shared: 1,
        endpoint: "ws://e",
        token_hash: "wrapper-token",
        pid: 42,
        process_start: "wrapper-start",
      },
      headlessLease,
    ),
    yes: ["claimable", "claimed", "opened", "watchedAfterRestart", "mayRunTui", "sharesHeadless"],
    watches: { pid: 42, processStart: "wrapper-start" },
  },
  {
    name: "ADR-0012: a running shared TUI takes no delivery, and its watch follows the TUI its row records",
    snapshot: snap(
      {
        status: "running",
        shared: 1,
        endpoint: "ws://e",
        token_hash: "wrapper-token",
        pid: 43,
        process_start: "tui-start",
      },
      headlessLease,
    ),
    yes: [
      "claimable",
      "claimed",
      "opened",
      "watchedAfterRestart",
      "closesWithBlock",
      "mayRunTui",
      "tuiStarted",
      "sharesHeadless",
    ],
    watches: { pid: 43, processStart: "tui-start" },
  },
  {
    name: "#9: a running TUI whose adapter registered takes what waits, so the inbox holds none",
    snapshot: snap({ status: "running", adapter: "conn-1" }, tuiLease),
    yes: [
      "adapterRegistered",
      "claimable",
      "claimed",
      "opened",
      "watchedAfterRestart",
      "closesWithBlock",
      "mayRunTui",
      "takenFromHeadless",
      "tuiStarted",
      "attachedTuiRuns",
      "leaseHeldForTui",
    ],
    watches: { pid: 43, processStart: "tui-start" },
  },
];

describe("the attach phase", () => {
  it.each(ROWS)("$name", ({ snapshot, yes, watches }) => {
    const answers = Object.fromEntries(
      Object.entries(QUESTIONS).map(([question, ask]) => [question, ask(snapshot)]),
    );
    const expected = Object.fromEntries(
      Object.keys(QUESTIONS).map((question) => [question, yes.includes(question as Question)]),
    );
    expect(answers).toEqual(expected);
    expect(Phase.watchedProcess(snapshot)).toEqual(watches);
  });

  it("never waits for its workspace and its start at once", () => {
    for (const { snapshot } of ROWS) {
      expect(Phase.awaitsStart(snapshot) && Phase.awaitsWorkspace(snapshot)).toBe(false);
      expect(Phase.waits(snapshot)).toBe(
        Phase.awaitsStart(snapshot) || Phase.awaitsWorkspace(snapshot),
      );
    }
  });

  it("shows its status, or closing once its TUI is asked to close (#495)", () => {
    for (const status of ["handoff", "opening", "running"] as const) {
      expect(Phase.shownStatus(snap({ status }, undefined))).toBe(status);
      expect(Phase.shownStatus(snap({ status, closing_by: "human" }, undefined))).toBe("closing");
    }
  });

  it("tells other modules the plain facts they print, and the attach a hook sees (#610)", () => {
    const hook: HookPrincipal = { name: "on-attach", depth: 1, chain: ["on-attach"] };
    const s = snap(
      {
        status: "running",
        block: "b-7",
        requested_by: "agent",
        origin: "b-1",
        created_at: 1234,
        closing_by: "human",
        hook: JSON.stringify(hook),
      },
      tuiLease,
    );
    expect(Phase.facts(s)).toEqual({
      threadId: "thread-1",
      attachId: ATTACH,
      status: "running",
      block: "b-7",
      requestedBy: "agent",
      origin: "b-1",
      createdAt: 1234,
      closingBy: "human",
    });
    expect(Phase.hookView(s)).toEqual({
      id: ATTACH,
      requestedBy: "agent",
      origin: "b-1",
      block: "b-7",
    });
    expect(Phase.askedByHook(s)).toEqual(hook);
    expect(Phase.askedByHook(snap({}, undefined))).toBeUndefined();
  });

  it("knows a workspace is being made only while it is created (#581)", () => {
    expect(Phase.workspaceBeingMade("creating")).toBe(true);
    for (const state of ["ready", "failed", "removing", "removed", "kept", null]) {
      expect(Phase.workspaceBeingMade(state)).toBe(false);
    }
  });
});

/** An event as a row states it: its type, and who it says closed the TUI. */
const eventOf = (event: NewEvent) => {
  const payload = event.payload as {
    readonly detail?: string;
    readonly requestedBy?: string;
    readonly hook?: HookPrincipal;
    readonly attach?: { readonly detachedBy: string | null; readonly hook?: HookPrincipal };
  };
  const hook = payload.hook ?? payload.attach?.hook;
  return {
    type: event.type,
    ...(payload.detail === undefined ? {} : { detail: payload.detail }),
    by: payload.requestedBy ?? payload.attach?.detachedBy ?? null,
    ...(hook === undefined ? {} : { hook: hook.name }),
  };
};

const hookAsker: HookPrincipal = { name: "on-idle", depth: 1, chain: ["on-idle"] };

interface EndingRow {
  readonly name: string;
  readonly snapshot: Phase.AttachSnapshot;
  readonly asker: Phase.Asker;
  readonly ending: Phase.Ending["ending"];
  readonly events: ReadonlyArray<ReturnType<typeof eventOf>>;
}

const DETAIL = "regent detach closed it before its TUI opened";
const closingBy = (by: string, hook?: string) => ({
  type: "attach.closing",
  by,
  ...(hook === undefined ? {} : { hook }),
});
const endedBy = (detail: string, by: string | null, hook?: string) => ({
  type: "attach.ended",
  detail,
  by,
  ...(hook === undefined ? {} : { hook }),
});

const ENDINGS: ReadonlyArray<EndingRow> = [
  {
    name: "#581: one waiting for its workspace has no pane, so it ends now, closed by the asker",
    snapshot: snap({ awaiting_session: 1 }, undefined, "creating"),
    asker: { requestedBy: "human" },
    ending: "ended",
    events: [endedBy(DETAIL, "human")],
  },
  {
    name: "#581: a hook that ends a waiting attach is named on its end",
    snapshot: snap({ awaiting_session: 1 }, undefined, "creating"),
    asker: { requestedBy: "hook:on-idle", hook: hookAsker },
    ending: "ended",
    events: [endedBy(DETAIL, "hook:on-idle", "on-idle")],
  },
  {
    name: "#581: a waiting attach asked to close already keeps who asked first",
    snapshot: snap({ awaiting_session: 1, closing_by: "agent" }, undefined, "creating"),
    asker: { requestedBy: "human" },
    ending: "ended",
    events: [endedBy(DETAIL, "agent")],
  },
  {
    name: "#363: one waiting for its headless start is asked to close, and the start's end ends it",
    snapshot: snap({ awaiting_session: 1 }, headlessLease),
    asker: { requestedBy: "agent" },
    ending: "closing",
    events: [closingBy("agent")],
  },
  {
    name: "#501: a handoff is asked to close, and its end ends it",
    snapshot: snap({ here: 1 }, headlessLease),
    asker: { requestedBy: "human" },
    ending: "closing",
    events: [closingBy("human")],
  },
  {
    name: "#513: a running TUI is asked to close, by a hook too",
    snapshot: snap({ status: "running", block: "b1" }, tuiLease),
    asker: { requestedBy: "hook:on-idle", hook: hookAsker },
    ending: "closing",
    events: [closingBy("hook:on-idle", "on-idle")],
  },
  {
    name: "ADR-0012: a shared TUI is asked to close",
    snapshot: snap({ status: "running", shared: 1, endpoint: "ws://e" }, headlessLease),
    asker: { requestedBy: "human" },
    ending: "closing",
    events: [closingBy("human")],
  },
  {
    name: "ADR-0015: a TUI already asked to close is not asked again",
    snapshot: snap({ status: "running", closing_by: "human" }, tuiLease),
    asker: { requestedBy: "agent" },
    ending: "closing",
    events: [],
  },
];

interface RestartRow {
  readonly name: string;
  readonly snapshot: Phase.AttachSnapshot;
  /** Whether the lease's holder still runs: the attach's wrapper or TUI, if it holds the lease. */
  readonly holderAlive: boolean;
  readonly outcome: Phase.AfterRestart["outcome"];
  /** The ended attach's event, or why it detaches. */
  readonly ends?: ReturnType<typeof eventOf>;
  readonly detail?: string;
}

const SHARED_LOST = "the daemon ended, and the headless process the TUI shared";
const START_LOST = "the daemon stopped before the headless start made a session";

const RESTARTS: ReadonlyArray<RestartRow> = [
  {
    name: "#581: one waiting for its workspace waits on, as the create runs again",
    snapshot: snap({ awaiting_session: 1 }, undefined, "creating"),
    holderAlive: false,
    outcome: "waits",
  },
  {
    name: "#581: a shared attach waiting for its workspace waits on too",
    snapshot: snap({ status: "opening", shared: 1, awaiting_session: 1 }, undefined, "creating"),
    holderAlive: false,
    outcome: "waits",
  },
  {
    name: "#60: a shared TUI lost the headless process with the daemon, so it ends",
    snapshot: snap(
      { status: "running", shared: 1, endpoint: "ws://e", token_hash: "wrapper-token" },
      headlessLease,
    ),
    holderAlive: false,
    outcome: "ended",
    ends: endedBy(SHARED_LOST, null),
  },
  {
    name: "#60, #646: a shared attach a wrapper claimed ends too, before any watch starts",
    snapshot: snap(
      { status: "opening", shared: 1, endpoint: "ws://e", token_hash: "wrapper-token" },
      headlessLease,
    ),
    holderAlive: false,
    outcome: "ended",
    ends: endedBy(SHARED_LOST, null),
  },
  {
    name: "#363: one waiting for a headless start never began, so it ends",
    snapshot: snap({ awaiting_session: 1 }, headlessLease),
    holderAlive: false,
    outcome: "ended",
    ends: endedBy(START_LOST, null),
  },
  {
    name: "#581: one whose workspace was made, waiting to be resumed, ends as one waiting for a start",
    snapshot: snap({ awaiting_session: 1 }, undefined, "ready"),
    holderAlive: false,
    outcome: "ended",
    ends: endedBy(START_LOST, null),
  },
  {
    name: "#13: a handoff had not stopped the headless process, so it never began",
    snapshot: snap({}, headlessLease),
    holderAlive: false,
    outcome: "ended",
    ends: endedBy("the daemon stopped first", null),
  },
  {
    name: "#13: a handoff ends whatever runs, as its holder is still the headless process",
    snapshot: snap({}, headlessLease),
    holderAlive: true,
    outcome: "ended",
    ends: endedBy("the daemon stopped first", null),
  },
  {
    name: "#60: a shared TUI ends whatever runs, as it holds no lease",
    snapshot: snap({ status: "running", shared: 1, endpoint: "ws://e" }, headlessLease),
    holderAlive: true,
    outcome: "ended",
    ends: endedBy(SHARED_LOST, null),
  },
  {
    name: "#13: a handoff asked to close says who asked as it ends",
    snapshot: snap({ closing_by: "human" }, headlessLease),
    holderAlive: false,
    outcome: "ended",
    ends: endedBy("the daemon stopped first", "human"),
  },
  {
    name: "#521: a wrapper that claimed it and still runs may be starting its TUI, so it stays",
    snapshot: snap({ status: "opening" }, wrapperLease),
    holderAlive: true,
    outcome: "stays",
  },
  {
    name: "#13: a TUI that runs on stays attached",
    snapshot: snap({ status: "running" }, tuiLease),
    holderAlive: true,
    outcome: "stays",
  },
  {
    name: "#521: a wrapper gone before its TUI started detaches the Thread",
    snapshot: snap({ status: "opening" }, wrapperLease),
    holderAlive: false,
    outcome: "detaches",
    detail: "the daemon stopped before the TUI started",
  },
  {
    name: "#13: a TUI that exited while the daemon was down detaches the Thread",
    snapshot: snap({ status: "running" }, tuiLease),
    holderAlive: false,
    outcome: "detaches",
    detail: "the TUI exited while the daemon was down",
  },
];

describe("ending an attach", () => {
  it.each(ENDINGS)("$name", ({ snapshot, asker, ending, events }) => {
    const planned = Phase.end(snapshot, asker, DETAIL);
    expect(planned.ending).toBe(ending);
    expect(planned.events.map(eventOf)).toEqual(events);
  });
});

describe("an attach after a daemon restart", () => {
  it.each(RESTARTS)("$name", ({ snapshot, holderAlive, outcome, ends, detail }) => {
    const restart = Phase.afterRestart(snapshot, holderAlive);
    expect(restart.outcome).toBe(outcome);
    expect(restart.outcome === "ended" ? restart.events.map(eventOf) : []).toEqual(
      ends === undefined ? [] : [ends],
    );
    expect(restart.outcome === "detaches" ? restart.detail : undefined).toBe(detail);
  });
});

describe("an attach when its headless process exits", () => {
  it("#60: a shared TUI lost the process, so its attach ends with it, waiting or not", () => {
    for (const snapshot of [
      snap({ status: "running", shared: 1, endpoint: "ws://e" }, headlessLease),
      snap({ status: "opening", shared: 1, awaiting_session: 1 }, undefined, "creating"),
    ]) {
      expect(Phase.headlessExited(snapshot, "exit 1").map(eventOf)).toEqual([
        endedBy("the headless process the TUI shared exited (exit 1)", null),
      ]);
    }
  });

  it("an attach that took the session, or waits for its own start, does not end with it", () => {
    for (const snapshot of [
      snap({ status: "running" }, tuiLease),
      snap({ awaiting_session: 1 }, headlessLease),
    ]) {
      expect(Phase.headlessExited(snapshot, "exit 1")).toEqual([]);
    }
  });
});
