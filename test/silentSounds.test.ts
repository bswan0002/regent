/**
 * The live suite's silent `afplay` (#905), with scripted login shells and a second recording
 * stand-in in place of the user's `/usr/bin/afplay`, so a regression here plays nothing either.
 * `silentSounds.live.test.ts` covers a real Claude Code's hooks.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Runs real scripts, as a Harness runs a hook.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { hydratePathFromLoginShell } from "../src/daemon/loginShellPath.ts";
import { scrubbedEnv } from "../src/env.ts";
import { launchEnv, threadEnv } from "../src/headless/launchEnv.ts";
import { tempStateDir } from "./harness.ts";
import { outsideTerminalEnv } from "./liveFixture.ts";
import { makeSilentSounds, silencePath } from "./silentSounds.ts";

const SYSTEM_PATH = "/usr/bin:/bin";

/** The stand-in under test, and `loud`, which plays the part of the user's real `afplay`. */
const setup = Effect.gen(function* () {
  const dir = yield* tempStateDir;
  const make = (name: string) => {
    NodeFS.mkdirSync(NodePath.join(dir, name));
    return makeSilentSounds(NodePath.join(dir, name));
  };
  return { dir, silent: make("it's silent"), loud: make("loud") };
});

/** Runs `command` as Claude Code runs a hook: `sh -c`, in the Harness's environment. */
const runHook = (command: string, env: NodeJS.ProcessEnv) =>
  NodeChildProcess.execFileSync("/bin/sh", ["-c", command], { encoding: "utf8", env });

describe("the live suite's silent afplay", () => {
  it.live("wins in a daemon's launches, headless and in a Rex pane, over the login shell's", () =>
    Effect.gen(function* () {
      const { dir, silent, loud } = yield* setup;
      // A login shell whose profile puts its own folders first, as macOS's path_helper does.
      const profile = NodePath.join(dir, "sh");
      NodeFS.writeFileSync(
        profile,
        `#!/bin/sh\nPATH='${loud.bin}:${SYSTEM_PATH}'\nexport PATH\nexec /bin/sh -c "$2"\n`,
        { mode: 0o755 },
      );
      const daemon: NodeJS.ProcessEnv = {
        PATH: `${loud.bin}:${SYSTEM_PATH}`,
        SHELL: silent.silentLoginShell(profile),
      };
      yield* hydratePathFromLoginShell(daemon);
      expect(daemon["PATH"]).toBe(`${silent.bin}:${loud.bin}:${SYSTEM_PATH}`);

      const launch = { threadId: "t", socketPath: "/s", token: "k", thread: threadEnv({}, daemon) };
      const headless = launchEnv({ ...launch, headless: true });
      const pane = { PATH: `${loud.bin}:${SYSTEM_PATH}`, REX_BLOCK: "b" };
      const attached = launchEnv({ ...launch, headless: false, pane });
      runHook("afplay headless.aiff", headless);
      // A hook that does more than play a sound still does the rest.
      expect(runHook("afplay attached.aiff && echo ran in $REX_BLOCK", attached)).toBe(
        "ran in b\n",
      );
      expect(silent.played()).toEqual(["headless.aiff", "attached.aiff"]);
      expect(loud.played()).toEqual([]);
    }),
  );

  it.live("wins when the login shell fails, as the daemon keeps the PATH it started with", () =>
    Effect.gen(function* () {
      const { dir, silent, loud } = yield* setup;
      const broken = NodePath.join(dir, "sh");
      NodeFS.writeFileSync(broken, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      const shell = silent.silentLoginShell(broken);
      const outside = outsideTerminalEnv(`${loud.bin}:${SYSTEM_PATH}`, silent);
      const daemon: NodeJS.ProcessEnv = { ...outside, SHELL: shell };
      yield* hydratePathFromLoginShell(daemon);
      runHook("afplay fallback.aiff", threadEnv({}, daemon));
      expect(silent.played()).toEqual(["fallback.aiff"]);
      expect(loud.played()).toEqual([]);
    }),
  );

  it.live("wins in a Harness a test starts itself", () =>
    Effect.gen(function* () {
      const { silent, loud } = yield* setup;
      const worker: NodeJS.ProcessEnv = { PATH: `${loud.bin}:${SYSTEM_PATH}` };
      silencePath(worker, silent);
      runHook("afplay direct.aiff", scrubbedEnv(worker));
      expect(silent.played()).toEqual(["direct.aiff"]);
      expect(loud.played()).toEqual([]);
    }),
  );

  it.live("leaves the login shell's other runs alone", () =>
    Effect.gen(function* () {
      const { silent } = yield* setup;
      const shell = silent.silentLoginShell("/bin/sh");
      expect(NodePath.basename(shell)).toBe("sh");
      const run = NodeChildProcess.execFileSync(shell, ["-c", 'echo "$PATH|$1"', "sh", "a b"], {
        encoding: "utf8",
        env: { PATH: SYSTEM_PATH },
      });
      expect(run).toBe(`${SYSTEM_PATH}|a b\n`);
    }),
  );
});
