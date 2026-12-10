/**
 * A daemon whose login shell's PATH has no `rex` still opens an attached TUI's tab (#556): at its
 * start it adds the directory Rex installs `rex` in (#534, `../src/attach/rexInstall.ts`). The
 * user's own login shell may find `rex`, so the test gives the daemon a scripted one.
 * Opt-in: `REGENT_LIVE=1 vp test run test/rexOffPath.live.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import {
  CLEANUP_TIMEOUT,
  LIVE,
  type LiveFixture,
  makeLiveFixture,
  piDefaultModel,
  SCENARIO_TIMEOUT,
} from "./liveFixture.ts";

describe.skipIf(!LIVE)("a daemon with no rex on its login shell's PATH, live (#556)", () => {
  let live: LiveFixture;
  beforeAll(() => {
    live = makeLiveFixture("rexpath");
  });
  afterAll(() => live?.cleanup(), CLEANUP_TIMEOUT);

  it(
    "opens an attached TUI's tab with the rex it finds where Rex installs it",
    async () => {
      live.project("rexpath", { harness: "pi", model: piDefaultModel() });
      await live.restartDaemonWithLoginPath([]);

      await live.regent("create", "--project", "rexpath", "--name", "pi", "--attach");
      const attached = await live.attached("rexpath:pi");
      expect(attached.mode).toBe("attached");
      // Neither the PATH it started with nor its login shell's had `rex`.
      expect(live.daemonLog()).toContain("rex is not on PATH, so the daemon added");
    },
    SCENARIO_TIMEOUT,
  );
});
