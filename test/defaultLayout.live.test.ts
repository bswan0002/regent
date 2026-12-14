/**
 * The Rex executor against real Rex. The default layout (#159): its tab goes right after the
 * origin's tab when the origin is in the project's Rex session, and at the end otherwise. Peek
 * (#164): a focused floating layer over the origin's window, closed by Ctrl-C. Runs in scratch
 * Rex sessions it creates and kills by id. Needs a running Rex server:
 * `REGENT_LIVE=1 vp test run test/defaultLayout.live.test.ts`.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Drives the real `rex` CLI.
import * as NodeCrypto from "node:crypto";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { type LayoutRequest, makeRexLayout } from "../src/attach/Layout.ts";
import { DEFAULT_LAYOUT_CASES } from "./defaultLayoutCases.ts";
import { waitOutsideDaemon } from "./realWait.ts";
import { closeRexSessionOnExit, newScratchRexSession, rex } from "./rexScratch.ts";

const LIVE = process.env["REGENT_LIVE"] === "1";

const sessionId = (label: string) => {
  const listed = JSON.parse(rex("ls", "--json")) as {
    sessions: Array<{ session_id: string; label: string }>;
  };
  return listed.sessions.find((session) => session.label === label)?.session_id;
};

/**
 * A fresh scratch session label; at scope end, kills the session by id if one was made. A session
 * the test opens itself also closes when this process exits (`rexScratch.ts`, #358).
 */
const scratchLabel = Effect.acquireRelease(
  Effect.sync(() => `regent-live-159-${NodeCrypto.randomUUID().slice(0, 8)}`),
  (label) =>
    Effect.sync(() => {
      const id = sessionId(label);
      if (id !== undefined) rex("kill", id);
    }),
);

/** A scratch Rex session with one tab per label, each running `sleep`. */
const scratchSession = (labels: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const label = yield* scratchLabel;
    const created = newScratchRexSession(label, ["--window", labels[0]!, "--", "sleep", "600"]);
    for (const window of labels.slice(1)) {
      rex("window", "new", "-s", created.id, window, "--focus=false", "--", "sleep", "600");
    }
    return created;
  });

const windows = (session: string) => {
  const listed = JSON.parse(rex("window", "ls", "-s", session, "--json")) as {
    active_window_id: string;
    windows: Array<{ window_id: string; label: string }>;
  };
  return {
    labels: listed.windows.map((window) => window.label),
    active: listed.windows.find((window) => window.window_id === listed.active_window_id)?.label,
  };
};

const request = (rexSession: string, origin: string | null, focus: boolean): LayoutRequest => ({
  version: 1,
  thread: { id: "t-live", name: "worker" },
  project: { name: "alpha", root: "/tmp", rexSession },
  harness: "pi",
  cwd: "/tmp",
  origin: origin === null ? null : { block: origin },
  parent: null,
  requestedBy: "human",
  focus,
  command: ["sleep", "600"],
});

describe.skipIf(!LIVE)("the default layout in real Rex", () => {
  it.effect.each(DEFAULT_LAYOUT_CASES)("$name", (row) =>
    Effect.gen(function* () {
      const project =
        row.project === null
          ? { label: yield* scratchLabel, firstBlock: undefined }
          : yield* scratchSession(row.project);
      const origin =
        row.origin === "project"
          ? project.firstBlock!
          : row.origin === "elsewhere"
            ? (yield* scratchSession(["elsewhere"])).firstBlock
            : null;
      yield* makeRexLayout().open(request(project.label, origin, row.focus), undefined);
      const opened = sessionId(project.label)!;
      // The layout opens the session when the project has none.
      if (row.project === null) closeRexSessionOnExit(opened);
      const tabs = windows(opened);
      expect(tabs.labels).toEqual(row.tabs.labels);
      if (row.tabs.active !== undefined) expect(tabs.active).toBe(row.tabs.active);
    }).pipe(Effect.scoped),
  );
});

interface SessionView {
  readonly windows: ReadonlyArray<{
    readonly label: string;
    readonly focused_block_id: string;
    readonly layers: ReadonlyArray<{
      readonly kind: string;
      readonly blocks: ReadonlyArray<{ readonly block_id: string; readonly label: string }>;
    }>;
  }>;
}

const sessionView = (session: string) =>
  JSON.parse(rex("api", "call", "-s", session, "session.view")) as SessionView;

/** Each window's floating layers, as their blocks' labels, and its focused block's label. */
const floating = (session: string) =>
  sessionView(session).windows.map((window) => {
    const blocks = window.layers.flatMap((layer) => layer.blocks);
    return {
      window: window.label,
      layers: window.layers
        .filter((layer) => layer.kind === "floating")
        .map((layer) => layer.blocks.map((block) => block.label)),
      focused: blocks.find((block) => block.block_id === window.focused_block_id)?.label,
    };
  });

describe.skipIf(!LIVE)("The float layout in real Rex", () => {
  it.effect("floats over the origin's window, focused, and closes on Ctrl-C", () =>
    Effect.gen(function* () {
      const project = yield* scratchSession(["orchestrator", "tui"]);
      const tuiWindow = () => sessionView(project.id).windows.find((w) => w.label === "tui")!;
      const request: LayoutRequest = {
        version: 1,
        thread: { id: "t-live", name: "worker" },
        project: { name: "alpha", root: "/tmp", rexSession: project.label },
        harness: "pi",
        parent: null,
        requestedBy: "human",
        focus: true,
        cwd: "/tmp",
        origin: { block: tuiWindow().layers[0]!.blocks[0]!.block_id },
        // Announces itself once it has outlived Rex's quick-exit window (see below).
        command: ["/bin/sh", "-c", "sleep 0.5; echo floating; exec /bin/cat"],
      };
      yield* makeRexLayout().open(request, "float");
      expect(floating(project.id)).toEqual([
        { window: "orchestrator", layers: [], focused: "shell" },
        { window: "tui", layers: [["worker"]], focused: "worker" },
      ]);

      const block = tuiWindow().focused_block_id;
      // Rex keeps a terminal open when its program exits within `quick_exit_threshold_ms`
      // (250 by default), so the user can read the error. Ctrl-C waits until it has outlived that (#276).
      yield* waitOutsideDaemon("the command floating in real Rex has started", () =>
        rex("block", "capture", "-s", block, "-b", block).includes("floating"),
      );
      rex("send-key", "-s", block, "-b", block, "ctrl+c");
      yield* waitOutsideDaemon(
        "real Rex closes the floating layer",
        () => floating(project.id)[1]!.layers.length === 0,
      );
    }).pipe(Effect.scoped),
  );
});
