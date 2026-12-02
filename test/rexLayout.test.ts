/**
 * The production Layout executor (ticket #9) against a fake `rex` and a fake Layout script, both
 * small shell scripts that record how they were called.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Writes fake executables and reads what they recorded.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { type LayoutRequest, makeRexLayout, type PeekRequest } from "../src/attach/Layout.ts";
import { fakeRex } from "./fakeRex.ts";
import { tempStateDir } from "./harness.ts";

const request: LayoutRequest = {
  version: 1,
  thread: { id: "t-1", name: "worker" },
  project: { name: "alpha", root: "/tmp/alpha", rexSession: "alpha-rex" },
  harness: "pi",
  cwd: "/tmp/alpha",
  origin: { block: "block:origin" },
  parent: null,
  requestedBy: "ben",
  focus: true,
  command: [
    "/usr/bin/env",
    "REGENT_STATE_DIR=/state",
    "/usr/bin/node",
    "/repo/bin/regent.ts",
    "attach",
    "t-1",
    "--here",
  ],
};

const peekRequest: PeekRequest = {
  version: 1,
  thread: { id: "t-1", name: "worker" },
  project: { name: "alpha", root: "/tmp/alpha", rexSession: "alpha-rex" },
  cwd: "/tmp/alpha/worker",
  origin: { block: "block:tui" },
  command: [
    "/usr/bin/env",
    "REGENT_STATE_DIR=/state",
    "/usr/bin/node",
    "/repo/bin/regent.ts",
    "peek",
    "t-1",
  ],
};

/** The `rex` call that opens the default Layout's tab in the Project's session. */
const windowNew = (focus: boolean) =>
  `window new -s session:alpha-rex worker -c /tmp/alpha --focus=${focus} --json -- ${request.command.join(" ")}`;

describe("the Rex Layout", () => {
  it.effect("opens a new tab named after the Thread right after the Origin's tab", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const rex = fakeRex(dir, ["other", "alpha-rex"], {
        "block:origin": { session: "alpha-rex", window: "window:orchestrator" },
      });
      yield* makeRexLayout({ rex: rex.path }).open(request, undefined);
      expect(rex.calls()).toEqual([
        "block inspect -s block:origin block:origin --json",
        "ls --json",
        windowNew(true),
        "window move -s session:alpha-rex window:new --after window:orchestrator",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves the focus alone unless the request asks for it", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const rex = fakeRex(dir, ["alpha-rex"], {
        "block:origin": { session: "alpha-rex", window: "window:orchestrator" },
      });
      yield* makeRexLayout({ rex: rex.path }).open({ ...request, focus: false }, undefined);
      expect(rex.calls()[2]).toBe(windowNew(false));
    }).pipe(Effect.scoped),
  );

  it.effect("appends the tab to the Project's session when the Origin is in another", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const rex = fakeRex(dir, ["other", "alpha-rex"], {
        "block:origin": { session: "other", window: "window:elsewhere" },
      });
      yield* makeRexLayout({ rex: rex.path }).open(request, undefined);
      expect(rex.calls()).toEqual([
        "block inspect -s block:origin block:origin --json",
        "ls --json",
        windowNew(true),
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("appends the tab to the Project's session when there is no Origin", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const rex = fakeRex(dir, ["alpha-rex"]);
      yield* makeRexLayout({ rex: rex.path }).open({ ...request, origin: null }, undefined);
      expect(rex.calls()).toEqual(["ls --json", windowNew(true)]);
    }).pipe(Effect.scoped),
  );

  it.effect("appends the tab to the Project's session when the Origin block is gone", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const rex = fakeRex(dir, ["alpha-rex"]);
      yield* makeRexLayout({ rex: rex.path }).open(request, undefined);
      expect(rex.calls()).toEqual([
        "block inspect -s block:origin block:origin --json",
        "ls --json",
        windowNew(true),
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the tab at the end when it cannot be moved after the Origin's", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const rex = fakeRex(dir, ["alpha-rex"], {
        "block:origin": { session: "alpha-rex", window: "window:closed" },
      });
      yield* makeRexLayout({ rex: rex.path }).open(request, undefined);
      expect(rex.calls().at(-1)).toBe(
        "window move -s session:alpha-rex window:new --after window:closed",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("opens Peek in a large floating layer over the window of the block it came from", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const rex = fakeRex(dir, ["alpha-rex"], {
        "block:tui": { session: "alpha-rex", window: "window:tui" },
      });
      yield* makeRexLayout({ rex: rex.path }).peek(peekRequest, undefined);
      expect(rex.calls()).toEqual([
        "block inspect -s block:tui block:tui --json",
        "api call -s block:tui session.new_layer -",
      ]);
      expect(rex.inputs()).toEqual([
        {
          window_id: "window:tui",
          bounds: [0.05, 0.05, 0.9, 0.9],
          layout: {
            block: {
              flavor: "com.superlogical.terminal.shell",
              label: "peek worker",
              options: { command: peekRequest.command, cwd: "/tmp/alpha/worker", shell: "none" },
            },
          },
          focus: true,
        },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("fails Peek with Rex's error when the block it came from is gone", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const rex = fakeRex(dir, ["alpha-rex"]);
      const failed = yield* makeRexLayout({ rex: rex.path })
        .peek({ ...peekRequest, origin: { block: "block:gone" } }, undefined)
        .pipe(Effect.flip);
      expect(failed.message).toMatch(/exited with code 3: block target "block:gone" not found/);
      expect(rex.calls()).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("hands a peek_layout command the Peek request as JSON instead", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const got = NodePath.join(dir, "got.txt");
      yield* makeRexLayout({ rex: "/nonexistent/rex" }).peek({ ...peekRequest, origin: null }, [
        "/bin/sh",
        "-c",
        `printf '%s\\n' "$0" > '${got}'; cat >> '${got}'`,
        "tab",
      ]);
      const [arg, json] = NodeFS.readFileSync(got, "utf8").split("\n");
      expect(arg).toBe("tab");
      expect(JSON.parse(json!)).toEqual({ ...peekRequest, origin: null });
    }).pipe(Effect.scoped),
  );

  it.effect("creates the Project's Rex session when it does not exist", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const rex = fakeRex(dir, ["other"]);
      yield* makeRexLayout({ rex: rex.path }).open(request, undefined);
      expect(rex.calls()).toEqual([
        "block inspect -s block:origin block:origin --json",
        "ls --json",
        `new alpha-rex --window worker -c /tmp/alpha -- ${request.command.join(" ")}`,
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("hands a Layout script the request as JSON", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const got = NodePath.join(dir, "request.json");
      const script = NodePath.join(dir, "layout.sh");
      NodeFS.writeFileSync(script, `#!/bin/sh\ncat > '${got}'\n`, { mode: 0o755 });
      yield* makeRexLayout({ rex: "/nonexistent/rex" }).open(request, [script]);
      expect(JSON.parse(NodeFS.readFileSync(got, "utf8"))).toEqual(request);
    }).pipe(Effect.scoped),
  );

  it.effect("runs a Layout argv with its arguments and the request on stdin", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const got = NodePath.join(dir, "got.txt");
      yield* makeRexLayout({ rex: "/nonexistent/rex" }).open(request, [
        "/bin/sh",
        "-c",
        `printf '%s\\n' "$0" > '${got}'; cat >> '${got}'`,
        "float",
      ]);
      const [arg, json] = NodeFS.readFileSync(got, "utf8").split("\n");
      expect(arg).toBe("float");
      expect(JSON.parse(json!)).toEqual(request);
    }).pipe(Effect.scoped),
  );

  it.effect("fails with the script's error when it fails", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const script = NodePath.join(dir, "layout.sh");
      NodeFS.writeFileSync(script, "#!/bin/sh\necho 'no such pane' >&2\nexit 3\n", {
        mode: 0o755,
      });
      const failed = yield* makeRexLayout().open(request, [script]).pipe(Effect.flip);
      expect(failed.message).toMatch(/exited with code 3: no such pane/);
    }).pipe(Effect.scoped),
  );

  describe("for a Thread outside any Project", () => {
    const loose: LayoutRequest = { ...request, project: null, cwd: "/tmp/scratch" };
    const looseNew = (session: string) =>
      `window new -s ${session} worker -c /tmp/scratch --focus=true --json -- ${request.command.join(" ")}`;

    it.effect("opens the tab right after the Origin's, in the Origin's own session", () =>
      Effect.gen(function* () {
        const dir = yield* tempStateDir;
        const rex = fakeRex(dir, ["other", "regent"], {
          "block:origin": { session: "other", window: "window:origin" },
        });
        yield* makeRexLayout({ rex: rex.path }).open(loose, undefined);
        expect(rex.calls()).toEqual([
          "block inspect -s block:origin block:origin --json",
          looseNew("session:other"),
          "window move -s session:other window:new --after window:origin",
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("appends the tab to the Rex session named regent when there is no Origin", () =>
      Effect.gen(function* () {
        const dir = yield* tempStateDir;
        const rex = fakeRex(dir, ["other", "regent"]);
        yield* makeRexLayout({ rex: rex.path }).open({ ...loose, origin: null }, undefined);
        expect(rex.calls()).toEqual(["ls --json", looseNew("session:regent")]);
      }).pipe(Effect.scoped),
    );

    it.effect(
      "creates the regent session when the Origin block is gone and it does not exist",
      () =>
        Effect.gen(function* () {
          const dir = yield* tempStateDir;
          const rex = fakeRex(dir, ["other"]);
          yield* makeRexLayout({ rex: rex.path }).open(loose, undefined);
          expect(rex.calls()).toEqual([
            "block inspect -s block:origin block:origin --json",
            "ls --json",
            `new regent --window worker -c /tmp/scratch -- ${request.command.join(" ")}`,
          ]);
        }).pipe(Effect.scoped),
    );
  });

  it.effect("focuses a block by id", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const rex = fakeRex(dir, []);
      yield* makeRexLayout({ rex: rex.path }).focus("block:abc");
      expect(rex.calls()).toEqual(["focus -s block:abc block:abc"]);
    }).pipe(Effect.scoped),
  );
});
