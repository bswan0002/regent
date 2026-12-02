/**
 * The Rex executor against real Rex. The default Layout (#159): its tab goes right after the
 * Origin's tab when the Origin is in the Project's Rex session, and at the end otherwise. Peek
 * (#164): a focused floating layer over the Origin's window, closed by Ctrl-C. Runs in scratch
 * Rex sessions it creates and kills by id. Needs a running Rex server:
 * `REGENT_LIVE=1 vp test run test/defaultLayout.live.test.ts`.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Drives the real `rex` CLI.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { type LayoutRequest, makeRexLayout, type PeekRequest } from "../src/attach/Layout.ts";
import { waitFor } from "./probe.ts";

const LIVE = process.env["REGENT_LIVE"] === "1";

const rex = (...args: Array<string>) =>
  NodeChildProcess.execFileSync("rex", args, { encoding: "utf8" });

const sessionId = (label: string) => {
  const listed = JSON.parse(rex("ls", "--json")) as {
    sessions: Array<{ session_id: string; label: string }>;
  };
  return listed.sessions.find((session) => session.label === label)?.session_id;
};

/** A fresh scratch session label; at scope end, kills the session by id if one was made. */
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
    const created = JSON.parse(
      rex("new", label, "--window", labels[0]!, "--json", "--", "sleep", "600"),
    ) as { session_id: string; initial_windows: Array<{ block_ids: Array<string> }> };
    for (const window of labels.slice(1)) {
      rex("window", "new", "-s", created.session_id, window, "--focus=false", "--", "sleep", "600");
    }
    return { id: created.session_id, label, firstBlock: created.initial_windows[0]!.block_ids[0]! };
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
  requestedBy: "ben",
  focus,
  command: ["sleep", "600"],
});

describe.skipIf(!LIVE)("the default Layout in real Rex", () => {
  it.effect("opens the Thread's tab right after the Origin's tab, leaving focus alone", () =>
    Effect.gen(function* () {
      const project = yield* scratchSession(["orchestrator", "tests", "logs"]);
      yield* makeRexLayout().open(request(project.label, project.firstBlock, false), undefined);
      expect(windows(project.id)).toEqual({
        labels: ["orchestrator", "worker", "tests", "logs"],
        active: "orchestrator",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("focuses the tab when the request says to", () =>
    Effect.gen(function* () {
      const project = yield* scratchSession(["orchestrator", "tests"]);
      yield* makeRexLayout().open(request(project.label, project.firstBlock, true), undefined);
      expect(windows(project.id)).toEqual({
        labels: ["orchestrator", "worker", "tests"],
        active: "worker",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("appends the tab when the Origin is in another session", () =>
    Effect.gen(function* () {
      const project = yield* scratchSession(["orchestrator", "tests"]);
      const elsewhere = yield* scratchSession(["elsewhere"]);
      yield* makeRexLayout().open(request(project.label, elsewhere.firstBlock, false), undefined);
      expect(windows(project.id).labels).toEqual(["orchestrator", "tests", "worker"]);
    }).pipe(Effect.scoped),
  );

  it.effect("creates the Project's session when it is missing", () =>
    Effect.gen(function* () {
      const label = yield* scratchLabel;
      yield* makeRexLayout().open(request(label, null, false), undefined);
      const id = sessionId(label)!;
      expect(windows(id).labels).toEqual(["worker"]);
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

describe.skipIf(!LIVE)("Peek in real Rex", () => {
  it.effect("floats over the Origin's window, focused, and closes on Ctrl-C", () =>
    Effect.gen(function* () {
      const project = yield* scratchSession(["orchestrator", "tui"]);
      const tuiWindow = () => sessionView(project.id).windows.find((w) => w.label === "tui")!;
      const request: PeekRequest = {
        version: 1,
        thread: { id: "t-live", name: "worker" },
        project: { name: "alpha", root: "/tmp", rexSession: project.label },
        cwd: "/tmp",
        origin: { block: tuiWindow().layers[0]!.blocks[0]!.block_id },
        // Announces itself once it has outlived Rex's quick-exit window (see below).
        command: ["/bin/sh", "-c", "sleep 0.5; echo peeking; exec /bin/cat"],
      };
      yield* makeRexLayout().peek(request, undefined);
      expect(floating(project.id)).toEqual([
        { window: "orchestrator", layers: [], focused: "shell" },
        { window: "tui", layers: [["peek worker"]], focused: "peek worker" },
      ]);

      const peek = tuiWindow().focused_block_id;
      // Rex keeps a terminal open when its program exits within `quick_exit_threshold_ms`
      // (250 by default), so the user can read the error. Ctrl-C waits until it has outlived that (#276).
      yield* waitFor(() => rex("block", "capture", "-s", peek, "-b", peek).includes("peeking"));
      rex("send-key", "-s", peek, "-b", peek, "ctrl+c");
      yield* waitFor(() => floating(project.id)[1]!.layers.length === 0);
    }).pipe(Effect.scoped),
  );
});
