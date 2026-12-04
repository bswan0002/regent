/**
 * One launch environment per Thread (#497), with the real CLI, daemon, Rex, and pi: an attached
 * TUI in a layout's pane whose PATH has `/usr/bin` first runs the git the daemon's PATH finds
 * first, not the pane's. `launchEnv.test.ts` and `attachWrapper.test.ts` own the rules; this
 * holds them to a real Rex pane. Opt-in: `REGENT_LIVE=1 vp test run test/launchEnv.live.test.ts`.
 *
 * The daemon's PATH comes from its login shell (#480). The test gives the daemon a scripted login
 * shell (`SHELL`) whose PATH has a stand-in `git` first, which records each run and whether a
 * headless process or a TUI ran it. The role's layout opens the TUI's tab with PATH set to
 * `/usr/bin:/bin:...`, as Rex's own PATH puts `/usr/bin` first.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Writes the scripted login shell, the stand-in git, and the layout.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { resolveLaunchCommand } from "../src/harness/executable.ts";
import {
  CLEANUP_TIMEOUT,
  LIVE,
  type LiveFixture,
  makeLiveFixture,
  piDefaultModel,
  POLL,
  SCENARIO_TIMEOUT,
} from "./liveFixture.ts";

/** Rex's PATH, with Apple's tools first, as a pane the layout opens gets it. */
const PANE_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

/**
 * A layout that opens the TUI in a new tab of the project's Rex session, with the pane's PATH set
 * to `PANE_PATH`: the attach command starts with `/usr/bin/env`, so the PATH goes after it.
 */
const LAYOUT = `#!/bin/sh
set -eu
request=$(cat)
get() { printf '%s' "$request" | jq -r "$1"; }
session=$(rex ls --json | jq -r --arg label "$(get .project.rexSession)" \\
  '.sessions[] | select(.label == $label) | .session_id')
eval "set -- $(printf '%s' "$request" | jq -r '(.command[:1] + ["PATH=${PANE_PATH}"] + .command[1:]) | @sh')"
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
      // A login shell named `sh`, so the daemon captures its PATH the POSIX way, with the stand-in
      // first, then the PATH the daemon started with.
      const shell = NodePath.join(live.scratch(), "sh");
      NodeFS.writeFileSync(
        shell,
        `#!/bin/sh\nPATH='${bin}':"$PATH"\nexport PATH\nexec /bin/sh -c "$2"\n`,
        { mode: 0o755 },
      );
      await live.restartDaemonWith({ SHELL: shell });

      const layout = NodePath.join(live.configDir, "pane-path-layout.sh");
      NodeFS.writeFileSync(layout, LAYOUT, { mode: 0o755 });
      live.appendProject(
        "env",
        `[roles.pane]\nlayout = ${JSON.stringify(layout)}\n${live.regentOnlyPi("pane")}`,
      );

      await live.regent("new", "--project", "env", "--role", "pane", "--name", "pane", "--attach");
      const ref = "env/pane";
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
      // A login shell whose PATH has the real pi's folder first, as a user's profile does.
      const pi = resolveLaunchCommand("pi", {});
      const shell = NodePath.join(live.scratch(), "sh");
      NodeFS.writeFileSync(
        shell,
        `#!/bin/sh\nPATH='${NodePath.dirname(pi)}':"$PATH"\nexport PATH\nexec /bin/sh -c "$2"\n`,
        { mode: 0o755 },
      );
      await live.restartDaemonWith({ SHELL: shell });

      const created = await live.regent(
        "new",
        "--project",
        "shim",
        "--name",
        "shim",
        "Reply with just: ok",
      );
      const ref = `shim/${created.name}`;
      expect(await live.turnEnded(ref, undefined)).toMatchObject({ status: "completed" });
      // The lease's pid is pi's own: the launch's shell exec'd it (`PiDriver`), as the shim does.
      const thread = await live.show(ref);
      expect(thread.lease, JSON.stringify(thread)).toMatchObject({ holder: "headless" });
      expect(live.piShimPids()).toContain(thread.lease.pid);
    },
    SCENARIO_TIMEOUT,
  );
});
