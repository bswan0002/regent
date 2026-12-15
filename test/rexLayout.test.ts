/**
 * The production layout executor (ticket #9) against a fake `rex` and a fake layout script, both
 * small shell scripts that record how they were called.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Writes fake executables and reads what they recorded.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { type LayoutRequest, makeRexLayout } from "../src/attach/Layout.ts";
import { DEFAULT_LAYOUT_CASES, FAKE_CLIENTS } from "./defaultLayoutCases.ts";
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
  requestedBy: "human",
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

/** The `rex` call that opens the default layout's tab in the project's session. */
const windowNew = (focus: boolean) =>
  `window new -s session:alpha-rex worker -c /tmp/alpha --focus=${focus} --json -- ${request.command.join(" ")}`;

describe("the Rex layout", () => {
  it.effect.each(DEFAULT_LAYOUT_CASES)("$name", (row) =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const firstTab = row.project === null ? "" : `window:${row.project[0]}`;
      const rex = fakeRex(
        dir,
        [
          ...(row.project === null ? [] : ["alpha-rex"]),
          ...(row.origin === "elsewhere" ? ["other"] : []),
        ],
        row.origin === null
          ? {}
          : {
              "block:origin":
                row.origin === "project"
                  ? { session: "alpha-rex", window: firstTab }
                  : { session: "other", window: "window:elsewhere" },
            },
        { clients: FAKE_CLIENTS },
      );
      yield* makeRexLayout({ rex: rex.path, apps: true }).open(
        { ...request, focus: row.focus, origin: row.origin === null ? null : request.origin },
        undefined,
      );
      expect(rex.calls()).toEqual(
        row.calls({
          windowNew: windowNew(row.focus),
          sessionNew: `new alpha-rex --window worker -c /tmp/alpha --json -- ${request.command.join(" ")}`,
          firstTab,
        }),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("appends the tab to the project's session when there is no origin", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const rex = fakeRex(dir, ["alpha-rex"]);
      yield* makeRexLayout({ rex: rex.path, apps: true }).open(
        { ...request, origin: null },
        undefined,
      );
      expect(rex.calls()).toEqual(["ls --json", windowNew(true), "client ls --json"]);
    }).pipe(Effect.scoped),
  );

  it.effect("appends the tab to the project's session when the origin block is gone", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const rex = fakeRex(dir, ["alpha-rex"]);
      yield* makeRexLayout({ rex: rex.path, apps: true }).open(request, undefined);
      expect(rex.calls()).toEqual([
        "block inspect -s block:origin block:origin --json",
        "ls --json",
        windowNew(true),
        "client ls --json",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the tab at the end when it cannot be moved after the origin's", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const rex = fakeRex(dir, ["alpha-rex"], {
        "block:origin": { session: "alpha-rex", window: "window:closed" },
      });
      yield* makeRexLayout({ rex: rex.path, apps: true }).open(request, undefined);
      expect(rex.calls().slice(-2)).toEqual([
        "window move -s session:alpha-rex window:new --after window:closed",
        "client ls --json",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "opens the float layout in a large floating layer over the origin's window (#782)",
    () =>
      Effect.gen(function* () {
        const dir = yield* tempStateDir;
        const rex = fakeRex(dir, ["alpha-rex"], {
          "block:origin": { session: "alpha-rex", window: "window:origin" },
        });
        yield* makeRexLayout({ rex: rex.path, apps: true }).open(
          { ...request, focus: false },
          "float",
        );
        expect(rex.calls()).toEqual([
          "block inspect -s block:origin block:origin --json",
          "api call -s block:origin session.new_layer -",
        ]);
        expect(rex.inputs()).toEqual([
          {
            window_id: "window:origin",
            bounds: [0.05, 0.05, 0.9, 0.9],
            layout: {
              block: {
                flavor: "com.superlogical.terminal.shell",
                label: "worker",
                options: { command: request.command, cwd: "/tmp/alpha", shell: "none" },
              },
            },
            focus: false,
          },
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect("fails the float layout when the attach names no origin to float over", () =>
    Effect.gen(function* () {
      const failed = yield* makeRexLayout({ rex: "/nonexistent/rex" })
        .open({ ...request, origin: null }, "float")
        .pipe(Effect.flip);
      expect(failed.message).toContain("--rex-block");
    }).pipe(Effect.scoped),
  );

  it.effect("fails the float layout with Rex's error when the origin is gone", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const rex = fakeRex(dir, ["alpha-rex"]);
      const failed = yield* makeRexLayout({ rex: rex.path, apps: true })
        .open({ ...request, origin: { block: "block:gone" } }, "float")
        .pipe(Effect.flip);
      expect(failed.message).toMatch(/exited with code 3: block target "block:gone" not found/);
      expect(rex.calls()).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("hands a layout script the request as JSON", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const got = NodePath.join(dir, "request.json");
      const script = NodePath.join(dir, "layout.sh");
      NodeFS.writeFileSync(script, `#!/bin/sh\ncat > '${got}'\n`, { mode: 0o755 });
      yield* makeRexLayout({ rex: "/nonexistent/rex" }).open(request, [script]);
      expect(JSON.parse(NodeFS.readFileSync(got, "utf8"))).toEqual(request);
    }).pipe(Effect.scoped),
  );

  it.effect("runs a layout argv with its arguments and the request on stdin", () =>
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

  // Before #534, a missing rex only logged a warning at the origin, and failed as `spawn ENOENT`.
  it.effect("fails at once, naming rex, when rex is not on PATH", () =>
    Effect.gen(function* () {
      const failed = yield* makeRexLayout({ rex: "regent-test-no-such-rex" })
        .open(request, undefined)
        .pipe(Effect.flip);
      expect(failed).toMatchObject({
        detail: "regent-test-no-such-rex is not on PATH. Run `regent doctor`",
        notRun: true,
      });
    }),
  );

  it.effect("fails naming a layout script that does not exist", () =>
    Effect.gen(function* () {
      const failed = yield* makeRexLayout().open(request, ["/no/such/layout.sh"]).pipe(Effect.flip);
      expect(failed.message).toBe("The layout failed: /no/such/layout.sh does not exist");
    }),
  );

  describe("for a Thread outside any project", () => {
    const loose: LayoutRequest = { ...request, project: null, cwd: "/tmp/scratch" };
    const looseNew = (session: string) =>
      `window new -s ${session} worker -c /tmp/scratch --focus=true --json -- ${request.command.join(" ")}`;

    it.effect("opens the tab right after the origin's, in the origin's own session", () =>
      Effect.gen(function* () {
        const dir = yield* tempStateDir;
        const rex = fakeRex(dir, ["other", "regent"], {
          "block:origin": { session: "other", window: "window:origin" },
        });
        yield* makeRexLayout({ rex: rex.path, apps: true }).open(loose, undefined);
        expect(rex.calls()).toEqual([
          "block inspect -s block:origin block:origin --json",
          looseNew("session:other"),
          "window move -s session:other window:new --after window:origin",
          "client ls --json",
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("places the origin from output Rex finishes printing after it exits (#811)", () =>
      Effect.gen(function* () {
        const dir = yield* tempStateDir;
        const rex = fakeRex(
          dir,
          ["other", "regent"],
          { "block:origin": { session: "other", window: "window:origin" } },
          { inspectOutput: "late" },
        );
        yield* makeRexLayout({ rex: rex.path }).open(loose, undefined);
        expect(rex.calls()).toEqual([
          "block inspect -s block:origin block:origin --json",
          looseNew("session:other"),
          "window move -s session:other window:new --after window:origin",
        ]);
      }).pipe(Effect.scoped),
    );

    // Live: it times the layout on the wall clock.
    it.live("stops waiting for Rex's output a second after it exits", () =>
      Effect.gen(function* () {
        const dir = yield* tempStateDir;
        const rex = fakeRex(
          dir,
          ["other", "regent"],
          { "block:origin": { session: "other", window: "window:origin" } },
          { inspectOutput: "held" },
        );
        const [took] = yield* Effect.timed(makeRexLayout({ rex: rex.path }).open(loose, undefined));
        expect(Duration.toMillis(took)).toBeLessThan(4_000);
        expect(rex.calls().slice(1)).toEqual([
          looseNew("session:other"),
          "window move -s session:other window:new --after window:origin",
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("appends the tab to the Rex session named regent when there is no origin", () =>
      Effect.gen(function* () {
        const dir = yield* tempStateDir;
        const rex = fakeRex(dir, ["other", "regent"]);
        yield* makeRexLayout({ rex: rex.path, apps: true }).open(
          { ...loose, origin: null },
          undefined,
        );
        expect(rex.calls()).toEqual(["ls --json", looseNew("session:regent"), "client ls --json"]);
      }).pipe(Effect.scoped),
    );

    it.effect(
      "creates the regent session when the origin block is gone and it does not exist",
      () =>
        Effect.gen(function* () {
          const dir = yield* tempStateDir;
          const rex = fakeRex(dir, ["other"]);
          yield* makeRexLayout({ rex: rex.path, apps: true }).open(loose, undefined);
          expect(rex.calls()).toEqual([
            "block inspect -s block:origin block:origin --json",
            "ls --json",
            `new regent --window worker -c /tmp/scratch --json -- ${request.command.join(" ")}`,
            "client ls --json",
          ]);
        }).pipe(Effect.scoped),
    );
  });

  it.effect("focuses a block by id, and has the app showing the origin's session show it", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const rex = fakeRex(
        dir,
        ["alpha-rex", "other"],
        {
          "block:tui": { session: "alpha-rex", window: "window:tui" },
          "block:origin": { session: "other", window: "window:elsewhere" },
        },
        { clients: FAKE_CLIENTS },
      );
      yield* makeRexLayout({ rex: rex.path, apps: true }).focus("block:tui", "block:origin");
      expect(rex.calls()).toEqual([
        "focus -s block:tui block:tui",
        "block inspect -s block:tui block:tui --json",
        "block inspect -s block:origin block:origin --json",
        "client ls --json",
        "-C client:ipad do session.select session_id=session:alpha-rex window_id=window:tui",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("has every app show a focused block when it has no origin", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const rex = fakeRex(
        dir,
        ["alpha-rex"],
        { "block:tui": { session: "alpha-rex", window: "window:tui" } },
        { clients: FAKE_CLIENTS },
      );
      yield* makeRexLayout({ rex: rex.path, apps: true }).focus("block:tui");
      expect(rex.calls().slice(2)).toEqual([
        "client ls --json",
        "-C client:mac do session.select session_id=session:alpha-rex window_id=window:tui",
        "-C client:ipad do session.select session_id=session:alpha-rex window_id=window:tui",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("has every app show a block a layout command opened, focusing nothing (#783)", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const rex = fakeRex(
        dir,
        ["alpha-rex"],
        { "block:side": { session: "alpha-rex", window: "window:side" } },
        { clients: FAKE_CLIENTS },
      );
      yield* makeRexLayout({ rex: rex.path, apps: true }).show("block:side");
      expect(rex.calls()).toEqual([
        "block inspect -s block:side block:side --json",
        "client ls --json",
        "-C client:mac do session.select session_id=session:alpha-rex window_id=window:side",
        "-C client:ipad do session.select session_id=session:alpha-rex window_id=window:side",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves the Rex apps alone unless made to show in them, as a test Daemon's does", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const rex = fakeRex(
        dir,
        ["alpha-rex"],
        {
          "block:origin": { session: "alpha-rex", window: "window:orchestrator" },
          "block:tui": { session: "alpha-rex", window: "window:tui" },
        },
        { clients: FAKE_CLIENTS },
      );
      const layout = makeRexLayout({ rex: rex.path });
      yield* layout.open(request, undefined);
      yield* layout.focus("block:tui", "block:origin");
      yield* layout.show("block:tui");
      expect(
        rex.calls().filter((call) => call.startsWith("client") || call.startsWith("-C")),
      ).toEqual([]);
    }).pipe(Effect.scoped),
  );

  /** A `rex` that runs `body`, a shell script, with what it was called with in `$*`. */
  const scriptRex = (dir: string, body: string) => {
    const path = NodePath.join(dir, "rex");
    NodeFS.writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return path;
  };

  it.effect("reads a block as closed only when Rex has no open block with its ID (#755)", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const missing = scriptRex(
        dir,
        `echo 'Error: session target "block:gone" not found: no open block has ID "block:gone"' >&2; exit 3`,
      );
      expect(yield* makeRexLayout({ rex: missing }).blockOpen("block:gone")).toBe(false);
      const blockScoped = scriptRex(
        dir,
        `echo 'Error: block target "block:gone" not found: session scope: no open block has ID "block:gone"' >&2; exit 3`,
      );
      expect(yield* makeRexLayout({ rex: blockScoped }).blockOpen("block:gone")).toBe(false);

      // Rex 0.1.0-preview.22, which takes no block ID as a session: not a close.
      const old = scriptRex(
        dir,
        `echo 'Error: session target "block:tui" not found: "block:tui" is a block ID, not a session' >&2; exit 3`,
      );
      const failed = yield* Effect.flip(makeRexLayout({ rex: old }).blockOpen("block:tui"));
      expect(failed.detail).toContain("is a block ID, not a session");

      const open = scriptRex(dir, `echo '{"blocks":[]}'`);
      expect(yield* makeRexLayout({ rex: open }).blockOpen("block:tui")).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("asks about every block in one call, and reads a close only on Rex's word (#755)", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const resolved = JSON.stringify({
        results: [
          {
            query: "block:open",
            status: "resolved",
            target: { kind: "session", session_id: "session:a", label: "a" },
          },
          {
            query: "block:gone",
            status: "not_found",
            reason: 'no open block has ID "block:gone"',
          },
          {
            query: "block:old",
            status: "not_found",
            reason: '"block:old" is a block ID, not a session',
          },
        ],
      });
      const rex = scriptRex(
        dir,
        `echo "$*" >> "${dir}/calls"; cat > "${dir}/input"; echo '${resolved}'`,
      );
      const states = yield* makeRexLayout({ rex }).blocksOpen([
        "block:open",
        "block:gone",
        "block:old",
      ]);
      expect(Object.fromEntries(states)).toEqual({
        "block:open": { open: true, session: "session:a" },
        "block:gone": { open: false },
        "block:old": {
          failed:
            'rex api call target.resolve said not_found for block:old: "block:old" is a block ID, not a session',
        },
      });
      expect(NodeFS.readFileSync(NodePath.join(dir, "calls"), "utf8")).toBe(
        "api call target.resolve -\n",
      );
      expect(JSON.parse(NodeFS.readFileSync(NodePath.join(dir, "input"), "utf8"))).toEqual({
        kinds: ["session"],
        queries: ["block:open", "block:gone", "block:old"],
      });
    }).pipe(Effect.scoped),
  );

  it.effect("asks about each block when Rex cannot resolve them at once", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const rex = scriptRex(
        dir,
        [
          `echo "$1" >> "${dir}/asked"`,
          `if [ "$1" = "api" ]; then echo 'Error: unknown method "target.resolve"' >&2; exit 1; fi`,
          `if [ "$4" = "block:gone" ]; then echo 'Error: session target "block:gone" not found: no open block has ID "block:gone"' >&2; exit 3; fi`,
          `echo '{"blocks":[]}'`,
        ].join("\n"),
      );
      const layout = makeRexLayout({ rex });
      const states = yield* layout.blocksOpen(["block:open", "block:gone"]);
      expect(Object.fromEntries(states)).toEqual({
        "block:open": { open: true },
        "block:gone": { open: false },
      });
      // Refused once by a Rex that is up: not asked again.
      yield* layout.blocksOpen(["block:open"]);
      expect(NodeFS.readFileSync(NodePath.join(dir, "asked"), "utf8")).toBe(
        "api\nblock\nblock\nblock\n",
      );

      // No server at all: Rex says nothing of any block, which is a failure, not a close, and is
      // not asked about each block.
      const down = scriptRex(
        dir,
        `echo "$*" >> "${dir}/down"; echo 'Error: no Rex server is running' >&2; exit 4`,
      );
      const failed = yield* Effect.flip(
        makeRexLayout({ rex: down }).blocksOpen(["block:a", "block:b"]),
      );
      expect(failed.detail).toContain("no Rex server is running");
      expect(NodeFS.readFileSync(NodePath.join(dir, "down"), "utf8")).toBe(
        "api call target.resolve -\n",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("passes on Rex's events that can close a block, and fails when the stream ends", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const event = (session: string, type: string) =>
        JSON.stringify({
          type: "session_event",
          payload: { session_id: session, event: { type, payload: {} } },
        });
      const lines = [
        event("session:a", "client_connected"),
        event("session:a", "block_event"),
        event("session:a", "session_view_changed"),
        event("session:a", "window_closed"),
        event("session:b", "block_closed"),
        JSON.stringify({ type: "session_destroyed", payload: { session_id: "session:c" } }),
        JSON.stringify({ type: "session_created", payload: { session: { session_id: "x" } } }),
        "not json",
      ];
      NodeFS.writeFileSync(NodePath.join(dir, "events"), `${lines.join("\n")}\n`);
      const rex = scriptRex(
        dir,
        `cat "${dir}/events"; echo 'Error: server went away: EOF' >&2; exit 4`,
      );
      const seen: Array<string> = [];
      const lost = yield* Effect.flip(
        makeRexLayout({ rex }).watchBlocks((session) => {
          seen.push(session);
          // The wait it returns is the watch's; the stream drops it.
          return Effect.die("the stream ran the wait");
        }),
      );
      // A burst passes on its first at once, and the rest once each.
      expect(seen[0]).toBe("session:a");
      expect(new Set(seen)).toEqual(new Set(["session:a", "session:b", "session:c"]));
      expect(lost.detail).toBe(`${rex} events exited with code 4: Error: server went away: EOF`);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a Rex CLI or server older than regent's floor, and keeps a pass (#755)", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const versions = (cli: string, server: string) =>
        scriptRex(
          dir,
          [
            `echo "$*" >> "${dir}/calls"`,
            `if [ "$1 $2" = "server status" ]; then echo '{"rex_version":"${server}"}'; else echo "rex ${cli}"; fi`,
          ].join("\n"),
        );
      const oldCli = yield* Effect.flip(
        makeRexLayout({ rex: versions("0.1.0-preview.22", "1.0.1") }).supported,
      );
      expect(oldCli.detail).toMatch(
        /^Rex is too old for regent: the rex CLI is 0\.1\.0-preview\.22, older than 0\.1\.0-preview\.25\..*Upgrade Rex \(the app and its server\)/,
      );
      const oldServer = yield* Effect.flip(
        makeRexLayout({ rex: versions("1.0.1", "0.1.0-preview.24") }).supported,
      );
      expect(oldServer.detail).toContain(
        "the Rex server is 0.1.0-preview.24, older than 0.1.0-preview.25",
      );

      // The CLI a preview.25 server bundle ships, which a daemon with no `rex` on PATH runs.
      const layout = makeRexLayout({ rex: versions("0.1.0-preview.25", "0.1.0-preview.25") });
      NodeFS.rmSync(NodePath.join(dir, "calls"));
      yield* layout.supported;
      yield* layout.supported;
      expect(NodeFS.readFileSync(NodePath.join(dir, "calls"), "utf8").trim().split("\n")).toEqual([
        "version",
        "server status --json",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("passes a Rex that is not installed, which a layout reports itself", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      yield* makeRexLayout({ rex: NodePath.join(dir, "no-rex") }).supported;
    }).pipe(Effect.scoped),
  );
});
