/**
 * The attach phase (`src/attach/phase.ts`, #604). Each row is a snapshot, the questions it answers
 * yes to (every other answers no), and the process the watch follows; it names its rule's ticket.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Phase from "../src/attach/phase.ts";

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
  closing_by: null,
  closing_hook: null,
  layout_failed: null,
  layout_opened: 0,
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
): Phase.AttachSnapshot => ({ attach: row(attach), lease, workspaceState });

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
    yes: ["waits", "awaitsWorkspace"],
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
    yes: ["claimable", "takenFromHeadless", "holdsForTui"],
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
    ],
    watches: { pid: 0, processStart: "" },
  },
  {
    name: "#590: a recorded root keeps its build even where nothing on the lease claims it",
    snapshot: snap({ status: "opening", root: "/builds/a" }, handedOffLease),
    yes: ["claimable", "mayRunTui", "takenFromHeadless", "holdsForTui"],
    watches: { pid: 0, processStart: "" },
  },
  {
    name: "ADR-0012: a shared attach no process serves yet is not claimable",
    snapshot: snap({ status: "opening", shared: 1 }, headlessLease),
    yes: [],
  },
  {
    name: "ADR-0012: a shared attach its process serves is claimable",
    snapshot: snap({ status: "opening", shared: 1, endpoint: "ws://e" }, headlessLease),
    yes: ["claimable"],
  },
  {
    // `claimed` and the restart watch disagree here: #646. Each keeps today's answer.
    name: "#521, #646: a shared attach a wrapper claimed is claimed, yet not watched after a restart",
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
    yes: ["claimable", "claimed", "opened", "mayRunTui"],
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
    ],
    watches: { pid: 43, processStart: "tui-start" },
  },
  {
    name: "#9: a running TUI whose adapter registered takes what waits, so the inbox holds none",
    snapshot: snap({ status: "running", adapter: "conn-1" }, tuiLease),
    yes: [
      "claimable",
      "claimed",
      "opened",
      "watchedAfterRestart",
      "closesWithBlock",
      "mayRunTui",
      "takenFromHeadless",
      "tuiStarted",
      "attachedTuiRuns",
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

  it("knows a workspace is being made only while it is created (#581)", () => {
    expect(Phase.workspaceBeingMade("creating")).toBe(true);
    for (const state of ["ready", "failed", "removing", "removed", "kept", null]) {
      expect(Phase.workspaceBeingMade(state)).toBe(false);
    }
  });
});
