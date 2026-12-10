/**
 * An attach whose layout cannot open its pane fails loudly (#534): `regent attach` waits for the
 * layout, and exits non-zero with why, and the `attach-failed` item is raised as before. Before,
 * it printed that the TUI opens and exited 0, and a daemon with no `rex` opened nothing.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Sets the in-process daemon's PATH, as `doctor.test.ts` does.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { makeRexLayout } from "../src/attach/Layout.ts";
import { setupAttach } from "./attachFixture.ts";
import { makeCli } from "./cliInProcess.ts";
import { fakeRex } from "./fakeRex.ts";
import { tempStateDir } from "./harness.ts";

/** Sets this process's PATH, the in-process daemon's; returns the one it replaced. */
const setProcessPath = (path: string | undefined) => {
  const before = process.env["PATH"];
  if (path === undefined) delete process.env["PATH"];
  else process.env["PATH"] = path;
  return before;
};

/** Sets the in-process daemon's PATH for the test's scope. */
const daemonPath = (path: string) =>
  Effect.acquireRelease(
    Effect.sync(() => setProcessPath(path)),
    (before) => Effect.sync(() => setProcessPath(before)),
  );

describe("an attach whose layout fails", () => {
  it.effect("makes `regent attach` exit non-zero with why, and raises attach-failed", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const {
        idleThread,
        world: { layout, regent, drain },
      } = fixture;
      const { thread } = yield* idleThread;
      layout.failWith = "rex is not on PATH. Run `regent doctor`";
      const failed = yield* makeCli(fixture.world).run(["attach", thread.id]);
      expect(failed).toMatchObject({ code: 1, stdout: "" });
      expect(failed.stderr).toBe(
        "regent: alpha:general-1's TUI did not open: The layout failed: rex is not on PATH. Run `regent doctor`. Run `regent doctor` to check Rex, then run `regent attach alpha:general-1` again. `regent attach alpha:general-1 --here` opens it in your terminal meanwhile.\n",
      );
      // The CLI reads the failure the attach records; the item follows the handoff's end.
      yield* drain();
      expect(yield* regent.attention()).toEqual([
        expect.objectContaining({ kind: "attach-failed", threadId: thread.id }),
      ]);
      expect((yield* regent.show(thread.id)).mode).toBe("headless");
    }).pipe(Effect.scoped),
  );

  it.effect("makes `regent create --attach` say it created the Thread, then exit non-zero", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      fixture.world.layout.failWith = "no block named block:gone";
      const made = yield* makeCli(fixture.world).run(["create", "--attach"], {
        cwd: fixture.alpha,
      });
      expect(made.code).toBe(1);
      expect(made.stdout).toMatch(/^Created Thread alpha:general-1 /);
      expect(made.stderr).toMatch(/^regent: alpha:general-1's TUI did not open: .*block:gone/);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses an attach on a Rex too old to say whether its block is open (#755)", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const {
        idleThread,
        world: { layout, regent, drain },
      } = fixture;
      const { thread } = yield* idleThread;
      layout.rexTooOld = "Rex is too old for regent: the Rex server is 0.1.0-preview.22.";
      const failed = yield* makeCli(fixture.world).run(["attach", thread.id]);
      expect(failed.code).toBe(1);
      expect(failed.stderr).toMatch(
        /^regent: alpha:general-1's TUI did not open: Rex is too old for regent: the Rex server is 0\.1\.0-preview\.22\.\. Run `regent doctor`/,
      );
      // No layout ran, so no TUI started for the watch to close.
      expect(layout.opens).toEqual([]);
      yield* drain();
      expect((yield* regent.show(thread.id)).mode).toBe("headless");
    }).pipe(Effect.scoped),
  );

  it.effect("refuses `--here` in a Rex block on a Rex too old, before attaching (#755)", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const {
        idleThread,
        world: { layout, regent, drain },
      } = fixture;
      const { thread } = yield* idleThread;
      layout.rexTooOld = "Rex is too old for regent: the rex CLI is 0.1.0-preview.22.";
      const failed = yield* makeCli(fixture.world).run(["attach", thread.id, "--here"], {
        rex: layout.layout,
        env: { REX_BLOCK: "block:test" },
      });
      expect(failed).toMatchObject({
        code: 1,
        stderr: "regent: Rex is too old for regent: the rex CLI is 0.1.0-preview.22.\n",
      });
      yield* drain();
      expect(yield* regent.show(thread.id)).toMatchObject({ mode: "headless", attach: null });
    }).pipe(Effect.scoped),
  );

  it.effect("lets `regent attach` exit 0 once the layout has opened the pane", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const { thread } = yield* fixture.idleThread;
      const opened = yield* makeCli(fixture.world).run(["attach", thread.id]);
      expect(opened).toMatchObject({ code: 0, stderr: "" });
      expect(opened.stdout).toMatch(/^Attaching alpha:general-1: its TUI opens in Rex session/);
      expect(fixture.world.layout.opens).toHaveLength(1);
    }).pipe(Effect.scoped),
  );
});

describe("the default layout on a daemon's PATH (#534)", () => {
  it.effect("fails the attach naming rex when the daemon's PATH has none, as the CLI's does", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const { thread } = yield* fixture.idleThread;
      fixture.world.layout.realOpen = makeRexLayout().open;
      // This shell is a Rex pane's, with rex on its PATH; the daemon's has none.
      const shellBin = yield* tempStateDir;
      fakeRex(shellBin, ["alpha-rex"]);
      const empty = yield* tempStateDir;
      yield* daemonPath(empty);
      const failed = yield* makeCli(fixture.world).run(["attach", thread.id], {
        env: { PATH: shellBin, REX_BLOCK: "block:origin" },
      });
      expect(failed.code).toBe(1);
      expect(failed.stderr).toMatch(
        /^regent: alpha:general-1's TUI did not open: The layout failed: rex is not on PATH\. Run `regent doctor`/,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("fails the attach naming rex when rex is nowhere", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const { thread } = yield* fixture.idleThread;
      fixture.world.layout.realOpen = makeRexLayout().open;
      const empty = yield* tempStateDir;
      yield* daemonPath(empty);
      const failed = yield* makeCli(fixture.world).run(["attach", thread.id], {
        env: { PATH: empty },
      });
      expect(failed.code).toBe(1);
      expect(failed.stderr).toMatch(/The layout failed: rex is not on PATH\. Run `regent doctor`/);
    }).pipe(Effect.scoped),
  );

  it.effect("places the tab when rex is on the daemon's PATH", () =>
    Effect.gen(function* () {
      const fixture = yield* setupAttach();
      const { thread } = yield* fixture.idleThread;
      fixture.world.layout.realOpen = makeRexLayout().open;
      const bin = yield* tempStateDir;
      const rex = fakeRex(bin, ["alpha-rex"]);
      yield* daemonPath(`${bin}${NodePath.delimiter}/usr/bin${NodePath.delimiter}/bin`);
      const opened = yield* makeCli(fixture.world).run(["attach", thread.id]);
      expect(opened).toMatchObject({ code: 0, stderr: "" });
      expect(rex.calls()).toEqual([
        "ls --json",
        expect.stringMatching(/^window new -s session:alpha-rex general-1 /),
      ]);
      expect(NodeFS.existsSync(NodePath.join(bin, "rex"))).toBe(true);
    }).pipe(Effect.scoped),
  );
});
