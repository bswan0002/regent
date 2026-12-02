/**
 * The production Layout executor (ticket #9) against a fake `rex` and a fake Layout script, both
 * small shell scripts that record how they were called.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Writes fake executables and reads what they recorded.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { type LayoutRequest, makeRexLayout } from "../src/attach/Layout.ts";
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

/** A fake `rex` whose `ls --json` lists `sessions`, and which logs every call's argv. */
const fakeRex = (dir: string, sessions: ReadonlyArray<string>) => {
  const log = NodePath.join(dir, "rex.log");
  const listed = JSON.stringify({
    sessions: sessions.map((label) => ({ session_id: `session:${label}`, label })),
  });
  const path = NodePath.join(dir, "rex");
  NodeFS.writeFileSync(
    path,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nif [ "$1" = ls ]; then printf '%s' '${listed}'; fi\n`,
    { mode: 0o755 },
  );
  return { path, calls: () => NodeFS.readFileSync(log, "utf8").trim().split("\n") };
};

describe("the Rex Layout", () => {
  it.effect("opens a new tab named after the Thread in the Project's Rex session", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const rex = fakeRex(dir, ["alpha-rex"]);
      yield* makeRexLayout({ rex: rex.path }).open(request, undefined);
      expect(rex.calls()).toEqual([
        "ls --json",
        `window new -s alpha-rex worker -c /tmp/alpha -- ${request.command.join(" ")}`,
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("splits a block to the right of another, leaving the focus where it is", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const rex = fakeRex(dir, []);
      yield* makeRexLayout({ rex: rex.path }).split({
        anchor: "block:tui",
        argv: ["/usr/bin/node", "/repo/bin/regent.ts", "peek", "t-1"],
        cwd: "/tmp/alpha",
        label: "peek worker",
      });
      expect(rex.calls()).toEqual([
        "split -s block:tui -b block:tui --split right --focus=false --label peek worker -c /tmp/alpha -- /usr/bin/node /repo/bin/regent.ts peek t-1",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("creates the Project's Rex session when it does not exist", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const rex = fakeRex(dir, ["other"]);
      yield* makeRexLayout({ rex: rex.path }).open(request, undefined);
      expect(rex.calls()[1]).toBe(
        `new alpha-rex --window worker -c /tmp/alpha -- ${request.command.join(" ")}`,
      );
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

  it.effect("focuses a block by id", () =>
    Effect.gen(function* () {
      const dir = yield* tempStateDir;
      const rex = fakeRex(dir, []);
      yield* makeRexLayout({ rex: rex.path }).focus("block:abc");
      expect(rex.calls()).toEqual(["focus -s block:abc block:abc"]);
    }).pipe(Effect.scoped),
  );
});
