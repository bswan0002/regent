/**
 * Keeps the live suite silent (#905). The user's own Harness configuration plays notification
 * sounds: Claude Code's `Stop` and `PermissionRequest` hooks run `afplay` by name. The live suite
 * uses that configuration, so each turn it ran played them.
 *
 * A stand-in `afplay` records its arguments and plays nothing. It goes first on the PATH of what the
 * suite starts, and nowhere else: no hook is turned off and no file of the user's is written, so
 * every other hook, and the user's own sessions, run as before. The suite starts a Harness two ways:
 *
 * - From a test's own process, as the delivery evidence tests do. `setup.ts` puts the stand-in first
 *   on the test worker's PATH in a live run (`silencePath`).
 * - From a daemon, headless or as a TUI in a Rex pane. Both get the daemon's PATH (#497), which
 *   starts with its login shell's (#480), so an entry on the PATH the daemon starts with would come
 *   after `/usr/bin`. `silentLoginShell` wraps that shell, and `outsideTerminalEnv` (`liveFixture.ts`)
 *   names the wrapper as `SHELL`. The daemon keeps its starting PATH when that shell fails, so the
 *   stand-in is first there too.
 *
 * It does not reach a sound played another way: `afplay` by its full path, a shell or role that puts
 * `/usr/bin` first on PATH again, a Harness's own notification, or the terminal's bell.
 *
 * Prior art: t3code has no live suite. The stand-in on PATH is how `liveFixture.ts` wraps `pi`.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Writes executable stand-ins to a temporary directory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { removeOnExit } from "./onExit.ts";

export interface SilentSounds {
  /** The folder that holds the stand-in `afplay`, and nothing else. */
  readonly bin: string;
  /** The arguments of each `afplay` run so far, in order, one string per run. */
  readonly played: () => ReadonlyArray<string>;
  /**
   * A shell that runs `shell`, but puts `bin` first on PATH, after the profile has run, for the
   * command the daemon reads its PATH with (`-ilc`). Every other run is `shell`'s own. It keeps
   * `shell`'s name, which the daemon and Claude Code read to learn its syntax.
   */
  readonly silentLoginShell: (shell: string) => string;
}

const quoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

const writeScript = (file: string, body: string) =>
  NodeFS.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });

/** Writes the stand-in into `dir`, which the caller removes. */
export const makeSilentSounds = (dir: string): SilentSounds => {
  const bin = NodePath.join(dir, "bin");
  const shells = NodePath.join(dir, "shells");
  const log = NodePath.join(dir, "played");
  NodeFS.mkdirSync(bin);
  NodeFS.mkdirSync(shells);
  writeScript(NodePath.join(bin, "afplay"), `printf '%s\\n' "$*" >> ${quoted(log)}`);
  return {
    bin,
    played: () =>
      NodeFS.existsSync(log) ? NodeFS.readFileSync(log, "utf8").split("\n").filter(Boolean) : [],
    silentLoginShell: (shell) => {
      const wrapper = NodePath.join(shells, NodePath.basename(shell));
      // `export NAME="..."` is also fish's syntax.
      writeScript(
        wrapper,
        [
          `if [ "$1" = -ilc ]; then`,
          `  silence=${quoted(`export PATH=${quoted(bin)}:"$PATH"; `)}`,
          `  exec ${quoted(shell)} -ilc "$silence$2"`,
          `fi`,
          `exec ${quoted(shell)} "$@"`,
        ].join("\n"),
      );
      return wrapper;
    },
  };
};

let shared: SilentSounds | undefined;

/** This test process's stand-in, made on first use and removed when the process exits. */
export const silentSounds = (): SilentSounds => {
  if (shared === undefined) {
    const dir = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rglq-")));
    removeOnExit(dir);
    shared = makeSilentSounds(dir);
  }
  return shared;
};

/** Puts the stand-in first on `env`'s PATH. */
export const silencePath = (
  env: NodeJS.ProcessEnv = process.env,
  sounds: SilentSounds = silentSounds(),
): void => {
  env["PATH"] = [sounds.bin, env["PATH"]].filter(Boolean).join(NodePath.delimiter);
};
