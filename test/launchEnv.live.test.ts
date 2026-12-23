/**
 * One launch environment per Thread (#497), with the real CLI, daemon, Rex, and pi: an attached
 * TUI in a layout's pane whose PATH has `/usr/bin` first runs the git the daemon's PATH finds
 * first, not the pane's. `launchEnv.test.ts` and `attachWrapper.test.ts` own the rules; this
 * holds them to a real Rex pane. Opt-in: `REGENT_LIVE=1 vp test run test/launchEnv.live.test.ts`.
 *
 * The daemon's PATH comes from its login shell (#480). The test gives the daemon a scripted login
 * shell (`restartDaemonWithLoginPath`) whose PATH has a stand-in `git` first, which records each
 * run and whether a headless process or a TUI ran it. The role's layout opens the TUI's tab with PATH set to
 * `/usr/bin:/bin:...`, as Rex's own PATH puts `/usr/bin` first.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Writes the scripted login shell, the stand-in git, and the layout.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { resolveLaunchCommand } from "../src/harness/executable.ts";
import {
  CLAUDE_MODEL,
  CLEANUP_TIMEOUT,
  LIVE,
  type LiveFixture,
  makeLiveFixture,
  piDefaultModel,
  POLL,
  rex,
  SCENARIO_TIMEOUT,
} from "./liveFixture.ts";

/** Rex's PATH, with Apple's tools first, as a pane the layout opens gets it. */
const PANE_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

/**
 * A layout that opens the TUI in a new tab of the project's Rex session, with `args` for the
 * `/usr/bin/env` the attach command starts with, to set or unset the pane's variables.
 */
const layoutWith = (args: ReadonlyArray<string>) => `#!/bin/sh
set -eu
request=$(cat)
get() { printf '%s' "$request" | jq -r "$1"; }
session=$(rex ls --json | jq -r --arg label "$(get .project.rexSession)" \\
  '.sessions[] | select(.label == $label) | .session_id')
eval "set -- $(printf '%s' "$request" | jq -r '(.command[:1] + ${JSON.stringify(args)} + .command[1:]) | @sh')"
rex window new -s "$session" "$(get .thread.name)" -c "$(get .cwd)" --focus=false --json -- "$@" >/dev/null
`;

describe.skipIf(!LIVE)("one launch environment per Thread, live (#497)", () => {
  let live: LiveFixture;
  beforeAll(() => {
    live = makeLiveFixture("env");
  });
  afterAll(() => live?.cleanup(), CLEANUP_TIMEOUT);

  it(
    "an attached TUI in a pane with /usr/bin first runs the git first on the daemon's PATH",
    async () => {
      live.project("env", { harness: "pi", model: piDefaultModel() });

      // The stand-in git, first on the daemon's PATH: it records its path and who ran it.
      const bin = live.scratch();
      const runs = NodePath.join(bin, "git-runs");
      const git = NodePath.join(bin, "git");
      NodeFS.writeFileSync(
        git,
        `#!/bin/sh\nprintf '%s %s\\n' "$0" "\${REGENT_HEADLESS:-attached}" >> '${runs}'\necho 'git version 2.99.0'\n`,
        { mode: 0o755 },
      );
      await live.restartDaemonWithLoginPath([bin]);

      const layout = NodePath.join(live.configDir, "pane-path-layout.sh");
      NodeFS.writeFileSync(layout, layoutWith([`PATH=${PANE_PATH}`]), { mode: 0o755 });
      live.appendProject(
        "env",
        `[roles.pane]\nlayout = ${JSON.stringify(layout)}\n${live.piShimLaunchEnv("pane")}`,
      );

      await live.regent(
        "create",
        "--project",
        "env",
        "--role",
        "pane",
        "--name",
        "pane",
        "--attach",
      );
      const ref = "env:pane";
      const attached = await live.attached(ref);
      expect(attached.mode).toBe("attached");

      const before = await live.mark(ref);
      await live.regent(
        "send",
        ref,
        "Run this shell command with your bash tool, exactly as written: git --version\nThen reply with just: done",
      );
      const ended = await live.turnEnded(ref, before);
      const recorded = NodeFS.existsSync(runs) ? NodeFS.readFileSync(runs, "utf8") : "";
      const why = JSON.stringify({ turn: ended, runs: recorded });
      expect(ended, why).toMatchObject({ status: "completed" });
      // The TUI ran the daemon's git, though the pane's PATH finds /usr/bin/git first.
      await expect
        .poll(() => (NodeFS.existsSync(runs) ? NodeFS.readFileSync(runs, "utf8") : ""), POLL)
        .toContain(`${git} attached\n`);
    },
    SCENARIO_TIMEOUT,
  );

  it(
    "a pi Thread runs the fixture's --no-extensions pi though the login shell's PATH finds pi first (#565)",
    async () => {
      live.project("shim", { harness: "pi", model: piDefaultModel() });
      // The real pi's folder first, as a user's profile puts it.
      await live.restartDaemonWithLoginPath([NodePath.dirname(resolveLaunchCommand("pi", {}))]);

      const created = await live.regent(
        "create",
        "--project",
        "shim",
        "--name",
        "shim",
        "Reply with just: ok",
      );
      const ref = `shim:${created.thread.name}`;
      expect(await live.turnEnded(ref, undefined)).toMatchObject({ status: "completed" });
      // The lease's pid is pi's own: the launch's shell exec'd it (`PiDriver`), as the shim does.
      const thread = await live.show(ref);
      expect(thread.lease, JSON.stringify(thread)).toMatchObject({ holder: "headless" });
      expect(live.piShimPids()).toContain(thread.lease.pid);
    },
    SCENARIO_TIMEOUT,
  );

  it(
    "an attached Claude is in color though the daemon has an agent shell's NO_COLOR",
    async () => {
      live.project("color", { harness: "claude", model: CLAUDE_MODEL });
      const layout = NodePath.join(live.configDir, "no-color-layout.sh");
      NodeFS.writeFileSync(layout, layoutWith(["-u", "NO_COLOR"]), { mode: 0o755 });
      live.appendProject("color", `[roles.pane]\nlayout = ${JSON.stringify(layout)}\n`);
      await live.restartDaemonWith({ NO_COLOR: "1" });
      await live.regent(
        "create",
        "--project",
        "color",
        "--role",
        "pane",
        "--name",
        "color",
        "--attach",
      );
      const { attach } = await live.attached("color:color");
      // A foreground color of the 256 or the 16 million, as Claude's prompt draws.
      await expect
        .poll(() => rex("capture", "-s", attach.block, "-b", attach.block, "--format", "vt"), POLL)
        .toMatch(/\u001b\[(?:[\d;:]*[;:])?38[;:][25][;:]/);
    },
    SCENARIO_TIMEOUT,
  );
});
