/**
 * The live suite's Claude Code sessions play no notification sound (#905, `silentSounds.ts`): the
 * `afplay` their hooks run is the stand-in, headless and in a TUI in a Rex pane, and the rest of
 * each hook still runs. Opt-in: `vp run test:live` (see `liveFixture.ts`).
 *
 * The project's own hooks stand in for the user's, and name a sound file that does not exist. The
 * user's hooks run too, so before each kind of launch runs a turn, the test checks that launch's
 * PATH: the daemon's log for headless, and a `SessionStart` hook's for the TUI.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Writes a project's real hooks and reads what they ran.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import {
  CLAUDE_MODEL,
  CLEANUP_TIMEOUT,
  LIVE,
  type LiveFixture,
  makeLiveFixture,
  POLL,
  rex,
  SCENARIO_TIMEOUT,
} from "./liveFixture.ts";
import { silentSounds } from "./silentSounds.ts";

describe.skipIf(!LIVE)("notification sounds, live (#905)", () => {
  let live: LiveFixture;
  beforeAll(() => {
    live = makeLiveFixture("silent");
  });
  afterAll(() => live?.cleanup(), CLEANUP_TIMEOUT);

  it("a Harness a test starts itself finds the silent afplay", () => {
    expect(
      NodeChildProcess.execFileSync("/bin/sh", ["-c", "command -v afplay"], { encoding: "utf8" }),
    ).toBe(`${NodePath.join(silentSounds().bin, "afplay")}\n`);
  });

  it(
    "Claude's Stop and PermissionRequest hooks run the silent afplay, headless and attached",
    async () => {
      const root = live.project("silent", { harness: "claude", model: CLAUDE_MODEL });
      live.appendProject("silent", `[roles.general]\npermission_mode = "manual"\n`);
      const ran = NodePath.join(live.scratch(), "ran");
      const missing = (event: string) => NodePath.join(root, `no-such-${event}.aiff`);
      const hook = (event: string) => [
        {
          hooks: [
            {
              type: "command",
              command: `afplay '${missing(event)}'; echo "${event} \${REGENT_HEADLESS:-attached}" >> '${ran}'`,
            },
          ],
        },
      ];
      NodeFS.mkdirSync(NodePath.join(root, ".claude"));
      NodeFS.writeFileSync(
        NodePath.join(root, ".claude", "settings.json"),
        JSON.stringify({
          hooks: {
            SessionStart: [
              {
                hooks: [
                  {
                    type: "command",
                    command: `echo "SessionStart \${REGENT_HEADLESS:-attached} $(command -v afplay)" >> '${ran}'`,
                  },
                ],
              },
            ],
            Stop: hook("Stop"),
            PermissionRequest: hook("PermissionRequest"),
          },
        }),
      );
      const hooksRan = () => (NodeFS.existsSync(ran) ? NodeFS.readFileSync(ran, "utf8") : "");
      const played = (event: string) =>
        silentSounds()
          .played()
          .filter((sound) => sound === missing(event)).length;

      // Starts the daemon, and no turn.
      await live.regent("list", "--project", "silent");
      expect(live.daemonLog()).toMatch(
        new RegExp(`PATH from login shell \\S+: ${silentSounds().bin}:`),
      );

      await live.regent("create", "--project", "silent", "--name", "s", "Reply with just: born");
      const ref = "silent:s";
      expect(await live.turnEnded(ref, undefined)).toMatchObject({ status: "completed" });
      await expect.poll(hooksRan, POLL).toContain("Stop 1\n");
      expect(played("Stop")).toBe(1);

      await live.regent("attach", ref);
      const block: string = (await live.attached(ref)).attach.block;
      await expect.poll(hooksRan, POLL).toContain("SessionStart attached ");
      expect(hooksRan()).toContain(
        `SessionStart attached ${NodePath.join(silentSounds().bin, "afplay")}\n`,
      );
      const born = await live.mark(ref);
      await live.regent("send", ref, "Reply with just: attached");
      expect(await live.turnEnded(ref, born)).toMatchObject({ status: "completed" });
      await expect.poll(hooksRan, POLL).toContain("Stop attached\n");
      expect(played("Stop")).toBe(2);

      await live.regent(
        "send",
        ref,
        "Run the shell command `touch silent-check` with your Bash tool, then reply with just: done",
      );
      await expect.poll(hooksRan, POLL).toContain("PermissionRequest attached\n");
      expect(played("PermissionRequest")).toBe(1);
      // Leaves the prompt, so the turn ends before cleanup.
      rex("send-key", "-s", block, "-b", block, "Escape");
    },
    SCENARIO_TIMEOUT,
  );
});
