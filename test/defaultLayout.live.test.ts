/**
 * The default Layout against real Rex (#159): its tab goes right after the Origin's tab when the
 * Origin is in the Project's Rex session, and at the end otherwise. Runs in scratch Rex sessions
 * it creates and kills by id. Needs a running Rex server:
 * `REGENT_LIVE=1 pnpm vp test run test/defaultLayout.live.test.ts`.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Drives the real `rex` CLI.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { type LayoutRequest, makeRexLayout } from "../src/attach/Layout.ts";

const LIVE = process.env["REGENT_LIVE"] === "1";

const rex = (...args: Array<string>) =>
  NodeChildProcess.execFileSync("rex", args, { encoding: "utf8" });

/** A scratch Rex session with one tab per label, each running `sleep`; killed by id at scope end. */
const scratchSession = (labels: ReadonlyArray<string>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const label = `regent-live-159-${NodeCrypto.randomUUID().slice(0, 8)}`;
      const created = JSON.parse(
        rex("new", label, "--window", labels[0]!, "--json", "--", "sleep", "600"),
      ) as { session_id: string; initial_windows: Array<{ block_ids: Array<string> }> };
      for (const window of labels.slice(1)) {
        rex(
          "window",
          "new",
          "-s",
          created.session_id,
          window,
          "--focus=false",
          "--",
          "sleep",
          "600",
        );
      }
      return {
        id: created.session_id,
        label,
        firstBlock: created.initial_windows[0]!.block_ids[0]!,
      };
    }),
    (session) => Effect.sync(() => rex("kill", session.id)),
  );

const sessionId = (label: string) => {
  const listed = JSON.parse(rex("ls", "--json")) as {
    sessions: Array<{ session_id: string; label: string }>;
  };
  return listed.sessions.find((session) => session.label === label)!.session_id;
};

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
      const label = `regent-live-159-${NodeCrypto.randomUUID().slice(0, 8)}`;
      const id = yield* Effect.acquireRelease(
        makeRexLayout()
          .open(request(label, null, false), undefined)
          .pipe(Effect.map(() => sessionId(label))),
        (id) => Effect.sync(() => rex("kill", id)),
      );
      expect(windows(id).labels).toEqual(["worker"]);
    }).pipe(Effect.scoped),
  );
});
