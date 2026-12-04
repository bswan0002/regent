/** Finding Rex's `rex` when it is not on PATH (#534), over a temporary home and system root. */
// @effect-diagnostics nodeBuiltinImport:off -- Writes fake `rex` executables in temporary directories.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { findRex, rexCommand } from "../src/attach/rexInstall.ts";
import * as CliHost from "../src/cli/CliHost.ts";
import { tempStateDir } from "./harness.ts";

const fakeRexIn = (directory: string) => {
  NodeFS.mkdirSync(directory, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(directory, "rex"), "#!/bin/sh\n", { mode: 0o755 });
  return directory;
};

const machine = Effect.gen(function* () {
  const root = yield* tempStateDir;
  const home = NodePath.join(root, "home");
  return {
    root,
    home,
    search: (env: Record<string, string | undefined>) => ({
      env,
      home,
      systemRoot: root,
      platform: "darwin" as const,
    }),
    bundle: NodePath.join(
      root,
      "Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS",
    ),
    server: NodePath.join(
      home,
      "Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS",
    ),
  };
});

describe("findRex", () => {
  it.effect("keeps a PATH that has rex", () =>
    Effect.gen(function* () {
      const { root, search, bundle } = yield* machine;
      fakeRexIn(bundle);
      const bin = fakeRexIn(NodePath.join(root, "bin"));
      expect(findRex(search({ PATH: bin }))).toEqual({
        _tag: "OnPath",
        path: NodePath.join(bin, "rex"),
      });
    }).pipe(Effect.scoped),
  );

  it.effect("appends the directory a Rex pane names, before the installed ones", () =>
    Effect.gen(function* () {
      const { root, search, bundle } = yield* machine;
      fakeRexIn(bundle);
      const named = fakeRexIn(NodePath.join(root, "named"));
      const env = { PATH: "/usr/bin:/bin", REX_BIN_DIR: named };
      expect(findRex(search(env))).toEqual({
        _tag: "Added",
        path: NodePath.join(named, "rex"),
        directory: named,
        PATH: `/usr/bin:/bin:${named}`,
      });
      // A CLI that runs rex itself, as `regent tui` does for peek, runs that one.
      expect(rexCommand(search(env))).toBe(NodePath.join(named, "rex"));
      expect(rexCommand(search({ PATH: "/nowhere" }))).toBe(NodePath.join(bundle, "rex"));
    }).pipe(Effect.scoped),
  );

  it.effect("prefers the Rex server Rex keeps current to the app bundle", () =>
    Effect.gen(function* () {
      const { search, bundle, server } = yield* machine;
      fakeRexIn(bundle);
      fakeRexIn(server);
      expect(findRex(search({ PATH: "/usr/bin" }))).toMatchObject({
        _tag: "Added",
        directory: server,
      });
    }).pipe(Effect.scoped),
  );

  it.effect("finds the app bundle, in /Applications or ~/Applications", () =>
    Effect.gen(function* () {
      const { home, root, search, bundle } = yield* machine;
      const own = fakeRexIn(NodePath.join(home, NodePath.relative(root, bundle)));
      expect(findRex(search({}))).toEqual({
        _tag: "Added",
        path: NodePath.join(own, "rex"),
        directory: own,
        PATH: own,
      });
      fakeRexIn(bundle);
      expect(findRex(search({ PATH: "/bin" }))).toMatchObject({ directory: bundle });
    }).pipe(Effect.scoped),
  );

  it.effect("names where it looked when rex is nowhere", () =>
    Effect.gen(function* () {
      const { search, bundle, server } = yield* machine;
      expect(findRex(search({ PATH: "/nowhere" }))).toMatchObject({
        _tag: "Missing",
        searched: [server, bundle, expect.stringContaining("home/Applications/Rex.app")],
      });
      expect(findRex({ ...search({ PATH: "/nowhere" }), platform: "linux" })).toEqual({
        _tag: "Missing",
        searched: [],
      });
    }).pipe(Effect.scoped),
  );
});

describe("the CLI's rex", () => {
  // A Rex action's `regent attach` has launchd's PATH (#556): with no `rex` there, a closed
  // block read as open, and the attach said it focused a TUI that was gone.
  it.effect("asks the rex Rex installed when PATH has none", () =>
    Effect.gen(function* () {
      const { root } = yield* machine;
      const named = fakeRexIn(NodePath.join(root, "named"));
      // Only this rex has the block: a real one has no `block:fake`.
      NodeFS.writeFileSync(NodePath.join(named, "rex"), "#!/bin/sh\necho '[]'\n");
      const host = CliHost.make({
        env: { PATH: "/usr/bin:/bin", HOME: root, REX_BIN_DIR: named },
        cwd: root,
        launcher: { spawn: () => Effect.die("no daemon"), stop: () => Effect.die("no daemon") },
      });
      expect(yield* host.rex.blockOpen("block:fake")).toBe(true);
    }).pipe(Effect.scoped),
  );
});
